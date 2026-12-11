import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../eventTracker', () => ({ trackEvent: vi.fn() }))
vi.mock('../../supabaseClient', () => ({ supabase: null }))

import {
  AGENTS_OPENING_MESSAGE,
  WEAVE_PROBE_VALUE,
  createAgentsCall,
  type AgentsSdkStartOptions,
} from '../agentsCall'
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

function harness(overrides: { connection?: AgentConnection | null; connectionError?: string } = {}) {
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
