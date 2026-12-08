import type { SupabaseClient } from '@supabase/supabase-js'
import type { VoiceAgentTokenDeps } from './voiceAgentToken.js'

/**
 * The three ownership reads behind /api/voice-agent-token. Kept apart from
 * the route so its tests run against fakes. Each throws on a read error,
 * which the route answers with the app's pipeline.
 */
export function supabaseOwnershipReads(client: SupabaseClient): Pick<VoiceAgentTokenDeps, 'getSession' | 'getBoard' | 'getEdge'> {
  async function one<T>(table: string, columns: string, id: string): Promise<T | null> {
    const { data, error } = await client.from(table).select(columns).eq('id', id).maybeSingle()
    if (error) throw new Error(`${table} read: ${error.message}`)
    return data as T | null
  }
  return {
    async getSession(id) {
      const row = await one<{ user_id: string; anchor_edge_id: string | null; ended_at: string | null }>(
        'voice_sessions',
        'user_id, anchor_edge_id, ended_at',
        id,
      )
      return row && { userId: row.user_id, anchorEdgeId: row.anchor_edge_id, endedAt: row.ended_at }
    },
    async getBoard(id) {
      const row = await one<{ user_id: string }>('boards', 'user_id', id)
      return row && { userId: row.user_id }
    },
    async getEdge(id) {
      const row = await one<{ user_id: string; board_id: string }>('edges', 'user_id, board_id', id)
      return row && { userId: row.user_id, boardId: row.board_id }
    },
  }
}
