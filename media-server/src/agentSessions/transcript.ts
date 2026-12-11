// What ElevenLabs recorded for a call, read into Weave's shapes. Pure: no
// I/O. The endpoint sees the text it generated, not what was heard (an
// interrupted reply reaches it whole, and cancelled speculative requests look
// like turns), so the record of what was spoken is ElevenLabs' transcript,
// where an interrupted reply's `message` is cut at the point it was stopped:
// GET /v1/convai/conversations/{id}.

export const CONVERSATIONS_URL = 'https://api.elevenlabs.io/v1/convai/conversations'

/** What the app's opener sends in place of a first user turn (role.txt, voiceUtterances.ts). */
export const SENTINEL_TEXT = 'Begin.'

/** The fields this module reads. Everything is `unknown` until checked: it is another service's record. */
export interface ElevenLabsConversation {
  conversation_id?: unknown
  agent_id?: unknown
  status?: unknown
  metadata?: {
    start_time_unix_secs?: unknown
    call_duration_secs?: unknown
    termination_reason?: unknown
    error?: unknown
  } | null
  transcript?: unknown
}

const CONVERSATION_ID_RE = /^conv_[a-z0-9]{8,64}$/i

/**
 * A resolved `system__conversation_id`. The X-EL-Conversation header is bound
 * to that variable on the agent; an unresolved binding would arrive as the
 * literal `{{system__conversation_id}}` or empty.
 */
export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value)
}

/** ElevenLabs has finished with the call: the transcript and the end reason will not change. */
export function conversationIsFinal(conversation: ElevenLabsConversation): boolean {
  return conversation.status === 'done' || conversation.status === 'failed'
}

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** When the call started, in ms since the epoch; null when the record does not say. */
export function conversationStartMs(conversation: ElevenLabsConversation): number | null {
  const start = num(conversation.metadata?.start_time_unix_secs)
  return start === null ? null : start * 1000
}

export type EndReason = 'user_closed' | 'idle_timeout' | 'error'

export interface MappedEnd {
  endReason: EndReason
  /** ElevenLabs' own words, kept verbatim for the processing_log entry. */
  terminationReason: string | null
  /** False when the reason is one this mapping has not seen: it then falls to user_closed. */
  recognised: boolean
}

/**
 * ElevenLabs' termination reason onto the three values voice_sessions allows
 * (022; the constraint is not widened). Seen on this agent by 2026-12-10:
 * "Client disconnected: 1000" / "1001", "end_call tool was called.",
 * "Conversation has exceeded maximum duration".
 *
 *   error        — ElevenLabs marks the call failed or records an error.
 *   idle_timeout — a timer ended it: the duration cap or a silence timeout.
 *   user_closed  — the client hung up, or the agent ended the call at the
 *                  user's cue (end_call); also anything not recognised.
 */
export function mapEndReason(conversation: ElevenLabsConversation): MappedEnd {
  const raw = conversation.metadata?.termination_reason
  const terminationReason = typeof raw === 'string' && raw ? raw : null
  const reason = terminationReason ?? ''
  const error = conversation.metadata?.error
  if (conversation.status === 'failed' || (error !== null && error !== undefined) || /\b(error|fail(ed|ure)?)\b/i.test(reason)) {
    return { endReason: 'error', terminationReason, recognised: true }
  }
  if (/maximum duration|time(d)? ?out|inactiv|silence/i.test(reason)) {
    return { endReason: 'idle_timeout', terminationReason, recognised: true }
  }
  return { endReason: 'user_closed', terminationReason, recognised: /^client disconnected|end_call tool/i.test(reason) }
}

export interface UtteranceRow {
  session_id: string
  user_id: string
  speaker: 'user' | 'assistant'
  text: string
  utterance_index: number
  started_at: string
  ended_at: string
  embedding: null
}

export interface TranscriptRead {
  rows: UtteranceRow[]
  /** When the call ended, ISO: the session's ended_at. */
  endedAt: string
  counts: { user: number; assistant: number; sentinelStripped: number; interrupted: number; emptySkipped: number }
  /** utterance_index of each assistant row the user cut short. The table has no column for it. */
  interruptedIndexes: number[]
}

/**
 * The transcript as voice_utterances rows, by the app's rules:
 *
 *   - the opening "Begin." is not an utterance (detectSentinel in
 *     src/persistence/voiceUtterances.ts: user, first slot, exact text) and
 *     does not take an index;
 *   - utterance_index counts the rows that are kept, from 0, in order.
 *
 * One rule is not the app's. An assistant turn the user interrupted is
 * recorded, with the part that was spoken: ElevenLabs cuts `message` where
 * the reply was stopped (the whole reply is in `original_message`, which is
 * not used). The app drops such a turn because it cannot tell how much was
 * heard (vadController.ts, the userClickedStop branch); here that is known,
 * and leaving it out put two user turns back to back (first prod call,
 * 2026-12-10). Which rows were cut is returned in `interruptedIndexes`.
 *
 * ElevenLabs gives each turn the second of the call it began at and no end,
 * so a turn ends where the next entry begins and the last one at the end of
 * the call. Timestamps are therefore whole seconds. Null when the record has
 * no start time: without it no row could be dated.
 */
export function utterancesFromTranscript(
  conversation: ElevenLabsConversation,
  session: { id: string; userId: string },
): TranscriptRead | null {
  const startMs = conversationStartMs(conversation)
  if (startMs === null) return null
  const turns = (Array.isArray(conversation.transcript) ? conversation.transcript : []) as Record<string, unknown>[]

  // Each entry's start, never earlier than the one before it.
  const at: number[] = []
  for (const turn of turns) {
    const previous = at[at.length - 1] ?? startMs
    const offset = num(turn?.time_in_call_secs)
    at.push(Math.max(previous, offset === null ? previous : startMs + offset * 1000))
  }
  const duration = num(conversation.metadata?.call_duration_secs)
  const callEndMs = Math.max(at[at.length - 1] ?? startMs, duration === null ? startMs : startMs + duration * 1000)

  const rows: UtteranceRow[] = []
  const counts = { user: 0, assistant: 0, sentinelStripped: 0, interrupted: 0, emptySkipped: 0 }
  const interruptedIndexes: number[] = []
  turns.forEach((turn, i) => {
    const speaker = turn?.role === 'user' ? 'user' : turn?.role === 'agent' ? 'assistant' : null
    if (!speaker) return
    const text = typeof turn.message === 'string' ? turn.message.trim() : ''
    if (!text) return void counts.emptySkipped++
    if (speaker === 'user' && rows.length === 0 && counts.sentinelStripped === 0 && text === SENTINEL_TEXT) {
      return void counts.sentinelStripped++
    }
    if (speaker === 'assistant' && turn.interrupted === true) {
      counts.interrupted++
      interruptedIndexes.push(rows.length)
    }
    counts[speaker]++
    rows.push({
      session_id: session.id,
      user_id: session.userId,
      speaker,
      text,
      utterance_index: rows.length,
      started_at: new Date(at[i]!).toISOString(),
      ended_at: new Date(at[i + 1] ?? callEndMs).toISOString(),
      embedding: null,
    })
  })
  return { rows, endedAt: new Date(callEndMs).toISOString(), counts, interruptedIndexes }
}
