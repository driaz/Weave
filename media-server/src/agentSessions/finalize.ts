import { SESSION_TOKEN_TTL_SECONDS } from '../customLlm/sessionToken.js'
import type { SessionLogEntry } from './sessionLog.js'
import { AGENTS_PIPELINE, type AgentSession, type AgentSessionStore, type ConversationRead } from './store.js'
import {
  SENTINEL_TEXT,
  conversationIsFinal,
  conversationStartMs,
  mapEndReason,
  utterancesFromTranscript,
  type ElevenLabsConversation,
} from './transcript.js'

// Ending an Agents session: what the app's own pipeline does in the browser
// (utterances as they are spoken, end_voice_session at close, the deposits
// fire) done here, after the call, from ElevenLabs' record of it. Two callers:
// the route the client hits at hang-up, and the sweep for sessions the client
// never closed. Both may run for the same session, on either machine, more
// than once; every step is written so that a second run writes nothing twice:
//
//   1. utterances   — one insert, only when the session has none.
//   2. log entries  — appended unless the log already holds ENDED_PHASE.
//   3. ended_at     — set only where it is null. The run that sets it is
//                     the one that goes on to 5 and 6.
//   4. working memory — deleted (046's rows have no use after the call).
//   5. deposits     — the head start the app's session-end fire gives.
//   6. embeddings   — filled for the rows that have none, as the app does
//                     in the background; a failure is logged, never retried.
//
// Utterances are written before ended_at so that the deposits sweep (045),
// which keys on ended_at, can never read a partial transcript.

export const ENDED_PHASE = 'voice.agents.session_ended'
export const EMBEDDED_PHASE = 'voice.agents.utterances_embedded'
/**
 * How long a session may go without a usable conversation before it is ended
 * as an error. The session token is refused after this long, so no request
 * of a call can still arrive.
 */
export const NO_CONVERSATION_GRACE_MS = SESSION_TOKEN_TTL_SECONDS * 1000
/** A conversation that began this long before its session row is not that session's. */
export const START_SKEW_MS = 60_000

export type EndedBy = 'client' | 'sweep'

export type FinalizeOutcome =
  /** This run set ended_at. */
  | 'ended'
  | 'already_ended'
  /** The call is still running, ElevenLabs is still processing it, or there is no conversation yet. */
  | 'not_ready'
  /** ElevenLabs or Supabase could not be read; nothing was decided. */
  | 'unavailable'
  | 'not_agents'
  | 'not_found'

export interface FinalizeResult {
  outcome: FinalizeOutcome
  detail?: string
  endReason?: string
  utterancesWritten?: number
}

export interface FinalizeLog {
  info: (obj: Record<string, unknown>, msg: string) => void
  error: (obj: Record<string, unknown>, msg: string) => void
}

export type FinalizeDeps = Pick<
  AgentSessionStore,
  'getSession' | 'appendLog' | 'countUtterances' | 'insertUtterances' | 'endSession' | 'deleteWorkingMemory' | 'listUnembedded' | 'setEmbedding'
> & {
  fetchConversation: (conversationId: string) => Promise<ConversationRead>
  /** The agent the server mints for; a conversation of another agent is refused. */
  getAgentId: () => string | undefined
  embed: (text: string) => Promise<number[]>
  /** Start deposit generation for a session that has just ended. Not awaited; must not throw. */
  fireDeposits: (sessionId: string) => void
  log: FinalizeLog
  /** Test seam; defaults to Date.now. */
  now?: () => number
}

export interface SessionFinalizer {
  /** Never rejects. */
  run(sessionId: string, endedBy: EndedBy): Promise<FinalizeResult>
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Why a conversation ElevenLabs returned is not this session's, or null when it is. */
function refusal(conversation: ElevenLabsConversation, session: AgentSession, agentId: string | undefined): string | null {
  if (conversation.conversation_id !== session.conversationId) return 'another conversation was returned'
  if (agentId && conversation.agent_id !== agentId) return 'the conversation belongs to another agent'
  const startMs = conversationStartMs(conversation)
  if (startMs !== null && startMs < Date.parse(session.startedAt) - START_SKEW_MS) return 'the conversation began before the session'
  return null
}

export function createSessionFinalizer(deps: FinalizeDeps): SessionFinalizer {
  const now = deps.now ?? Date.now

  async function fillEmbeddings(session: AgentSession): Promise<void> {
    const rows = await deps.listUnembedded(session.id)
    if (rows.length === 0) return
    let embedded = 0
    const errors: string[] = []
    for (const row of rows) {
      try {
        await deps.setEmbedding(row.id, await deps.embed(row.text))
        embedded++
      } catch (err) {
        errors.push(message(err))
      }
    }
    const entry: SessionLogEntry = {
      ts: new Date(now()).toISOString(),
      phase: EMBEDDED_PHASE,
      outcome: errors.length === 0 ? 'success' : embedded === 0 ? 'failed' : 'degraded',
      detail: { embedded, failed: errors.length, ...(errors[0] ? { firstError: errors[0].slice(0, 300) } : {}) },
      ...(session.conversationId ? { correlationId: session.conversationId } : {}),
    }
    await deps.appendLog(session.id, [entry], EMBEDDED_PHASE)
  }

  async function finalize(sessionId: string, endedBy: EndedBy): Promise<FinalizeResult> {
    const session = await deps.getSession(sessionId)
    if (!session) return { outcome: 'not_found' }
    // The app's pipeline ends its own sessions (end_voice_session); this never touches them.
    if (session.pipeline !== AGENTS_PIPELINE) return { outcome: 'not_agents' }
    if (session.endedAt) return { outcome: 'already_ended' }

    // Find the call's record, or the reason there is none to use.
    let conversation: ElevenLabsConversation | null = null
    let missing = 'no_conversation_id'
    if (session.conversationId) {
      const read = await deps.fetchConversation(session.conversationId)
      if (read.kind === 'unavailable') return { outcome: 'unavailable', detail: read.detail }
      if (read.kind === 'not_found') missing = 'conversation_not_found'
      else {
        const why = refusal(read.conversation, session, deps.getAgentId())
        if (why) missing = `conversation_refused: ${why}`
        else if (!conversationIsFinal(read.conversation)) return { outcome: 'not_ready', detail: `conversation ${String(read.conversation.status)}` }
        else conversation = read.conversation
      }
    }
    const transcript = conversation && utterancesFromTranscript(conversation, session)
    if (conversation && !transcript) missing = 'conversation_has_no_start_time'

    const entry = (phase: string, outcome: SessionLogEntry['outcome'], detail: Record<string, unknown>): SessionLogEntry => ({
      ts: new Date(now()).toISOString(),
      phase,
      outcome,
      detail,
      ...(session.conversationId ? { correlationId: session.conversationId } : {}),
    })

    if (!conversation || !transcript) {
      // No call to record. Wait out the window in which one could still start or be going on.
      if (now() - Date.parse(session.startedAt) <= NO_CONVERSATION_GRACE_MS) return { outcome: 'not_ready', detail: missing }
      await deps.appendLog(
        sessionId,
        [entry(ENDED_PHASE, 'failed', { endedBy, endReason: 'error', reason: missing, conversationId: session.conversationId })],
        ENDED_PHASE,
      )
      const ended = await deps.endSession(sessionId, new Date(now()).toISOString(), 'error')
      await deps.deleteWorkingMemory(sessionId)
      return { outcome: ended ? 'ended' : 'already_ended', detail: missing, endReason: 'error', utterancesWritten: 0 }
    }

    const existing = await deps.countUtterances(sessionId)
    const written = existing === 0 ? transcript.rows.length : 0
    if (written > 0) await deps.insertUtterances(transcript.rows)

    const end = mapEndReason(conversation)
    const entries: SessionLogEntry[] = []
    // As the app logs it when its own opener is stripped (voiceUtterances.ts).
    if (transcript.counts.sentinelStripped > 0) entries.push(entry('voice.sentinel.stripped', 'success', { text: SENTINEL_TEXT }))
    entries.push(
      entry(ENDED_PHASE, end.endReason === 'error' ? 'failed' : 'success', {
        endedBy,
        endReason: end.endReason,
        // ElevenLabs' own words: end_reason only has three values.
        terminationReason: end.terminationReason,
        terminationRecognised: end.recognised,
        conversationId: session.conversationId,
        conversationStatus: conversation.status ?? null,
        conversationError: conversation.metadata?.error ?? null,
        callDurationSecs: conversation.metadata?.call_duration_secs ?? null,
        utterances: { written, alreadyPresent: existing, ...transcript.counts, interruptedIndexes: transcript.interruptedIndexes },
      }),
    )
    await deps.appendLog(sessionId, entries, ENDED_PHASE)

    const ended = await deps.endSession(sessionId, transcript.endedAt, end.endReason)
    await deps.deleteWorkingMemory(sessionId)
    if (!ended) return { outcome: 'already_ended' }

    // Nothing said, nothing to summarise.
    if (existing + written > 0) deps.fireDeposits(sessionId)
    // The session is ended whatever happens to the embeddings; the app does not retry them either.
    await fillEmbeddings(session).catch((err: unknown) =>
      deps.log.error({ event: 'voice.agents.embedding_failed', sessionId, error: message(err) }, 'agents session: embedding fill failed'),
    )
    return { outcome: 'ended', endReason: end.endReason, utterancesWritten: written }
  }

  return {
    async run(sessionId, endedBy) {
      try {
        const result = await finalize(sessionId, endedBy)
        const line = { event: 'voice.agents.session_end', sessionId, endedBy, ...result }
        if (result.outcome === 'ended') deps.log.info(line, 'agents session ended')
        else if (result.outcome === 'unavailable') deps.log.error(line, 'agents session end: could not read')
        return result
      } catch (err) {
        const detail = message(err)
        deps.log.error({ event: 'voice.agents.session_end', sessionId, endedBy, outcome: 'unavailable', detail }, 'agents session end failed')
        return { outcome: 'unavailable', detail }
      }
    },
  }
}
