/**
 * One voice call on ElevenLabs Agents (step 5 of the Agents plan).
 *
 * The session row already exists and the media server has labelled it as an
 * Agents one. This starts the call with the ElevenLabs SDK and drives the
 * same voice card as the app's pipeline, through the store's own transitions.
 *
 * What it does NOT do, because the server does it from ElevenLabs' record:
 * write utterances, call end_voice_session, fire deposits. Its only writes
 * are the two session events in weave_events. It tells the server the call is
 * over (/api/voice-session-end) at hang-up and when the call fails to start;
 * a closed tab is the server sweep's job.
 *
 * The SDK is loaded with a dynamic import, so it is not in the main bundle.
 *
 * The card's timing. The SDK reports "listening" whenever the agent's audio
 * goes quiet, which happens between sentences, and it has no signal for "the
 * reply is over". So "Claude is speaking" is held through a short pause; only
 * a longer silence, or an interruption, ends the reply on the card, which
 * then reads "Listening".
 *
 * A delay before "Listening" can be set (YOUR_TURN_DELAY_MS, 0 by default):
 * the card is then off screen for that long and comes back as a reminder,
 * once the microphone has been quiet too (turnNudge). Both timings can be
 * overridden per browser (voiceCardTiming), to try values on a call.
 */
import { createNodeLogger } from '../../utils/logger'
import { trackEvent } from '../eventTracker'
import { createTurnNudge, type TurnNudge } from './turnNudge'
import { readVoiceCardTiming } from './voiceCardTiming'
import { requestVoiceSessionEnd, type AgentConnection, type AgentCredential } from './voicePipelineSwitch'
import { voiceSessionStore, type VoiceSessionError, type VoiceSessionStore } from './voiceSessionStore'

/** The agent has no first message; this user message makes it open, as on the app's pipeline. */
export const AGENTS_OPENING_MESSAGE = 'Begin.'
/** The agent's prompt still holds {{weave_probe}} with no default, so a call without it fails to start. */
export const WEAVE_PROBE_VALUE = 'weave-probe-ok'
/** A pause in Claude's speech shorter than this does not change the card. */
export const SPEECH_PAUSE_HOLD_MS = 1200
/** How long after Claude's reply the card stays off screen before "Listening". 0: no gap. */
export const YOUR_TURN_DELAY_MS = 0

/** The part of @elevenlabs/client this uses. */
export interface AgentsSdkConversation {
  endSession(): Promise<void>
  sendUserMessage(text: string): void
  /** The microphone level, 0 to 1. */
  getInputVolume(): number
  /** The microphone's spectrum now, 100 Hz to 8 kHz, one byte a bin. */
  getInputByteFrequencyData(): Uint8Array
  /** The same for Claude's voice. */
  getOutputByteFrequencyData(): Uint8Array
}

export type VoiceAudioSide = 'input' | 'output'

export type AgentsSdkStartOptions = AgentCredential & {
  dynamicVariables: Record<string, string>
  onConnect: (props: { conversationId: string }) => void
  onModeChange: (props: { mode: 'speaking' | 'listening' }) => void
  onMessage: (props: { role: 'user' | 'agent' }) => void
  onInterruption: () => void
  onDisconnect: (details: { reason: 'user' | 'agent' | 'error'; message?: string }) => void
  onError: (message: string) => void
}

export interface AgentsSdk {
  Conversation: { startSession(options: AgentsSdkStartOptions): Promise<AgentsSdkConversation> }
}

export interface AgentsCallOptions {
  /** voice_sessions.id of the row the server labelled. */
  sessionId: string
  boardId: string
  /** Null when the server answered "agents" without a usable credential: the call fails to start. */
  connection: AgentConnection | null
  /** Why `connection` is null. */
  connectionError?: string
  store?: VoiceSessionStore
  loadSdk?: () => Promise<AgentsSdk>
  requestEnd?: (sessionId: string) => Promise<void> | void
  track?: typeof trackEvent
  /** Default: the browser's override, else SPEECH_PAUSE_HOLD_MS. 0: the card follows the SDK at once. */
  speechPauseHoldMs?: number
  /** Default: the browser's override, else YOUR_TURN_DELAY_MS. 0: "Listening" shows as soon as Claude's reply is over. */
  turnNudgeMs?: number
}

export interface AgentsCall {
  /** Resolves when the call is live, has failed to start, or was cancelled. Never rejects. */
  start(): Promise<void>
  /** Stop and Close: end the call (or dismiss its error) and take the card away. */
  hangUp(): void
  /** The spectrum of either side now, for the card's bars. Null when the call is not live or has no meter. */
  readFrequencyData(side: VoiceAudioSide): Uint8Array | null
}

type EndReason = 'user_closed' | 'agent_ended' | 'error'

function toStartError(err: unknown): VoiceSessionError {
  const message = err instanceof Error ? err.message : String(err)
  const micDenied = err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'NotFoundError')
  return {
    kind: micDenied ? 'mic_denied' : 'unknown',
    message: micDenied ? `Microphone unavailable: ${message}` : `Could not start the voice call: ${message}`,
    // Retry starts a fresh session; this one is over.
    recoverable: true,
    originalError: err,
  }
}

export function createAgentsCall(opts: AgentsCallOptions): AgentsCall {
  const store = opts.store ?? voiceSessionStore
  const requestEnd = opts.requestEnd ?? requestVoiceSessionEnd
  const track = opts.track ?? trackEvent
  const loadSdk = opts.loadSdk ?? ((): Promise<AgentsSdk> => import('@elevenlabs/client'))
  const log = createNodeLogger('voice-agents', opts.boardId)
  const overrides = readVoiceCardTiming()
  const speechPauseHoldMs = opts.speechPauseHoldMs ?? overrides.speechPauseHoldMs ?? SPEECH_PAUSE_HOLD_MS
  const turnNudgeMs = opts.turnNudgeMs ?? overrides.yourTurnDelayMs ?? YOUR_TURN_DELAY_MS

  let conversation: AgentsSdkConversation | null = null
  let correlationId: string | undefined
  /** The user ended it; SDK events after this are ignored. */
  let hungUp = false
  /** The end route has been called and the ended event written. Once per call. */
  let finished = false
  /** Running while Claude's audio is quiet but the card still says it is speaking. */
  let pauseTimer: ReturnType<typeof setTimeout> | null = null
  let nudge: TurnNudge | null = null

  function clearPause(): void {
    if (pauseTimer !== null) clearTimeout(pauseTimer)
    pauseTimer = null
  }

  function stopTimers(): void {
    clearPause()
    nudge?.stop()
    nudge = null
  }

  function emit(phase: string, outcome: 'success' | 'failed', detail: Record<string, unknown> = {}): void {
    const full = { pipeline: 'agents', ...detail }
    log.info(phase, outcome, full, undefined, { correlationId })
    if (phase === 'voice.session.started' || phase === 'voice.session.ended') {
      track(phase, {
        boardId: opts.boardId,
        voiceSessionId: opts.sessionId,
        metadata: { ...full, correlationId, outcome },
      })
    }
  }

  function finish(endReason: EndReason, detail: Record<string, unknown> = {}): void {
    if (finished) return
    finished = true
    stopTimers()
    void Promise.resolve()
      .then(() => requestEnd(opts.sessionId))
      .catch((err: unknown) => console.warn('[agentsCall] end request failed:', err))
    emit('voice.session.ended', endReason === 'error' ? 'failed' : 'success', { endReason, ...detail })
  }

  /** Show an error on the card from whatever state the call is in, and end the session. */
  function fail(error: VoiceSessionError): void {
    const status = store.getState().status
    if (status === 'initializing') store.initFailed(error)
    else if (status === 'processing_user_turn') store.claudeFailed(error)
    else if (status === 'listening' || status === 'user_speaking' || status === 'assistant_speaking') {
      store.fatalError(error)
    }
    finish('error', { kind: error.kind, message: error.message })
  }

  /** Claude's reply is over: "Listening", at once or, with a delay set, after the card has been away. */
  function endAssistantTurn(): void {
    clearPause()
    if (store.getState().status !== 'assistant_speaking') return
    if (!nudge) return store.playbackEndedNaturally()
    store.playbackEndedNaturally({ holdTurnPrompt: true })
    nudge.arm()
  }

  function onModeChange(mode: 'speaking' | 'listening'): void {
    if (hungUp || finished) return
    if (mode === 'listening') {
      if (store.getState().status !== 'assistant_speaking' || pauseTimer !== null) return
      if (speechPauseHoldMs <= 0) return endAssistantTurn()
      pauseTimer = setTimeout(endAssistantTurn, speechPauseHoldMs)
      return
    }
    // The agent is speaking: a pause that was being held was only a pause.
    clearPause()
    nudge?.disarm()
    // The store only reaches assistant_speaking through a user turn, so walk it there.
    if (store.getState().status === 'listening') {
      store.vadSpeechStarted()
      store.vadSpeechEnded()
    }
    if (store.getState().status === 'processing_user_turn') store.firstAudioChunkArrived()
  }

  /** ElevenLabs cut Claude off because the user spoke: no pause to wait out. */
  function onInterruption(): void {
    if (hungUp || finished) return
    endAssistantTurn()
  }

  /** ElevenLabs sent the user's finished transcript: the reply is being worked on. */
  function onUserTurn(): void {
    if (hungUp || finished) return
    // Inside a held pause, the user's turn means Claude's reply was over.
    if (pauseTimer !== null) endAssistantTurn()
    if (store.getState().status !== 'listening') return
    nudge?.disarm()
    store.vadSpeechStarted()
    store.vadSpeechEnded()
  }

  function onDisconnect(details: { reason: 'user' | 'agent' | 'error'; message?: string }): void {
    if (hungUp || finished) return
    conversation = null
    if (details.reason === 'error') {
      fail({
        kind: 'unknown',
        message: `The voice call dropped: ${details.message ?? 'connection lost'}`,
        recoverable: true,
      })
      return
    }
    // The agent or ElevenLabs ended the call (its 30-minute cap, for one).
    const status = store.getState().status
    if (status === 'initializing') store.userClickedCancel()
    else if (status !== 'idle' && status !== 'error') store.userClickedClose()
    finish('agent_ended', { disconnectReason: details.reason })
  }

  return {
    async start() {
      store.userClickedSpeak()
      correlationId = store.getState().sessionId ?? undefined
      emit('voice.session.started', 'success', {
        boardId: opts.boardId,
        connection: opts.connection?.credential.connectionType ?? null,
        // What this call's card ran with, so a trial value can be read back.
        cardTiming: { holdMs: speechPauseHoldMs, yourTurnMs: turnNudgeMs },
      })

      let started: AgentsSdkConversation
      try {
        if (!opts.connection) throw new Error(opts.connectionError ?? 'no credential')
        const sdk = await loadSdk()
        started = await sdk.Conversation.startSession({
          ...opts.connection.credential,
          dynamicVariables: {
            secret__weave_session: opts.connection.sessionToken,
            weave_probe: WEAVE_PROBE_VALUE,
          },
          onConnect: ({ conversationId }) => emit('voice.agents.connected', 'success', { conversationId }),
          onModeChange: ({ mode }) => onModeChange(mode),
          onMessage: ({ role }) => {
            if (role === 'user') onUserTurn()
          },
          onInterruption,
          onDisconnect,
          onError: (message) => log.warn('voice.agents.sdk_error', 'failed', { message }, undefined, { correlationId }),
        })
      } catch (err) {
        if (hungUp) return finish('user_closed', { beforeConnect: true })
        // The row says agents, so there is no falling back to the app's pipeline here.
        if (!finished) fail(toStartError(err))
        return
      }

      if (hungUp || finished) {
        // Closed, or dropped, while it was still connecting.
        await started.endSession().catch(() => {})
        finish('user_closed', { beforeConnect: true })
        return
      }
      conversation = started
      if (turnNudgeMs > 0) {
        nudge = createTurnNudge({
          readMicLevel: () => started.getInputVolume(),
          onDue: () => {
            if (store.getState().status === 'listening') store.showTurnPrompt()
          },
          nudgeMs: turnNudgeMs,
        })
      }
      started.sendUserMessage(AGENTS_OPENING_MESSAGE)
      // Claude opens the conversation, as on the app's pipeline.
      store.initComplete()
    },

    readFrequencyData(side) {
      try {
        if (!conversation) return null
        return side === 'input'
          ? conversation.getInputByteFrequencyData()
          : conversation.getOutputByteFrequencyData()
      } catch {
        return null
      }
    },

    hangUp() {
      const status = store.getState().status
      if (status === 'idle') return
      if (status === 'error') {
        // The session was ended when the error was shown.
        store.userClickedDismiss()
        return
      }
      hungUp = true
      stopTimers()
      if (status === 'initializing') store.userClickedCancel()
      else store.userClickedClose()

      const live = conversation
      conversation = null
      // Still connecting: start() ends the SDK session once it settles.
      if (!live) return
      void live
        .endSession()
        .catch((err: unknown) => console.warn('[agentsCall] endSession failed:', err))
        .finally(() => finish('user_closed'))
    },
  }
}
