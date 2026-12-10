import type { SupabaseClient } from '@supabase/supabase-js'
import { WORKING_MEMORY_TABLE } from '../customLlm/deps.js'
import type { AppendSessionLog, ConversationBinding } from './sessionLog.js'
import { CONVERSATIONS_URL, type ElevenLabsConversation, type EndReason, type UtteranceRow } from './transcript.js'

// The Supabase and ElevenLabs halves of an Agents session's records
// (service-role client; RLS is bypassed, so callers check ownership). Kept
// apart from the orchestration so each call can be tested against a fake.
// Every method throws on an error unless it says otherwise.

export const AGENTS_PIPELINE = 'agents'
/** Per ElevenLabs read. */
export const CONVERSATION_FETCH_TIMEOUT_MS = 10_000

export interface AgentSession {
  id: string
  userId: string
  pipeline: string | null
  conversationId: string | null
  startedAt: string
  endedAt: string | null
}

export type ConversationRead =
  | { kind: 'ok'; conversation: ElevenLabsConversation }
  /** ElevenLabs has no conversation by that id (404). */
  | { kind: 'not_found' }
  /** No answer worth acting on: no key, a timeout, any other status. Try again later. */
  | { kind: 'unavailable'; detail: string }

/** GET /v1/convai/conversations/{id} with the server's key (needs Agents read). Never throws. */
export async function fetchConversation(
  conversationId: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = CONVERSATION_FETCH_TIMEOUT_MS,
): Promise<ConversationRead> {
  if (!apiKey) return { kind: 'unavailable', detail: 'ELEVENLABS_API_KEY not configured' }
  try {
    const res = await fetchImpl(`${CONVERSATIONS_URL}/${encodeURIComponent(conversationId)}`, {
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status === 404) return { kind: 'not_found' }
    if (!res.ok) return { kind: 'unavailable', detail: `${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}` }
    const json = (await res.json().catch(() => null)) as ElevenLabsConversation | null
    return json && typeof json === 'object' ? { kind: 'ok', conversation: json } : { kind: 'unavailable', detail: 'response was not JSON' }
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') return { kind: 'unavailable', detail: `timed out after ${timeoutMs} ms` }
    return { kind: 'unavailable', detail: err instanceof Error ? err.message : String(err) }
  }
}

export interface AgentSessionStore {
  getSession(sessionId: string): Promise<AgentSession | null>
  /** Label the session as an Agents one and record the conversation the mint named (null when it named none). */
  stampSession(sessionId: string, conversationId: string | null): Promise<void>
  bindConversation(sessionId: string, conversationId: string): Promise<ConversationBinding>
  appendLog: AppendSessionLog
  countUtterances(sessionId: string): Promise<number>
  /** One statement, so the rows appear together or not at all; a row already there is left alone. */
  insertUtterances(rows: UtteranceRow[]): Promise<void>
  /** Set ended_at and end_reason on a session that has neither. True when this call ended it. */
  endSession(sessionId: string, endedAt: string, endReason: EndReason): Promise<boolean>
  deleteWorkingMemory(sessionId: string): Promise<void>
  listUnembedded(sessionId: string): Promise<{ id: string; text: string }[]>
  setEmbedding(utteranceId: string, embedding: number[]): Promise<void>
  /** Agents sessions with no ended_at that started before `startedBefore`, oldest first. */
  listOpenSessions(startedBefore: string, limit: number): Promise<string[]>
}

export function supabaseAgentSessionStore(client: SupabaseClient): AgentSessionStore {
  const sessions = () => client.from('voice_sessions')
  const fail = (what: string, error: { message: string } | null) => {
    if (error) throw new Error(`${what}: ${error.message}`)
  }

  async function getSession(sessionId: string): Promise<AgentSession | null> {
    const { data, error } = await sessions()
      .select('id, user_id, pipeline, elevenlabs_conversation_id, started_at, ended_at')
      .eq('id', sessionId)
      .maybeSingle()
    fail('voice_sessions read', error)
    if (!data) return null
    const row = data as {
      id: string
      user_id: string
      pipeline: string | null
      elevenlabs_conversation_id: string | null
      started_at: string
      ended_at: string | null
    }
    return {
      id: row.id,
      userId: row.user_id,
      pipeline: row.pipeline,
      conversationId: row.elevenlabs_conversation_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
    }
  }

  return {
    getSession,

    async stampSession(sessionId, conversationId) {
      const { data, error } = await sessions()
        .update({ pipeline: AGENTS_PIPELINE, elevenlabs_conversation_id: conversationId })
        .eq('id', sessionId)
        .is('ended_at', null)
        .select('id')
      fail('voice_sessions stamp', error)
      if ((data ?? []).length !== 1) throw new Error('voice_sessions stamp: no open session to label')
    },

    async bindConversation(sessionId, conversationId) {
      const session = await getSession(sessionId)
      // Only a session the token route labelled, and only while it is open.
      if (!session || session.pipeline !== AGENTS_PIPELINE || session.endedAt) return { result: 'skipped' }
      if (session.conversationId === conversationId) return { result: 'unchanged' }
      const { data, error } = await sessions()
        .update({ elevenlabs_conversation_id: conversationId })
        .eq('id', sessionId)
        .eq('pipeline', AGENTS_PIPELINE)
        .is('ended_at', null)
        .select('id')
      fail('voice_sessions bind', error)
      if ((data ?? []).length !== 1) return { result: 'skipped' }
      return { result: session.conversationId ? 'rebound' : 'bound', previous: session.conversationId }
    },

    async appendLog(sessionId, entries, unlessPhase) {
      const { data, error } = await client.rpc('append_voice_session_processing_log', {
        p_session_id: sessionId,
        p_entries: entries,
        p_unless_phase: unlessPhase ?? null,
      })
      fail('append_voice_session_processing_log', error)
      return typeof data === 'number' ? data : 0
    },

    async countUtterances(sessionId) {
      const { count, error } = await client.from('voice_utterances').select('id', { count: 'exact', head: true }).eq('session_id', sessionId)
      fail('voice_utterances count', error)
      return count ?? 0
    },

    async insertUtterances(rows) {
      if (rows.length === 0) return
      const { error } = await client.from('voice_utterances').upsert(rows, { onConflict: 'session_id,utterance_index', ignoreDuplicates: true })
      fail('voice_utterances insert', error)
    },

    async endSession(sessionId, endedAt, endReason) {
      const { data, error } = await sessions()
        .update({ ended_at: endedAt, end_reason: endReason })
        .eq('id', sessionId)
        .is('ended_at', null)
        .select('id')
      fail('voice_sessions end', error)
      return (data ?? []).length === 1
    },

    async deleteWorkingMemory(sessionId) {
      const { error } = await client.from(WORKING_MEMORY_TABLE).delete().eq('session_id', sessionId)
      fail(WORKING_MEMORY_TABLE, error)
    },

    async listUnembedded(sessionId) {
      const { data, error } = await client
        .from('voice_utterances')
        .select('id, text')
        .eq('session_id', sessionId)
        .is('embedding', null)
        .order('utterance_index', { ascending: true })
      fail('voice_utterances read', error)
      return (data ?? []) as { id: string; text: string }[]
    },

    async setEmbedding(utteranceId, embedding) {
      // pgvector takes a JSON array literal, as the app's updateUtteranceEmbedding sends it.
      const { error } = await client.from('voice_utterances').update({ embedding: JSON.stringify(embedding) }).eq('id', utteranceId)
      fail('voice_utterances embedding', error)
    },

    async listOpenSessions(startedBefore, limit) {
      const { data, error } = await sessions()
        .select('id')
        .eq('pipeline', AGENTS_PIPELINE)
        .is('ended_at', null)
        .lt('started_at', startedBefore)
        .order('started_at', { ascending: true })
        .limit(limit)
      fail('voice_sessions open agents sessions', error)
      return ((data ?? []) as { id: unknown }[]).map((row) => row.id).filter((id): id is string => typeof id === 'string')
    },
  }
}
