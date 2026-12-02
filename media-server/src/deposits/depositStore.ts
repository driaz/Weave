import type { SupabaseClient } from '@supabase/supabase-js'
import type { UtteranceRow } from './core.mjs'
import type { DepositDeps, DepositRun, DepositSession } from './generateDeposits.js'

/**
 * The Supabase half of the deposits pipeline (service-role client). Kept
 * apart from the orchestration so each call can be tested against a
 * recording fake client.
 */

/** PostgREST caps a response at 1000 rows; a transcript must never be silently cut. */
const UTTERANCE_PAGE = 1000

// Sweep selection (voice_sessions_needing_deposits, migration 045).
/**
 * How long after ended_at a session becomes a sweep candidate. Long enough
 * for a last utterance to land and for a session-end fire (20 s settle, then
 * ~45 s of work) to finish first, so the two rarely pay for the same draw;
 * short, because the sweep is the path that has to work.
 */
export const SWEEP_ENDED_BEFORE = '2 minutes'
/** Never-ended sessions qualify only once long silent — there is no client idle timeout. */
export const SWEEP_STALE_AFTER = '6 hours'
/** Failed attempts per session before the sweep stops trying (the script still can). */
export const SWEEP_MAX_FAILURES = 3

export type DepositStore = Pick<
  DepositDeps,
  'getSession' | 'fetchUtterances' | 'hasActiveGeneration' | 'isPromptRegistered' | 'insertGeneration' | 'recordRun'
> & {
  /** Session ids the sweep should attempt, oldest first. */
  listCandidates(limit: number): Promise<string[]>
}

export function supabaseDepositStore(client: SupabaseClient): DepositStore {
  return {
    async getSession(sessionId) {
      const { data, error } = await client
        .from('voice_sessions')
        .select('id, user_id, session_kind, ended_at')
        .eq('id', sessionId)
        .maybeSingle()
      if (error) throw new Error(`voice_sessions read: ${error.message}`)
      if (!data) return null
      const row = data as { id: string; user_id: string; session_kind: string; ended_at: string | null }
      const session: DepositSession = {
        id: row.id,
        userId: row.user_id,
        sessionKind: row.session_kind,
        endedAt: row.ended_at,
      }
      return session
    },

    async fetchUtterances(sessionId) {
      const rows: UtteranceRow[] = []
      for (let from = 0; ; from += UTTERANCE_PAGE) {
        const { data, error } = await client
          .from('voice_utterances')
          .select('speaker, text, utterance_index')
          .eq('session_id', sessionId)
          .order('utterance_index', { ascending: true })
          .range(from, from + UTTERANCE_PAGE - 1)
        if (error) throw new Error(`voice_utterances read: ${error.message}`)
        const page = (data ?? []) as UtteranceRow[]
        rows.push(...page)
        if (page.length < UTTERANCE_PAGE) return rows
      }
    },

    async hasActiveGeneration(sessionId) {
      const { count, error } = await client
        .from('active_voice_session_deposits')
        .select('id', { count: 'exact', head: true })
        .eq('session_id', sessionId)
      if (error) throw new Error(`active_voice_session_deposits read: ${error.message}`)
      return (count ?? 0) > 0
    },

    async isPromptRegistered(version) {
      const { count, error } = await client
        .from('summarization_prompts')
        .select('version', { count: 'exact', head: true })
        .eq('version', version)
      if (error) throw new Error(`summarization_prompts read: ${error.message}`)
      return (count ?? 0) > 0
    },

    async insertGeneration({ sessionId, rows, model, promptVersion }) {
      const { data, error } = await client.rpc('insert_voice_session_deposits', {
        p_session_id: sessionId,
        p_rows: rows,
        p_model: model,
        p_prompt_version: promptVersion,
      })
      if (error) throw new Error(`insert_voice_session_deposits: ${error.message}`)
      return typeof data === 'number' ? data : null
    },

    async recordRun(run: DepositRun) {
      const { error } = await client.from('voice_session_deposit_runs').insert({
        session_id: run.sessionId,
        fired_by: run.firedBy,
        outcome: run.outcome,
        generation: run.generation,
        row_count: run.rowCount,
        model: run.model,
        prompt_version: run.promptVersion,
        detail: run.detail,
      })
      if (error) throw new Error(`voice_session_deposit_runs insert: ${error.message}`)
    },

    async listCandidates(limit) {
      const { data, error } = await client.rpc('voice_sessions_needing_deposits', {
        p_ended_before: SWEEP_ENDED_BEFORE,
        p_stale_after: SWEEP_STALE_AFTER,
        p_max_failures: SWEEP_MAX_FAILURES,
        p_limit: limit,
      })
      if (error) throw new Error(`voice_sessions_needing_deposits: ${error.message}`)
      return ((data ?? []) as unknown[]).filter((id): id is string => typeof id === 'string')
    },
  }
}
