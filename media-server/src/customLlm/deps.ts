import { readFileSync } from 'node:fs'
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseStoredEmbedding, parseTurnMemory, type DepositRow, type TurnMemory, type UserNodeRow } from './retrieval.js'
import type { CustomLlmDeps, MemoryStore, SharedMemoryStore, VoicePrompts } from './route.js'
import {
  assembleEdgeContext,
  clientNodeId,
  connectionFromEdge,
  connectionIdentity,
  type BoardNodeRow,
  type EdgeRow,
  type SessionContext,
} from './sessionContext.js'
import { SESSION_TOKEN_TTL_SECONDS, type SessionClaims } from './sessionToken.js'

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
 * not shared between machines, so it is the fallback behind
 * supabaseMemoryStore, not the record. A miss in both is an empty memory.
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

export const WORKING_MEMORY_TABLE = 'voice_working_memory'

/**
 * Working memory in Supabase (migration 046), so a call's turns find each
 * other on either Fly machine and across a restart. One row per
 * (session, memory key); the service-role client is the only reader and
 * writer. Every method throws on an error: the route falls back to the
 * in-process store.
 */
export function supabaseMemoryStore(client: SupabaseClient): SharedMemoryStore {
  return {
    async get(sessionId, key, signal) {
      const { data, error } = await client
        .from(WORKING_MEMORY_TABLE)
        .select('memory')
        .eq('session_id', sessionId)
        .eq('memory_key', key)
        .abortSignal(signal)
        .maybeSingle()
      if (error) throw new Error(`${WORKING_MEMORY_TABLE}: ${error.message}`)
      return parseTurnMemory((data as { memory?: unknown } | null)?.memory)
    },
    async put({ sessionId, key, userTurn, memory }) {
      const { error } = await client
        .from(WORKING_MEMORY_TABLE)
        .upsert(
          { session_id: sessionId, memory_key: key, user_turn: userTurn, memory, updated_at: new Date().toISOString() },
          { onConflict: 'session_id,memory_key' },
        )
      if (error) throw new Error(`${WORKING_MEMORY_TABLE}: ${error.message}`)
    },
    async prune(sessionId, beforeTurn) {
      const { error } = await client.from(WORKING_MEMORY_TABLE).delete().eq('session_id', sessionId).lt('user_turn', beforeTurn)
      if (error) throw new Error(`${WORKING_MEMORY_TABLE}: ${error.message}`)
    },
  }
}

/** One promise per key for `ttlMs`, oldest out past `maxEntries`. A rejected one is forgotten, so the next request retries. */
export function memoize<T>(ttlMs: number, maxEntries: number): (key: string, load: () => Promise<T>) => Promise<T> {
  const entries = new Map<string, { value: Promise<T>; expiresAt: number }>()
  return (key, load) => {
    const hit = entries.get(key)
    if (hit && hit.expiresAt > Date.now()) return hit.value
    const entry = { value: load(), expiresAt: Date.now() + ttlMs }
    entries.delete(key)
    entries.set(key, entry)
    entry.value.catch(() => {
      if (entries.get(key) === entry) entries.delete(key)
    })
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next()
      if (oldest.done) break
      entries.delete(oldest.value)
    }
    return entry.value
  }
}

/**
 * One user's deposit corpus. The client reads real_voice_session_deposits
 * under RLS and so sees its own rows; the service-role client sees
 * everyone's, so the user filter is applied here.
 */
export async function loadUserDeposits(client: SupabaseClient, userId: string): Promise<DepositRow[]> {
  const sessions = await client.from('voice_sessions').select('id').eq('user_id', userId)
  if (sessions.error) throw new Error(`voice_sessions: ${sessions.error.message}`)
  const sessionIds = ((sessions.data ?? []) as { id: string }[]).map((s) => s.id)
  if (sessionIds.length === 0) return []

  const deposits = await client.from('real_voice_session_deposits').select('id, body, embedding').in('session_id', sessionIds)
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

/** The thin-summary guard of match_retrieval_context: a shorter summary matches on vector and says nothing. */
export const NODE_SUMMARY_MIN_CHARS = 20

/**
 * One user's embedded cards on every board they still have, for the
 * cross-board band. The same eligibility as match_retrieval_context (not
 * archived, has an embedding, a summary worth reading), over all boards
 * instead of one. RLS is bypassed here, so both reads carry the user filter;
 * an embedding whose board is gone has no name to surface under and is left
 * unread.
 */
export async function loadUserNodes(client: SupabaseClient, userId: string): Promise<UserNodeRow[]> {
  const boards = await client.from('boards').select('id, name').eq('user_id', userId)
  if (boards.error) throw new Error(`boards: ${boards.error.message}`)
  // weave_embeddings.board_id is text holding the board's uuid, lowercase on both sides (migration 037).
  const boardsById = new Map<string, { id: string; name: string }>()
  for (const raw of (boards.data ?? []) as { id: unknown; name: unknown }[]) {
    if (typeof raw.id === 'string') boardsById.set(raw.id.toLowerCase(), { id: raw.id, name: typeof raw.name === 'string' ? raw.name : '' })
  }
  if (boardsById.size === 0) return []

  const embeddings = await client
    .from('weave_embeddings')
    .select('board_id, node_id, content_summary, embedding')
    .eq('user_id', userId)
    .is('archived_at', null)
    .not('embedding', 'is', null)
    .in('board_id', [...boardsById.keys()])
  if (embeddings.error) throw new Error(`weave_embeddings: ${embeddings.error.message}`)

  const rows: UserNodeRow[] = []
  for (const raw of (embeddings.data ?? []) as { board_id: unknown; node_id: unknown; content_summary: unknown; embedding: unknown }[]) {
    const board = typeof raw.board_id === 'string' ? boardsById.get(raw.board_id.toLowerCase()) : undefined
    const content = typeof raw.content_summary === 'string' ? raw.content_summary.trim() : ''
    const embedding = parseStoredEmbedding(raw.embedding)
    if (board && typeof raw.node_id === 'string' && content.length >= NODE_SUMMARY_MIN_CHARS && embedding) {
      rows.push({ boardId: board.id, nodeId: raw.node_id, boardName: board.name, content, embedding })
    }
  }
  return rows
}

const EDGE_COLUMNS = 'id, source_node_id, target_node_id, relationship_label, data'
const NODE_COLUMNS = 'id, card_type, link_type, url, title, description, text_content, data'

/**
 * The anchor edge's context, read with the service-role client. Every read is
 * filtered by the token's user as well as its board: RLS is bypassed here.
 * The edge and node reads throw; the edge embedding and the profile snapshot
 * are best-effort, as on the client (no opener retrieval, no RECENT THINKING).
 */
export async function loadSessionContext(client: SupabaseClient, claims: SessionClaims): Promise<SessionContext> {
  const onBoard = (table: string, columns: string) =>
    client.from(table).select(columns).eq('board_id', claims.boardId).eq('user_id', claims.userId)
  const [edges, nodeIds] = await Promise.all([onBoard('edges', EDGE_COLUMNS), onBoard('nodes', 'id, client_id:data->>_clientNodeId')])
  if (edges.error) throw new Error(`edges: ${edges.error.message}`)
  if (nodeIds.error) throw new Error(`nodes: ${nodeIds.error.message}`)
  const edgeRows = (edges.data ?? []) as unknown as EdgeRow[]
  const anchor = edgeRows.find((e) => e.id === claims.edgeId)
  if (!anchor) throw new Error('edges: anchor edge not found on this board')
  const clientIds = new Map(((nodeIds.data ?? []) as unknown as { id: string; client_id: string | null }[]).map((n) => [n.id, clientNodeId(n)]))
  const connection = connectionFromEdge(anchor, clientIds)

  const edgeVector = async (): Promise<number[] | null> => {
    if (!connection) return null
    const { mode, lo, hi } = connectionIdentity(connection)
    const { data, error } = await onBoard('weave_edge_embeddings', 'embedding').eq('mode', mode).eq('node_lo', lo).eq('node_hi', hi).maybeSingle()
    return error || !data ? null : parseStoredEmbedding((data as unknown as { embedding: unknown }).embedding)
  }
  const recentThinking = async (): Promise<string | null> => {
    const { data, error } = await client
      .from('weave_profile_snapshots')
      .select('narrative')
      .eq('user_id', claims.userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    const narrative = error ? '' : (data as { narrative?: unknown } | null)?.narrative
    return typeof narrative === 'string' && narrative.trim() ? narrative.trim() : null
  }
  const [endpoints, vector, narrative] = await Promise.all([
    onBoard('nodes', NODE_COLUMNS).in('id', [anchor.source_node_id, anchor.target_node_id]),
    edgeVector().catch(() => null),
    recentThinking().catch(() => null),
  ])
  if (endpoints.error) throw new Error(`nodes: ${endpoints.error.message}`)
  return {
    ...assembleEdgeContext(anchor, edgeRows, clientIds, (endpoints.data ?? []) as unknown as BoardNodeRow[]),
    recentThinking: narrative,
    edgeVector: vector,
  }
}

/**
 * The route's per-call reads, each loaded once per voice session and
 * shared by every request of the call (and by every request that arrives
 * while a load is in flight, so not tied to one request's abort signal).
 * Deposit and node rows carry 3072-dim embeddings, so few corpora are kept at once.
 */
export function supabaseSessionReads(
  client: SupabaseClient,
  ttlMs = SESSION_TOKEN_TTL_SECONDS * 1000,
): Required<Pick<CustomLlmDeps, 'loadContext' | 'loadDeposits' | 'loadNodes'>> {
  const contexts = memoize<SessionContext>(ttlMs, 100)
  const deposits = memoize<DepositRow[]>(ttlMs, 10)
  const nodes = memoize<UserNodeRow[]>(ttlMs, 10)
  return {
    loadContext: (claims) => contexts(claims.sessionId, () => loadSessionContext(client, claims)),
    loadDeposits: (claims) => deposits(claims.sessionId, () => loadUserDeposits(client, claims.userId)),
    loadNodes: (claims) => nodes(claims.sessionId, () => loadUserNodes(client, claims.userId)),
  }
}
