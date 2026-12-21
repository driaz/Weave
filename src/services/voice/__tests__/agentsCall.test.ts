import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../eventTracker', () => ({ trackEvent: vi.fn() }))
vi.mock('../../supabaseClient', () => ({ supabase: null }))

import {
  AGENTS_OPENING_MESSAGE,
  SPEECH_PAUSE_HOLD_MS,
  WEAVE_PROBE_VALUE,
  YOUR_TURN_DELAY_MS,
  createAgentsCall,
  type AgentsSdkStartOptions,
} from '../agentsCall'
import { TURN_NUDGE_MS } from '../turnNudge'
import { VOICE_CARD_HOLD_KEY, VOICE_CARD_YOUR_TURN_KEY } from '../voiceCardTiming'
import type { AgentConnection } from '../voicePipelineSwitch'
import { createVoiceSessionStore, type VoiceSessionStatus } from '../voiceSessionStore'

/**
 * The store is the real one: an invalid transition throws, so every path
 * here is also a check that the Agents call only makes valid ones.
 */

const SESSION = '11111111-2222-4333-8444-555555555555'
const BOARD = '22222222-3333-4444-8555-666666666666'
const WEBRTC: AgentConnection = {
  credential: { connectionType: 'webrtc', conversationToken: 'el-token' },
  sessionToken: 'weave-token',
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Lets promise chains (endSession().finally(...), the end request) settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function harness(
  overrides: {
    connection?: AgentConnection | null
    connectionError?: string
    /** 0 unless a test is about the card's timing: the card then follows the SDK at once. */
    speechPauseHoldMs?: number
    turnNudgeMs?: number
  } = {},
) {
  const store = createVoiceSessionStore()
  const statuses: VoiceSessionStatus[] = []
  store.subscribe((state) => statuses.push(state.status))

  const order: string[] = []
  const conversation = {
    endSession: vi.fn(async () => {
      order.push('sdk.endSession')
    }),
    sendUserMessage: vi.fn((text: string) => {
      order.push(`sdk.sendUserMessage:${text}`)
    }),
    getInputVolume: vi.fn(() => 0),
    getInputByteFrequencyData: vi.fn(() => new Uint8Array([1])),
    getOutputByteFrequencyData: vi.fn(() => new Uint8Array([2])),
  }
  const session = deferred<typeof conversation>()
  let options: AgentsSdkStartOptions | null = null
  const startSession = vi.fn((given: AgentsSdkStartOptions) => {
    options = given
    return session.promise
  })
  const loadSdk = vi.fn(async () => ({ Conversation: { startSession } }))
  const requestEnd = vi.fn(async (sessionId: string) => {
    order.push(`requestEnd:${sessionId}`)
  })
  const track = vi.fn()

  const call = createAgentsCall({
    sessionId: SESSION,
    boardId: BOARD,
    connection: 'connection' in overrides ? (overrides.connection ?? null) : WEBRTC,
    connectionError: overrides.connectionError,
    store,
    loadSdk,
    requestEnd,
    track,
    // Passing undefined asks for the production default.
    speechPauseHoldMs: 'speechPauseHoldMs' in overrides ? overrides.speechPauseHoldMs : 0,
    turnNudgeMs: 'turnNudgeMs' in overrides ? overrides.turnNudgeMs : 0,
  })

  return {
    store,
    statuses,
    order,
    conversation,
    startSession,
    loadSdk,
    requestEnd,
    track,
    call,
    /** The callbacks the SDK was started with. */
    sdk: () => options!,
    /** start() and let the SDK connect. */
    async connect() {
      const started = call.start()
      session.resolve(conversation)
      await started
    },
    connectLater: () => session.resolve(conversation),
    failToStart: (err: unknown) => session.reject(err),
    events: (phase: string) => track.mock.calls.filter(([name]) => name === phase).map(([, event]) => event),
  }
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('starting an Agents call', () => {
  it('starts the SDK with the credential and the dynamic variables, then sends "Begin."', async () => {
    const h = harness()
    await h.connect()

    expect(h.startSession).toHaveBeenCalledOnce()
    expect(h.sdk()).toMatchObject({
      connectionType: 'webrtc',
      conversationToken: 'el-token',
      dynamicVariables: { secret__weave_session: 'weave-token', weave_probe: WEAVE_PROBE_VALUE },
    })
    expect(h.conversation.sendUserMessage).toHaveBeenCalledExactlyOnceWith(AGENTS_OPENING_MESSAGE)
    expect(AGENTS_OPENING_MESSAGE).toBe('Begin.')
    expect(WEAVE_PROBE_VALUE).toBe('weave-probe-ok')
  })

  it('starts on the signed URL when that is the credential', async () => {
    const h = harness({
      connection: {
        credential: { connectionType: 'websocket', signedUrl: 'wss://el.example/signed' },
        sessionToken: 'weave-token',
      },
    })
    await h.connect()
    expect(h.sdk()).toMatchObject({ connectionType: 'websocket', signedUrl: 'wss://el.example/signed' })
    expect(h.sdk()).not.toHaveProperty('conversationToken')
  })

  it('shows "Setting up" while connecting and "Claude is speaking" once connected', async () => {
    const h = harness()
    const started = h.call.start()
    expect(h.store.getState().status).toBe('initializing')
    expect(h.conversation.sendUserMessage).not.toHaveBeenCalled()
    h.connectLater()
    await started
    expect(h.statuses).toEqual(['initializing', 'assistant_speaking'])
  })

  it('writes voice.session.started with the session id and the pipeline', async () => {
    const h = harness()
    await h.connect()
    expect(h.events('voice.session.started')).toEqual([
      {
        boardId: BOARD,
        voiceSessionId: SESSION,
        metadata: expect.objectContaining({ pipeline: 'agents', connection: 'webrtc', outcome: 'success' }),
      },
    ])
    expect(h.events('voice.session.ended')).toEqual([])
    expect(h.requestEnd).not.toHaveBeenCalled()
  })
})

describe('the voice card during an Agents call', () => {
  it('follows the agent: speaking, listening, thinking, speaking', async () => {
    const h = harness()
    await h.connect()
    h.statuses.length = 0

    h.sdk().onModeChange({ mode: 'speaking' }) // the opener's audio: already shown as speaking
    h.sdk().onModeChange({ mode: 'listening' })
    expect(h.store.getState().status).toBe('listening')
    h.sdk().onMessage({ role: 'agent' }) // the agent's own text is not a user turn
    expect(h.store.getState().status).toBe('listening')
    h.sdk().onMessage({ role: 'user' })
    expect(h.store.getState().status).toBe('processing_user_turn')
    h.sdk().onModeChange({ mode: 'speaking' })
    expect(h.store.getState().status).toBe('assistant_speaking')

    expect(h.statuses).toEqual([
      'listening',
      'user_speaking',
      'processing_user_turn',
      'assistant_speaking',
    ])
  })

  it('reaches speaking from listening when no transcript came first', async () => {
    const h = harness()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    h.sdk().onModeChange({ mode: 'speaking' })
    expect(h.store.getState().status).toBe('assistant_speaking')
  })

  it('goes back to listening when the user interrupts, and ignores repeats', async () => {
    const h = harness()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    h.sdk().onModeChange({ mode: 'listening' })
    h.sdk().onMessage({ role: 'user' })
    h.sdk().onMessage({ role: 'user' })
    h.sdk().onModeChange({ mode: 'listening' })
    expect(h.store.getState().status).toBe('processing_user_turn')
    // A transcript that lands while the agent is still talking changes nothing.
    h.sdk().onModeChange({ mode: 'speaking' })
    h.sdk().onMessage({ role: 'user' })
    expect(h.store.getState().status).toBe('assistant_speaking')
  })

  it('leaves the card alone on an SDK error that does not end the call', async () => {
    const h = harness()
    await h.connect()
    h.sdk().onError('Failed to set input muted state')
    expect(h.store.getState().status).toBe('assistant_speaking')
    expect(h.requestEnd).not.toHaveBeenCalled()
  })
})

describe('hanging up', () => {
  it.each<[string, (h: ReturnType<typeof harness>) => void]>([
    ['while Claude is speaking', () => {}],
    ['while listening', (h) => h.sdk().onModeChange({ mode: 'listening' })],
    [
      'while thinking',
      (h) => {
        h.sdk().onModeChange({ mode: 'listening' })
        h.sdk().onMessage({ role: 'user' })
      },
    ],
  ])('ends the call and tells the server, %s', async (_name, arrange) => {
    const h = harness()
    await h.connect()
    arrange(h)

    h.call.hangUp()
    expect(h.store.getState().status).toBe('idle')
    await settle()

    expect(h.conversation.endSession).toHaveBeenCalledOnce()
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
    // The SDK hangs up first, then the server is told.
    expect(h.order.slice(-2)).toEqual(['sdk.endSession', `requestEnd:${SESSION}`])
    expect(h.events('voice.session.ended')).toEqual([
      {
        boardId: BOARD,
        voiceSessionId: SESSION,
        metadata: expect.objectContaining({ pipeline: 'agents', endReason: 'user_closed', outcome: 'success' }),
      },
    ])
  })

  it('still tells the server when the SDK fails to hang up', async () => {
    const h = harness()
    await h.connect()
    h.conversation.endSession.mockRejectedValueOnce(new Error('already closed'))
    h.call.hangUp()
    await settle()
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
  })

  it('ignores the disconnect and mode events its own hang-up causes', async () => {
    const h = harness()
    await h.connect()
    h.call.hangUp()
    h.sdk().onDisconnect({ reason: 'user' })
    h.sdk().onModeChange({ mode: 'listening' })
    h.sdk().onMessage({ role: 'user' })
    await settle()
    expect(h.store.getState().status).toBe('idle')
    expect(h.requestEnd).toHaveBeenCalledOnce()
    expect(h.events('voice.session.ended')).toHaveLength(1)
  })

  it('does nothing twice', async () => {
    const h = harness()
    await h.connect()
    h.call.hangUp()
    h.call.hangUp()
    await settle()
    expect(h.conversation.endSession).toHaveBeenCalledOnce()
    expect(h.requestEnd).toHaveBeenCalledOnce()
  })

  it('closed while still connecting: ends the SDK session when it arrives and tells the server', async () => {
    const h = harness()
    const started = h.call.start()
    h.call.hangUp()
    expect(h.store.getState().status).toBe('idle')
    expect(h.requestEnd).not.toHaveBeenCalled()

    h.connectLater()
    await started
    await settle()
    expect(h.conversation.endSession).toHaveBeenCalledOnce()
    expect(h.conversation.sendUserMessage).not.toHaveBeenCalled()
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(h.store.getState().status).toBe('idle')
    expect(h.events('voice.session.ended')).toHaveLength(1)
  })

  it('closed while still connecting, and the connect then fails: no error card, the server is told', async () => {
    const h = harness()
    const started = h.call.start()
    h.call.hangUp()
    h.failToStart(new Error('connect failed'))
    await started
    await settle()
    expect(h.store.getState().status).toBe('idle')
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
  })
})

describe('a call that fails to start', () => {
  it('shows a denied microphone on the card, tells the server, and offers Retry', async () => {
    const h = harness()
    const started = h.call.start()
    h.failToStart(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }))
    await started
    await settle()

    const state = h.store.getState()
    expect(state.status).toBe('error')
    expect(state.error).toMatchObject({ kind: 'mic_denied', recoverable: true })
    expect(state.error?.message).toContain('Permission denied')
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(h.conversation.sendUserMessage).not.toHaveBeenCalled()
    expect(h.events('voice.session.ended')).toEqual([
      {
        boardId: BOARD,
        voiceSessionId: SESSION,
        metadata: expect.objectContaining({ pipeline: 'agents', endReason: 'error', outcome: 'failed', kind: 'mic_denied' }),
      },
    ])
  })

  it('shows a connect error the same way', async () => {
    const h = harness()
    const started = h.call.start()
    h.failToStart(new Error('could not establish pc connection'))
    await started
    await settle()
    expect(h.store.getState()).toMatchObject({ status: 'error', error: { kind: 'unknown', recoverable: true } })
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
  })

  it('shows an SDK that will not load the same way', async () => {
    const h = harness()
    h.loadSdk.mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
    await h.call.start()
    await settle()
    expect(h.store.getState().status).toBe('error')
    expect(h.startSession).not.toHaveBeenCalled()
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
  })

  it('fails without loading the SDK when the server sent no usable credential', async () => {
    const h = harness({ connection: null, connectionError: 'The voice server sent no credential' })
    await h.call.start()
    await settle()
    expect(h.loadSdk).not.toHaveBeenCalled()
    expect(h.store.getState()).toMatchObject({ status: 'error', error: { recoverable: true } })
    expect(h.store.getState().error?.message).toContain('The voice server sent no credential')
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
  })

  it('closing the error card dismisses it without a second end request or event', async () => {
    const h = harness()
    const started = h.call.start()
    h.failToStart(new Error('connect failed'))
    await started
    h.call.hangUp()
    await settle()
    expect(h.store.getState().status).toBe('idle')
    expect(h.requestEnd).toHaveBeenCalledOnce()
    expect(h.events('voice.session.ended')).toHaveLength(1)
    expect(h.conversation.endSession).not.toHaveBeenCalled()
  })
})

describe('a call that ends by itself', () => {
  it('takes the card away and tells the server when the agent ends the call', async () => {
    const h = harness()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    h.sdk().onDisconnect({ reason: 'agent' })
    await settle()
    expect(h.store.getState().status).toBe('idle')
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(h.events('voice.session.ended')[0]).toMatchObject({
      voiceSessionId: SESSION,
      metadata: { pipeline: 'agents', endReason: 'agent_ended' },
    })
    // Nothing left to hang up.
    h.call.hangUp()
    expect(h.conversation.endSession).not.toHaveBeenCalled()
  })

  it.each<[string, (h: ReturnType<typeof harness>) => void, VoiceSessionStatus]>([
    ['while Claude is speaking', () => {}, 'assistant_speaking'],
    ['while listening', (h) => h.sdk().onModeChange({ mode: 'listening' }), 'listening'],
    [
      'while thinking',
      (h) => {
        h.sdk().onModeChange({ mode: 'listening' })
        h.sdk().onMessage({ role: 'user' })
      },
      'processing_user_turn',
    ],
  ])('shows a dropped connection on the card and tells the server, %s', async (_name, arrange, before) => {
    const h = harness()
    await h.connect()
    arrange(h)
    expect(h.store.getState().status).toBe(before)

    h.sdk().onDisconnect({ reason: 'error', message: 'ICE failed' })
    await settle()
    const state = h.store.getState()
    expect(state.status).toBe('error')
    expect(state.error).toMatchObject({ recoverable: true })
    expect(state.error?.message).toContain('ICE failed')
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(h.events('voice.session.ended')[0]).toMatchObject({ metadata: { endReason: 'error', outcome: 'failed' } })
  })

  it('a drop while still connecting is a failed start, reported once', async () => {
    const h = harness()
    const started = h.call.start()
    await settle()
    h.sdk().onDisconnect({ reason: 'error', message: 'socket closed' })
    h.failToStart(new Error('socket closed'))
    await started
    await settle()
    expect(h.store.getState().status).toBe('error')
    expect(h.requestEnd).toHaveBeenCalledOnce()
    expect(h.events('voice.session.ended')).toHaveLength(1)
  })
})

describe("the card's timing on an Agents call, with a 4 s delay before \"Listening\"", () => {
  /** The default 1.2 s hold on pauses, and "Listening" as a reminder after 4 s of silence. */
  const timed = () => harness({ speechPauseHoldMs: undefined, turnNudgeMs: TURN_NUDGE_MS })
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  /** Claude's audio goes quiet and stays quiet past the hold. */
  async function replyEnds(h: ReturnType<typeof harness>) {
    h.sdk().onModeChange({ mode: 'listening' })
    await pass(SPEECH_PAUSE_HOLD_MS)
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('the hold is 1.2 s, "Listening" has no delay by default, and a reminder waits 4 s unless told otherwise', () => {
    expect(SPEECH_PAUSE_HOLD_MS).toBe(1200)
    expect(YOUR_TURN_DELAY_MS).toBe(0)
    expect(TURN_NUDGE_MS).toBe(4000)
  })

  it('a pause between sentences does not change the card', async () => {
    const h = timed()
    await h.connect()
    h.statuses.length = 0

    h.sdk().onModeChange({ mode: 'listening' })
    await pass(SPEECH_PAUSE_HOLD_MS - 1)
    h.sdk().onModeChange({ mode: 'speaking' })
    await pass(10_000)

    expect(h.statuses).toEqual([])
    expect(h.store.getState().status).toBe('assistant_speaking')
  })

  it('gives every pause its own full hold', async () => {
    const h = timed()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    await pass(800)
    h.sdk().onModeChange({ mode: 'speaking' })
    h.sdk().onModeChange({ mode: 'listening' })
    await pass(800)
    expect(h.store.getState().status).toBe('assistant_speaking')
    await pass(400)
    expect(h.store.getState().status).toBe('listening')
  })

  it('a silence longer than the hold ends the reply: the card goes quiet, without "Listening"', async () => {
    const h = timed()
    await h.connect()
    h.statuses.length = 0
    await replyEnds(h)
    expect(h.statuses).toEqual(['listening'])
    expect(h.store.getState()).toMatchObject({ status: 'listening', turnPromptHeld: true })
  })

  it('shows "Listening" once the silence has lasted about 4 s, and not before', async () => {
    const h = timed()
    await h.connect()
    await replyEnds(h)
    await pass(3500)
    expect(h.store.getState().turnPromptHeld).toBe(true)
    await pass(500)
    expect(h.store.getState()).toMatchObject({ status: 'listening' })
    expect(h.store.getState().turnPromptHeld).toBeUndefined()
  })

  it('does not show "Listening" while the user is speaking', async () => {
    const h = timed()
    h.conversation.getInputVolume.mockReturnValue(0.02) // the room, during Claude's opener
    await h.connect()
    await pass(2000)
    await replyEnds(h)

    h.conversation.getInputVolume.mockReturnValue(0.4) // the user answers, at length
    await pass(8000)
    expect(h.store.getState().turnPromptHeld).toBe(true)

    h.conversation.getInputVolume.mockReturnValue(0.02) // and trails off without a transcript
    await pass(3500)
    expect(h.store.getState().turnPromptHeld).toBe(true)
    await pass(500)
    expect(h.store.getState().turnPromptHeld).toBeUndefined()
  })

  it('treats steady room noise as silence', async () => {
    const h = timed()
    h.conversation.getInputVolume.mockReturnValue(0.3)
    await h.connect()
    await replyEnds(h)
    await pass(TURN_NUDGE_MS)
    expect(h.store.getState().turnPromptHeld).toBeUndefined()
  })

  it('still reminds when the microphone meter throws', async () => {
    const h = timed()
    h.conversation.getInputVolume.mockImplementation(() => {
      throw new Error('no analyser')
    })
    await h.connect()
    await replyEnds(h)
    await pass(TURN_NUDGE_MS)
    expect(h.store.getState()).toMatchObject({ status: 'listening' })
    expect(h.store.getState().turnPromptHeld).toBeUndefined()
  })

  it('Claude speaking again cancels the reminder, and the next silence starts a new count', async () => {
    const h = timed()
    await h.connect()
    await replyEnds(h)
    await pass(3000)
    h.sdk().onModeChange({ mode: 'speaking' })
    expect(h.store.getState().status).toBe('assistant_speaking')
    await pass(10_000)
    expect(h.store.getState().status).toBe('assistant_speaking')

    await replyEnds(h)
    await pass(3500)
    expect(h.store.getState().turnPromptHeld).toBe(true)
    await pass(500)
    expect(h.store.getState().turnPromptHeld).toBeUndefined()
  })

  it('an interruption ends the reply at once, with no hold', async () => {
    const h = timed()
    await h.connect()
    h.sdk().onInterruption()
    expect(h.store.getState()).toMatchObject({ status: 'listening', turnPromptHeld: true })
    // The SDK reports listening for the same interruption; nothing more happens.
    h.sdk().onModeChange({ mode: 'listening' })
    await pass(SPEECH_PAUSE_HOLD_MS)
    expect(h.store.getState()).toMatchObject({ status: 'listening', turnPromptHeld: true })
    // An interruption when Claude is not speaking changes nothing.
    h.sdk().onInterruption()
    expect(h.store.getState().status).toBe('listening')
  })

  it('a user turn inside the hold shows "Thinking" straight away', async () => {
    const h = timed()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    await pass(500)
    h.sdk().onMessage({ role: 'user' })
    expect(h.store.getState().status).toBe('processing_user_turn')
    await pass(10_000)
    expect(h.store.getState().status).toBe('processing_user_turn')
    h.sdk().onModeChange({ mode: 'speaking' })
    expect(h.store.getState().status).toBe('assistant_speaking')
  })

  it('a user turn during the quiet shows "Thinking" and cancels the reminder', async () => {
    const h = timed()
    await h.connect()
    await replyEnds(h)
    h.sdk().onMessage({ role: 'user' })
    expect(h.store.getState().status).toBe('processing_user_turn')
    await pass(10_000)
    expect(h.store.getState().status).toBe('processing_user_turn')
  })

  it.each<[string, (h: ReturnType<typeof harness>) => Promise<void> | void]>([
    ['inside the hold', (h) => h.sdk().onModeChange({ mode: 'listening' })],
    ['during the quiet', (h) => replyEnds(h)],
  ])('hanging up %s leaves no timer behind', async (_name, arrange) => {
    const h = timed()
    await h.connect()
    await arrange(h)
    h.call.hangUp()
    expect(vi.getTimerCount()).toBe(0)
    await pass(10_000)
    expect(h.store.getState().status).toBe('idle')
    expect(h.requestEnd).toHaveBeenCalledExactlyOnceWith(SESSION)
  })

  it('a call that drops inside the hold shows the error and leaves no timer behind', async () => {
    const h = timed()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    h.sdk().onDisconnect({ reason: 'error', message: 'ICE failed' })
    expect(vi.getTimerCount()).toBe(0)
    await pass(10_000)
    expect(h.store.getState().status).toBe('error')
  })

  it('reads the microphone only once the call is connected, and not after it ends', async () => {
    const h = timed()
    const started = h.call.start()
    await pass(2000)
    expect(h.conversation.getInputVolume).not.toHaveBeenCalled()
    h.connectLater()
    await started
    await pass(1000)
    expect(h.conversation.getInputVolume).toHaveBeenCalledTimes(4)
    h.sdk().onDisconnect({ reason: 'agent' })
    await pass(5000)
    expect(h.conversation.getInputVolume).toHaveBeenCalledTimes(4)
  })

  it('with both timings at 0 the card follows the SDK at once and shows "Listening" at once', async () => {
    const h = harness()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    expect(h.store.getState().status).toBe('listening')
    expect(h.store.getState().turnPromptHeld).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("the card's timing on an Agents call, by default and with the browser's overrides", () => {
  /** Neither timing passed: the browser's overrides, else the defaults. */
  const byDefault = () => harness({ speechPauseHoldMs: undefined, turnNudgeMs: undefined })
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const cardTiming = (h: ReturnType<typeof harness>) =>
    (h.events('voice.session.started')[0] as { metadata: { cardTiming: unknown } }).metadata.cardTiming
  function setOverrides(values: Record<string, string>) {
    vi.stubGlobal('localStorage', { getItem: (key: string) => values[key] ?? null })
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows "Listening" the moment the hold ends: the card never leaves the screen', async () => {
    const h = byDefault()
    await h.connect()
    h.statuses.length = 0

    h.sdk().onModeChange({ mode: 'listening' })
    await pass(SPEECH_PAUSE_HOLD_MS - 1)
    expect(h.store.getState().status).toBe('assistant_speaking')
    await pass(1)
    expect(h.statuses).toEqual(['listening'])
    expect(h.store.getState().turnPromptHeld).toBeUndefined()

    // No reminder is running and nothing changes later.
    expect(vi.getTimerCount()).toBe(0)
    await pass(30_000)
    expect(h.statuses).toEqual(['listening'])
    expect(h.conversation.getInputVolume).not.toHaveBeenCalled()
  })

  it('still holds through a pause between sentences', async () => {
    const h = byDefault()
    await h.connect()
    h.statuses.length = 0
    h.sdk().onModeChange({ mode: 'listening' })
    await pass(800)
    h.sdk().onModeChange({ mode: 'speaking' })
    await pass(10_000)
    expect(h.statuses).toEqual([])
  })

  it('shows "Listening" at once when the user interrupts', async () => {
    const h = byDefault()
    await h.connect()
    h.sdk().onInterruption()
    expect(h.store.getState().status).toBe('listening')
    expect(h.store.getState().turnPromptHeld).toBeUndefined()
  })

  it('goes "Listening", "Thinking", "Claude is speaking" through a user turn', async () => {
    const h = byDefault()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    await pass(SPEECH_PAUSE_HOLD_MS)
    h.statuses.length = 0
    h.sdk().onMessage({ role: 'user' })
    h.sdk().onModeChange({ mode: 'speaking' })
    expect(h.statuses).toEqual(['user_speaking', 'processing_user_turn', 'assistant_speaking'])
  })

  it('records the timing the call ran with in voice.session.started', async () => {
    const h = byDefault()
    await h.connect()
    expect(cardTiming(h)).toEqual({ holdMs: 1200, yourTurnMs: 0 })
  })

  it("uses the browser's overrides for both timings, and records them", async () => {
    setOverrides({ [VOICE_CARD_HOLD_KEY]: '300', [VOICE_CARD_YOUR_TURN_KEY]: '1000' })
    const h = byDefault()
    await h.connect()
    expect(cardTiming(h)).toEqual({ holdMs: 300, yourTurnMs: 1000 })

    h.sdk().onModeChange({ mode: 'listening' })
    await pass(299)
    expect(h.store.getState().status).toBe('assistant_speaking')
    await pass(1)
    // With a delay the card is off screen first.
    expect(h.store.getState()).toMatchObject({ status: 'listening', turnPromptHeld: true })
    await pass(700)
    expect(h.store.getState().turnPromptHeld).toBe(true)
    await pass(300)
    expect(h.store.getState().turnPromptHeld).toBeUndefined()
  })

  it('an override of 0 for the hold makes the card follow the SDK at once', async () => {
    setOverrides({ [VOICE_CARD_HOLD_KEY]: '0' })
    const h = byDefault()
    await h.connect()
    h.sdk().onModeChange({ mode: 'listening' })
    expect(h.store.getState().status).toBe('listening')
  })

  it('ignores override values that are not whole milliseconds in range', async () => {
    setOverrides({ [VOICE_CARD_HOLD_KEY]: 'fast', [VOICE_CARD_YOUR_TURN_KEY]: '-5' })
    const h = byDefault()
    await h.connect()
    expect(cardTiming(h)).toEqual({ holdMs: 1200, yourTurnMs: 0 })
  })

  it('falls back to the defaults when localStorage cannot be read', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError')
      },
    })
    const h = byDefault()
    await h.connect()
    expect(cardTiming(h)).toEqual({ holdMs: 1200, yourTurnMs: 0 })
  })

  it('a timing passed to the call wins over the override', async () => {
    setOverrides({ [VOICE_CARD_HOLD_KEY]: '300', [VOICE_CARD_YOUR_TURN_KEY]: '1000' })
    const h = harness({ speechPauseHoldMs: 50, turnNudgeMs: 0 })
    await h.connect()
    expect(cardTiming(h)).toEqual({ holdMs: 50, yourTurnMs: 0 })
  })
})

describe("the spectrum for the card's bars", () => {
  it('is null until the call is live, then follows the side asked for, and is null after hang-up', async () => {
    const h = harness()
    expect(h.call.readFrequencyData('input')).toBeNull()
    await h.connect()
    expect(h.call.readFrequencyData('input')).toEqual(new Uint8Array([1]))
    expect(h.call.readFrequencyData('output')).toEqual(new Uint8Array([2]))
    h.call.hangUp()
    expect(h.call.readFrequencyData('input')).toBeNull()
  })

  it('a meter that throws reads as no data', async () => {
    const h = harness()
    await h.connect()
    h.conversation.getInputByteFrequencyData.mockImplementation(() => {
      throw new Error('no analyser')
    })
    expect(h.call.readFrequencyData('input')).toBeNull()
  })
})
