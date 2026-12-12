import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The branch point on Speak (step 5 of the ElevenLabs Agents plan). The
 * manager, the Agents call and the store are the real ones; the VadController
 * (the app's pipeline), the persistence controller, the two media-server
 * calls and the ElevenLabs SDK are stand-ins.
 */

const SESSION_1 = '11111111-2222-4333-8444-555555555555'
const SESSION_2 = '11111111-2222-4333-8444-666666666666'
const BOARD = '22222222-3333-4444-8555-666666666666'
const EDGE = '33333333-4444-4555-8666-777777777777'

const mocks = vi.hoisted(() => {
  const conversation = {
    endSession: vi.fn(async () => {}),
    sendUserMessage: vi.fn(),
  }
  return {
    conversation,
    sdkStartSession: vi.fn<(options: Record<string, unknown>) => Promise<typeof conversation>>(async () => conversation),
    requestAgentCredential: vi.fn(),
    requestVoiceSessionEnd: vi.fn<(sessionId: string) => Promise<void>>(async () => {}),
    controller: {
      startSession: vi.fn(),
      releaseSession: vi.fn(),
      logEvent: vi.fn(),
      endSession: vi.fn(),
      recordUtterance: vi.fn(),
      isActive: vi.fn(() => false),
      getSessionId: vi.fn(() => null),
      getProcessingLog: vi.fn(() => []),
    },
    vadInstances: [] as Array<{
      opts: Record<string, unknown>
      start: ReturnType<typeof vi.fn>
      userClickedStop: ReturnType<typeof vi.fn>
      userClickedClose: ReturnType<typeof vi.fn>
      userClickedRetry: ReturnType<typeof vi.fn>
    }>,
  }
})

vi.mock('@elevenlabs/client', () => ({ Conversation: { startSession: mocks.sdkStartSession } }))
vi.mock('../../eventTracker', () => ({ trackEvent: vi.fn() }))
vi.mock('../../supabaseClient', () => ({ supabase: null }))
vi.mock('../voiceSessionController', () => ({ voiceSessionController: mocks.controller }))
vi.mock('../voicePipelineSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../voicePipelineSwitch')>()),
  requestAgentCredential: mocks.requestAgentCredential,
  requestVoiceSessionEnd: mocks.requestVoiceSessionEnd,
}))
vi.mock('../vadController', () => ({
  // Stands in for the app's pipeline: start() opens the card as the real one does.
  VadController: class {
    opts: Record<string, unknown>
    start = vi.fn(async () => {
      const { voiceSessionStore } = await import('../voiceSessionStore')
      voiceSessionStore.userClickedSpeak()
      voiceSessionStore.initComplete()
    })
    userClickedStop = vi.fn()
    userClickedClose = vi.fn(async () => {
      const { voiceSessionStore } = await import('../voiceSessionStore')
      voiceSessionStore.userClickedClose()
    })
    userClickedRetry = vi.fn(async () => {})
    constructor(opts: Record<string, unknown>) {
      this.opts = opts
      mocks.vadInstances.push(this)
    }
  },
}))

const AGENTS_ANSWER = {
  pipeline: 'agents',
  connection: {
    credential: { connectionType: 'webrtc', conversationToken: 'el-token' },
    sessionToken: 'weave-token',
  },
}

const SPEAK = {
  boardId: BOARD,
  connectionContext: 'connection context',
  nodeContent: 'node content',
  anchorEdgeId: EDGE,
  anchorHint: null,
  boardSnapshot: { nodes: [], edges: [], captured_at: '2026-12-11T00:00:00.000Z' },
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A fresh manager and store per test: both keep module-level state. */
async function load() {
  const manager = await import('../voiceSessionManager')
  const { voiceSessionStore } = await import('../voiceSessionStore')
  return { ...manager, store: voiceSessionStore }
}

/** What the browser opt-in used to read. Nothing reads it now: the tests set it to show it changes nothing. */
function setOldBrowserFlag(value: string | null) {
  const getItem = vi.fn((key: string) => (key === 'weave.voicePipeline' ? value : null))
  vi.stubGlobal('localStorage', { getItem })
  return getItem
}
const SWITCH_OFF = { pipeline: 'app', reason: 'switch_off' }

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.vadInstances.length = 0
  // mockReset, not only clear: a queued once-value must not leak into the next test.
  mocks.controller.startSession.mockReset().mockResolvedValueOnce(SESSION_1).mockResolvedValueOnce(SESSION_2)
  mocks.sdkStartSession.mockReset()
  mocks.requestAgentCredential.mockReset()
  mocks.sdkStartSession.mockImplementation(async () => mocks.conversation)
  mocks.requestAgentCredential.mockResolvedValue(AGENTS_ANSWER)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Speak while the server switch is off', () => {
  beforeEach(() => mocks.requestAgentCredential.mockResolvedValue(SWITCH_OFF))

  it('runs the app pipeline on the row it created, as before Agents', async () => {
    const { beginVoiceSession } = await load()
    await beginVoiceSession(SPEAK)

    expect(mocks.requestAgentCredential).toHaveBeenCalledOnce()
    expect(mocks.sdkStartSession).not.toHaveBeenCalled()
    expect(mocks.controller.startSession).toHaveBeenCalledExactlyOnceWith({
      anchorEdgeId: EDGE,
      anchorHint: null,
      boardSnapshot: SPEAK.boardSnapshot,
    })
    expect(mocks.vadInstances).toHaveLength(1)
    expect(mocks.vadInstances[0]!.opts).toEqual({
      boardId: BOARD,
      connectionContext: 'connection context',
      nodeContent: 'node content',
    })
    expect(mocks.vadInstances[0]!.start).toHaveBeenCalledOnce()
    expect(mocks.controller.releaseSession).not.toHaveBeenCalled()
  })

  it('still runs the app pipeline when the session row could not be created', async () => {
    mocks.controller.startSession.mockReset().mockRejectedValueOnce(new Error('rpc failed'))
    const { beginVoiceSession } = await load()
    await beginVoiceSession(SPEAK)
    expect(mocks.vadInstances).toHaveLength(1)
    expect(mocks.vadInstances[0]!.start).toHaveBeenCalledOnce()
  })

  it('sends Stop, Close and Retry to the app pipeline', async () => {
    const { beginVoiceSession, voiceUserClickedStop, voiceUserClickedRetry, voiceUserClickedClose } = await load()
    await beginVoiceSession(SPEAK)
    const vad = mocks.vadInstances[0]!
    voiceUserClickedStop()
    await voiceUserClickedRetry()
    voiceUserClickedClose()
    expect(vad.userClickedStop).toHaveBeenCalledOnce()
    expect(vad.userClickedRetry).toHaveBeenCalledOnce()
    expect(vad.userClickedClose).toHaveBeenCalledOnce()
    expect(mocks.requestVoiceSessionEnd).not.toHaveBeenCalled()
  })
})

describe('the browser has no say in the pipeline', () => {
  it.each([
    ['no flag', null],
    ['weave.voicePipeline=agents', 'agents'],
    ['weave.voicePipeline=app', 'app'],
  ])('the server is asked and obeyed, and localStorage is not read: %s', async (_name, flag) => {
    const getItem = setOldBrowserFlag(flag)
    const first = await load()
    await first.beginVoiceSession(SPEAK)
    expect(mocks.sdkStartSession).toHaveBeenCalledOnce()
    expect(mocks.vadInstances).toHaveLength(0)

    vi.resetModules()
    mocks.requestAgentCredential.mockResolvedValue(SWITCH_OFF)
    const second = await load()
    await second.beginVoiceSession(SPEAK)
    expect(mocks.requestAgentCredential).toHaveBeenCalledTimes(2)
    expect(mocks.sdkStartSession).toHaveBeenCalledOnce()
    expect(mocks.vadInstances).toHaveLength(1)
    expect(getItem).not.toHaveBeenCalledWith('weave.voicePipeline')
  })
})

describe('Speak, before a credential', () => {
  it('asks the token route for the row it just created', async () => {
    const { beginVoiceSession } = await load()
    await beginVoiceSession(SPEAK)
    expect(mocks.controller.startSession).toHaveBeenCalledOnce()
    expect(mocks.requestAgentCredential).toHaveBeenCalledExactlyOnceWith({
      sessionId: SESSION_1,
      boardId: BOARD,
      anchorEdgeId: EDGE,
    })
    // The row is created first, exactly as on the app pipeline.
    expect(mocks.controller.startSession.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.requestAgentCredential.mock.invocationCallOrder[0]!,
    )
  })

  it.each([
    ['the server says app', 'switch_off', 'success'],
    ['the mint failed', 'mint_failed', 'degraded'],
    ['the request timed out', 'timeout', 'degraded'],
    ['the request failed', 'request_failed', 'degraded'],
    ['the server refused', 'http_401', 'degraded'],
  ])('runs the app pipeline on the same row when %s', async (_name, reason, outcome) => {
    mocks.requestAgentCredential.mockResolvedValue({ pipeline: 'app', reason })
    const { beginVoiceSession, store } = await load()
    await beginVoiceSession(SPEAK)

    expect(mocks.vadInstances).toHaveLength(1)
    expect(mocks.vadInstances[0]!.start).toHaveBeenCalledOnce()
    expect(store.getState().status).toBe('assistant_speaking')
    // Same row: one create, and the controller still holds it for the app pipeline.
    expect(mocks.controller.startSession).toHaveBeenCalledOnce()
    expect(mocks.controller.releaseSession).not.toHaveBeenCalled()
    expect(mocks.sdkStartSession).not.toHaveBeenCalled()
    expect(mocks.requestVoiceSessionEnd).not.toHaveBeenCalled()
    // Why it fell back goes on the row's log.
    expect(mocks.controller.logEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        phase: 'voice.pipeline.selected',
        outcome,
        detail: { pipeline: 'app', reason },
      }),
    )
  })

  it('does not ask the token route when there is no row to label', async () => {
    mocks.controller.startSession.mockReset().mockRejectedValueOnce(new Error('rpc failed'))
    const { beginVoiceSession } = await load()
    await beginVoiceSession(SPEAK)
    expect(mocks.requestAgentCredential).not.toHaveBeenCalled()
    expect(mocks.vadInstances).toHaveLength(1)
  })

  it('ignores a second Speak while the row is still being created', async () => {
    let created!: (id: string) => void
    mocks.controller.startSession.mockReset().mockReturnValueOnce(new Promise((resolve) => (created = resolve)))
    const { beginVoiceSession } = await load()
    const first = beginVoiceSession(SPEAK)
    await settle()
    await beginVoiceSession(SPEAK)
    expect(mocks.controller.startSession).toHaveBeenCalledOnce()
    created(SESSION_1)
    await first
    expect(mocks.requestAgentCredential).toHaveBeenCalledOnce()
    expect(mocks.sdkStartSession).toHaveBeenCalledOnce()
  })

  it('ignores a second Speak while the first is still choosing', async () => {
    let answer!: (value: unknown) => void
    mocks.requestAgentCredential.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { beginVoiceSession } = await load()
    const first = beginVoiceSession(SPEAK)
    await settle()
    await beginVoiceSession(SPEAK)
    expect(mocks.controller.startSession).toHaveBeenCalledOnce()
    answer({ pipeline: 'app', reason: 'switch_off' })
    await first
    expect(mocks.vadInstances).toHaveLength(1)
  })
})

describe('Speak, once the server answers agents', () => {
  it('runs the call on Agents and leaves the row to the server', async () => {
    const { beginVoiceSession, store } = await load()
    await beginVoiceSession(SPEAK)

    expect(mocks.vadInstances).toHaveLength(0)
    expect(mocks.sdkStartSession).toHaveBeenCalledOnce()
    expect(mocks.sdkStartSession.mock.calls[0]![0]).toMatchObject({
      connectionType: 'webrtc',
      conversationToken: 'el-token',
      dynamicVariables: { secret__weave_session: 'weave-token', weave_probe: 'weave-probe-ok' },
    })
    expect(mocks.conversation.sendUserMessage).toHaveBeenCalledExactlyOnceWith('Begin.')
    expect(store.getState().status).toBe('assistant_speaking')

    // The client lets go of the row: no utterances, no end_voice_session (which also fires deposits).
    expect(mocks.controller.releaseSession).toHaveBeenCalledOnce()
    expect(mocks.controller.recordUtterance).not.toHaveBeenCalled()
    expect(mocks.controller.endSession).not.toHaveBeenCalled()
    expect(mocks.controller.logEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['Stop', 'voiceUserClickedStop'],
    ['Close', 'voiceUserClickedClose'],
  ] as const)('%s hangs up and calls the end route; nothing is written by the client', async (_name, action) => {
    const manager = await load()
    await manager.beginVoiceSession(SPEAK)
    manager[action]()
    await settle()

    expect(manager.store.getState().status).toBe('idle')
    expect(mocks.conversation.endSession).toHaveBeenCalledOnce()
    expect(mocks.requestVoiceSessionEnd).toHaveBeenCalledExactlyOnceWith(SESSION_1)
    expect(mocks.controller.recordUtterance).not.toHaveBeenCalled()
    expect(mocks.controller.endSession).not.toHaveBeenCalled()
    expect(mocks.vadInstances).toHaveLength(0)
  })

  it('a second call after hanging up is a new session', async () => {
    const { beginVoiceSession, voiceUserClickedClose } = await load()
    await beginVoiceSession(SPEAK)
    voiceUserClickedClose()
    await settle()
    await beginVoiceSession(SPEAK)
    expect(mocks.controller.startSession).toHaveBeenCalledTimes(2)
    expect(mocks.requestAgentCredential).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: SESSION_2 }))
    expect(mocks.sdkStartSession).toHaveBeenCalledTimes(2)
  })

  it('never falls back to the app pipeline when the call fails to start', async () => {
    mocks.sdkStartSession.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }))
    const { beginVoiceSession, store } = await load()
    await beginVoiceSession(SPEAK)
    await settle()

    expect(mocks.vadInstances).toHaveLength(0)
    expect(store.getState()).toMatchObject({ status: 'error', error: { kind: 'mic_denied', recoverable: true } })
    expect(mocks.requestVoiceSessionEnd).toHaveBeenCalledExactlyOnceWith(SESSION_1)
    expect(mocks.controller.endSession).not.toHaveBeenCalled()
    // A second Speak cannot start under the error card.
    await beginVoiceSession(SPEAK)
    expect(mocks.controller.startSession).toHaveBeenCalledOnce()
  })

  it('shows the error and calls the end route when the answer held no usable credential', async () => {
    mocks.requestAgentCredential.mockResolvedValue({
      pipeline: 'agents',
      connection: null,
      reason: 'The voice server sent no credential',
    })
    const { beginVoiceSession, store } = await load()
    await beginVoiceSession(SPEAK)
    await settle()
    expect(mocks.vadInstances).toHaveLength(0)
    expect(mocks.sdkStartSession).not.toHaveBeenCalled()
    expect(mocks.controller.releaseSession).toHaveBeenCalledOnce()
    expect(store.getState().status).toBe('error')
    expect(mocks.requestVoiceSessionEnd).toHaveBeenCalledExactlyOnceWith(SESSION_1)
  })

  it('Retry after a failed start begins a fresh session', async () => {
    mocks.sdkStartSession.mockRejectedValueOnce(new Error('connect failed'))
    const { beginVoiceSession, voiceUserClickedRetry, store } = await load()
    await beginVoiceSession(SPEAK)
    await settle()
    expect(store.getState().status).toBe('error')

    await voiceUserClickedRetry()
    expect(mocks.controller.startSession).toHaveBeenCalledTimes(2)
    expect(mocks.requestAgentCredential).toHaveBeenLastCalledWith({
      sessionId: SESSION_2,
      boardId: BOARD,
      anchorEdgeId: EDGE,
    })
    expect(mocks.sdkStartSession).toHaveBeenCalledTimes(2)
    expect(store.getState().status).toBe('assistant_speaking')
    // Only the failed session was ended.
    expect(mocks.requestVoiceSessionEnd).toHaveBeenCalledExactlyOnceWith(SESSION_1)
    expect(mocks.vadInstances).toHaveLength(0)
  })

  it('Retry runs the app pipeline on the fresh row if the switch has been turned off meanwhile', async () => {
    mocks.sdkStartSession.mockRejectedValueOnce(new Error('connect failed'))
    const { beginVoiceSession, voiceUserClickedRetry } = await load()
    await beginVoiceSession(SPEAK)
    await settle()

    mocks.requestAgentCredential.mockResolvedValue({ pipeline: 'app', reason: 'switch_off' })
    await voiceUserClickedRetry()
    expect(mocks.vadInstances).toHaveLength(1)
    expect(mocks.vadInstances[0]!.start).toHaveBeenCalledOnce()
    // The app pipeline runs on the new row, never on the one labelled agents.
    expect(mocks.requestAgentCredential).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: SESSION_2 }))
    expect(mocks.controller.releaseSession).toHaveBeenCalledOnce()
  })

  it('closing the error card ends nothing twice, and Speak works again', async () => {
    mocks.sdkStartSession.mockRejectedValueOnce(new Error('connect failed'))
    const { beginVoiceSession, voiceUserClickedClose, store } = await load()
    await beginVoiceSession(SPEAK)
    await settle()
    voiceUserClickedClose()
    await settle()
    expect(store.getState().status).toBe('idle')
    expect(mocks.requestVoiceSessionEnd).toHaveBeenCalledOnce()
    await beginVoiceSession(SPEAK)
    expect(mocks.controller.startSession).toHaveBeenCalledTimes(2)
  })
})
