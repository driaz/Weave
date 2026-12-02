import { readFileSync } from 'node:fs'
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseStoredEmbedding, type DepositRow, type TurnMemory } from './retrieval.js'
import type { MemoryStore, VoicePrompts } from './route.js'

// Copies of the repo-root prompts/ files the client voice path imports; the
// image only ships media-server/prompts. customLlm.test.ts fails if a copy
// drifts from its original.
export const VOICE_PROMPTS_DIR = new URL('../../prompts/voice/', import.meta.url)

/** Null when a file cannot be read: the route answers 503 rather than the server failing to boot. */
export function loadVoicePrompts(dir: URL = VOICE_PROMPTS_DIR): VoicePrompts | null {
  try {
    const read = (name: string) => readFileSync(new URL(name, dir), 'utf8')
    return {
      role: read('role.txt'),
      cadenceOpening: read('cadence-opening.txt'),
      cadenceFollowup: read('cadence-followup.txt'),
    }
  } catch {
    return null
  }
}

/**
 * In-process working memory between turns of a call. Lost on a restart and
 * not shared between machines: a miss degrades to an empty memory.
 */
export function createMemoryStore(ttlMs = 30 * 60 * 1000, maxEntries = 500): MemoryStore {
  const entries = new Map<string, { memory: TurnMemory; expiresAt: number }>()
  return {
    get(key) {
      const hit = entries.get(key)
      if (!hit || hit.expiresAt < Date.now()) return undefined
      return hit.memory
    },
    set(key, memory) {
      entries.delete(key)
      entries.set(key, { memory, expiresAt: Date.now() + ttlMs })
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next()
        if (oldest.done) break
        entries.delete(oldest.value)
      }
    },
  }
}

/**
 * The deposit corpus for a board's owner. The client reads
 * real_voice_session_deposits under RLS and so sees one user's rows; the
 * service-role client sees everyone's, so the owner filter is applied here.
 * Cached per board (the rows carry 3072-dim embeddings; loading them per turn
 * would cost more than the turn). Past the TTL the cached rows keep being
 * served while one reload runs behind them, so no turn waits on a reload.
 */
export function supabaseDepositLoader(
  client: SupabaseClient,
  ttlMs = 10 * 60 * 1000,
): (boardId: string, signal: AbortSignal) => Promise<DepositRow[]> {
  let cache: { boardId: string; rows: Promise<DepositRow[]>; expiresAt: number } | null = null

  // Deliberately not tied to one request's abort signal: the load is shared
  // by every turn that arrives while it is in flight.
  async function load(boardId: string): Promise<DepositRow[]> {
    const board = await client.from('boards').select('user_id').eq('id', boardId).maybeSingle()
    if (board.error) throw new Error(`boards: ${board.error.message}`)
    const userId = (board.data as { user_id?: string } | null)?.user_id
    if (!userId) throw new Error('boards: board not found')

    const sessions = await client.from('voice_sessions').select('id').eq('user_id', userId)
    if (sessions.error) throw new Error(`voice_sessions: ${sessions.error.message}`)
    const sessionIds = ((sessions.data ?? []) as { id: string }[]).map((s) => s.id)
    if (sessionIds.length === 0) return []

    const deposits = await client
      .from('real_voice_session_deposits')
      .select('id, body, embedding')
      .in('session_id', sessionIds)
    if (deposits.error) throw new Error(`real_voice_session_deposits: ${deposits.error.message}`)

    const rows: DepositRow[] = []
    for (const raw of (deposits.data ?? []) as { id: unknown; body: unknown; embedding: unknown }[]) {
      const embedding = parseStoredEmbedding(raw.embedding)
      if (embedding && typeof raw.id === 'string' && typeof raw.body === 'string') {
        rows.push({ id: raw.id, body: raw.body, embedding })
      }
    }
    return rows
  }

  function start(boardId: string): Promise<DepositRow[]> {
    const rows = load(boardId)
    rows.then(
      () => {
        cache = { boardId, rows, expiresAt: Date.now() + ttlMs }
      },
      () => {}, // A failed load is not cached; what was there before stays.
    )
    return rows
  }
  let refreshing = false

  return (boardId) => {
    if (!cache || cache.boardId !== boardId) {
      cache = { boardId, rows: start(boardId), expiresAt: Date.now() + ttlMs }
      const entry = cache
      entry.rows.catch(() => {
        if (cache === entry) cache = null
      })
      return entry.rows
    }
    if (cache.expiresAt <= Date.now() && !refreshing) {
      refreshing = true
      start(boardId)
        .catch(() => {})
        .finally(() => {
          refreshing = false
        })
    }
    return cache.rows
  }
}
