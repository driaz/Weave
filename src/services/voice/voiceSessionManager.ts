/**
 * Singleton wrapper around VadController so any caller (the
 * EdgeDetailPopup Speak button, the VoiceSessionCard's buttons, future
 * keyboard shortcuts) can drive the active session without holding a
 * reference. The controller is created on the first beginVoiceSession()
 * call and cleared when the store returns to idle.
 *
 * Only one session is alive at a time. Calling beginVoiceSession()
 * while another session is active is a no-op — callers are expected to
 * gate on the store status before invoking.
 *
 * Phase 8: beginVoiceSession awaits voiceSessionController.startSession
 * BEFORE constructing the VadController. This guarantees the session
 * row exists by the time the opening turn's "Begin." sentinel reaches
 * recordUtterance. Persistence failure is intentionally non-fatal —
 * the voice session opens regardless, and subsequent recordUtterance
 * calls log to processing_log if the controller never started.
 *
 * ElevenLabs Agents: after the row exists, every Speak click asks the
 * media server which pipeline to run (voicePipelineSwitch.ts; the switch
 * is VOICE_PIPELINE on Fly). Only an "agents" answer starts an AgentsCall
 * instead of the VadController; anything else (the server said "app", an
 * error, a timeout, no row to ask about) runs the app's pipeline below on
 * the same row.
 */

import {
  VadController,
  type TurnTimestamps,
  type VadControllerOptions,
} from './vadController'
import { voiceSessionStore } from './voiceSessionStore'
import { voiceSessionController } from './voiceSessionController'
import { createAgentsCall, type AgentsCall, type VoiceAudioSide } from './agentsCall'
import { requestAgentCredential } from './voicePipelineSwitch'
import type { AnchorHint, BoardSnapshot } from '../../persistence'

let activeController: VadController | null = null
let activeAgentsCall: AgentsCall | null = null
/** What the Agents call was started from: Retry after an error starts a fresh session with it. */
let agentsCallInput: BeginVoiceSessionInput | null = null
/** Between the Speak click and knowing which pipeline runs. */
let choosingPipeline = false

voiceSessionStore.subscribe((state, prev) => {
  if (state.status === 'idle' && prev.status !== 'idle') {
    activeController = null
    activeAgentsCall = null
  }
})

export interface BeginVoiceSessionInput extends VadControllerOptions {
  /**
   * UUID of the edge that anchored this session (the connection the
   * user clicked Speak on), or `null` when the client doesn't hold one
   * — e.g. a connection whose save hasn't returned its id yet. A null
   * with `anchorHint` set is resolved server-side.
   */
  anchorEdgeId: string | null
  /** Launch-edge endpoints for server-side anchor resolution. */
  anchorHint?: AnchorHint | null
  /** Snapshot of the canvas at the moment the modal opened. */
  boardSnapshot: BoardSnapshot
}

export async function beginVoiceSession(
  opts: BeginVoiceSessionInput,
): Promise<void> {
  if (activeController || activeAgentsCall || choosingPipeline) return
  if (voiceSessionStore.getState().status !== 'idle') return

  choosingPipeline = true

  // Phase 8: persistence session FIRST. Awaited so the controller has
  // its session id and counters initialized by the time the opening
  // turn's "Begin." sentinel reaches recordUtterance. The opening
  // sentinel is stripped (controller's sentinel detection handles
  // it), but recordUtterance still requires an active session.
  //
  // A persistence failure here intentionally does NOT block the
  // voice session — voice is the load-bearing user value. The
  // failure is logged to console; subsequent recordUtterance calls
  // will throw "no active session" and the controller-side wiring
  // already swallows those (see VadController persistence hooks).
  const { anchorEdgeId, anchorHint, boardSnapshot, ...vadOpts } = opts
  let sessionId: string | null = null
  try {
    sessionId = await voiceSessionController.startSession({
      anchorEdgeId,
      anchorHint,
      boardSnapshot,
    })
  } catch (err) {
    console.error(
      '[voiceSessionManager] voiceSessionController.startSession failed; ' +
        'continuing without persistence:',
      err,
    )
  }

  let agentsCall: AgentsCall | null = null
  try {
    // No row, nothing for the server to label: the app's pipeline.
    if (sessionId) agentsCall = await chooseAgentsCall(sessionId, opts)
  } finally {
    choosingPipeline = false
  }
  if (agentsCall) {
    activeAgentsCall = agentsCall
    agentsCallInput = opts
    await agentsCall.start()
    return
  }

  const controller = new VadController(vadOpts)
  activeController = controller
  await controller.start()
}

/**
 * Ask the media server which pipeline the session row just created should
 * run. Returns the Agents call to start, or null for the app's pipeline on
 * the same row: the server said "app", or the request failed or timed out.
 */
async function chooseAgentsCall(
  sessionId: string,
  opts: BeginVoiceSessionInput,
): Promise<AgentsCall | null> {
  const askedAt = performance.now()
  const answer = await requestAgentCredential({
    sessionId,
    boardId: opts.boardId,
    anchorEdgeId: opts.anchorEdgeId,
  })
  if (answer.pipeline === 'app') {
    // Lands on the row with the rest of the app pipeline's log.
    voiceSessionController.logEvent({
      phase: 'voice.pipeline.selected',
      outcome: answer.reason === 'switch_off' ? 'success' : 'degraded',
      ts: new Date().toISOString(),
      detail: { pipeline: 'app', reason: answer.reason },
      durationMs: Math.round(performance.now() - askedAt),
    })
    return null
  }

  // The server has labelled the row as an Agents one and ends it itself from
  // ElevenLabs' record. From here the client writes no utterances, never
  // calls end_voice_session and fires no deposits for it, and the app's
  // pipeline must not run on it, even if the call then fails to start.
  voiceSessionController.releaseSession()
  return createAgentsCall({
    sessionId,
    boardId: opts.boardId,
    connection: answer.connection,
    connectionError: answer.reason,
  })
}

export function voiceUserClickedStop(): void {
  // An Agents call has nothing to cut short: ElevenLabs takes the turns, so
  // Stop hangs up, as Close does.
  if (activeAgentsCall) return activeAgentsCall.hangUp()
  activeController?.userClickedStop()
}

export function voiceUserClickedClose(): void {
  if (activeAgentsCall) return activeAgentsCall.hangUp()
  activeController?.userClickedClose()
}

export function voiceUserClickedRetry(): Promise<void> {
  if (activeAgentsCall) {
    // The failed session has been ended; Retry is a fresh one from the same
    // Speak click, on whichever pipeline the switch now says.
    const input = agentsCallInput
    if (voiceSessionStore.getState().status !== 'error' || !input) return Promise.resolve()
    activeAgentsCall.hangUp()
    return beginVoiceSession(input)
  }
  return activeController?.userClickedRetry() ?? Promise.resolve()
}

/**
 * The spectrum of the microphone or of Claude's voice now, for the card's
 * bars. Null on the app's pipeline, which exposes none.
 */
export function voiceReadFrequencyData(side: VoiceAudioSide): Uint8Array | null {
  return activeAgentsCall?.readFrequencyData(side) ?? null
}

/**
 * Phase 8: read the current turn-boundary timestamps from the active
 * VAD controller. Returns `null` when no session is active. Prompt
 * B2 calls this from the voiceSessionController integration to
 * stamp voice_utterances rows. See TurnTimestamps in vadController.ts
 * for the read contract.
 */
export function voiceGetTurnTimestamps(): TurnTimestamps | null {
  return activeController?.getTurnTimestamps() ?? null
}
