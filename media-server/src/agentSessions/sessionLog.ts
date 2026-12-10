import { memoize } from '../customLlm/deps.js'
import { SESSION_TOKEN_TTL_SECONDS } from '../customLlm/sessionToken.js'
import { isConversationId } from './transcript.js'

// What the custom-LLM endpoint leaves on the session row while a call runs:
// its per-turn timings and errors in voice_sessions.processing_log, and the
// call's ElevenLabs conversation id. Nothing here is awaited by a turn and
// nothing here throws into one.

/** A processing_log entry, in the shape the app's own entries have (voiceSessionController.ts). */
export interface SessionLogEntry {
  ts: string
  phase: string
  outcome: 'success' | 'failed' | 'degraded' | 'skipped'
  detail: Record<string, unknown>
  correlationId?: string
  parentCorrelationId?: string
}

/** Append through append_voice_session_processing_log (047). Resolves to the number of entries appended. */
export type AppendSessionLog = (sessionId: string, entries: SessionLogEntry[], unlessPhase?: string) => Promise<number>

export type ConversationBinding = { result: 'unchanged' | 'skipped' } | { result: 'bound' | 'rebound'; previous: string | null }

export interface SessionRecorder {
  /** Append one entry to the session's processing_log. Returns at once. */
  log(sessionId: string, entry: Omit<SessionLogEntry, 'ts'>): void
  /** The X-EL-Conversation header of a request that carried a valid session token. Returns at once. */
  seeConversation(sessionId: string, headerValue: string | string[] | undefined): void
}

export interface SessionRecorderDeps {
  appendLog: AppendSessionLog
  /** Put the conversation id on the session row when the row has none, or another. */
  bindConversation: (sessionId: string, conversationId: string) => Promise<ConversationBinding>
  log: { error: (obj: Record<string, unknown>, msg: string) => void }
  /** Which machine wrote the entry (FLY_MACHINE_ID): a call's requests land on both. */
  machine?: string
}

export const CONVERSATION_BOUND_PHASE = 'voice.agents.conversation_bound'
export const CONVERSATION_REBOUND_PHASE = 'voice.agents.conversation_rebound'

export function createSessionRecorder(deps: SessionRecorderDeps): SessionRecorder {
  const failed = (phase: string, sessionId: string) => (err: unknown) =>
    deps.log.error({ event: 'custom_llm.error', phase, sessionId, err: String(err) }, 'custom_llm.error')

  const append = (sessionId: string, entry: Omit<SessionLogEntry, 'ts'>, unlessPhase?: string): Promise<unknown> =>
    Promise.resolve()
      .then(() =>
        deps.appendLog(
          sessionId,
          [{ ts: new Date().toISOString(), ...entry, detail: deps.machine ? { ...entry.detail, machine: deps.machine } : entry.detail }],
          unlessPhase,
        ),
      )
      .catch(failed('session_log', sessionId))

  // Once per session and value in this process; a failed attempt is forgotten, so the next request tries again.
  const seen = memoize<void>(SESSION_TOKEN_TTL_SECONDS * 1000, 500)

  return {
    log(sessionId, entry) {
      void append(sessionId, entry)
    },

    seeConversation(sessionId, headerValue) {
      const value = Array.isArray(headerValue) ? headerValue[0] : headerValue
      // What the log may show of a value that is not an id: it is short, and it is not a secret.
      const shown = value === undefined ? 'absent' : value.slice(0, 60)
      void seen(`${sessionId}:${value ?? ''}`, async () => {
        if (!isConversationId(value)) {
          // An unresolved variable, or the header is not set on the agent. The session keeps whatever id the mint gave it.
          deps.log.error({ event: 'custom_llm.error', phase: 'conversation_header', sessionId, header: shown }, 'custom_llm.error')
          return
        }
        const binding = await deps.bindConversation(sessionId, value)
        if (binding.result === 'bound') {
          await append(
            sessionId,
            { phase: CONVERSATION_BOUND_PHASE, outcome: 'success', detail: { conversationId: value, source: 'x-el-conversation' }, correlationId: value },
            CONVERSATION_BOUND_PHASE,
          )
        } else if (binding.result === 'rebound') {
          // The row named another conversation (an earlier mint). The one that is talking wins; the other is kept here.
          await append(
            sessionId,
            {
              phase: CONVERSATION_REBOUND_PHASE,
              outcome: 'degraded',
              detail: { conversationId: value, previous: binding.previous, source: 'x-el-conversation' },
              correlationId: value,
            },
            CONVERSATION_REBOUND_PHASE,
          )
        }
      }).catch(failed('conversation_bind', sessionId))
    },
  }
}
