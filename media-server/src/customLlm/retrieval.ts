// Per-turn working memory for the ElevenLabs custom-LLM spike, server-side.
// A port of the pure parts of the client voice path
// (src/services/voice/retrievalContext.ts, depositRetrieval.ts,
// buildSystemPrompt.ts). Different package, same values and same rendered
// bytes: customLlm.test.ts compares each against the client original.

export const NODE_FLOOR = 0.5
export const NODE_K = 6
export const DEPOSIT_K = 6
export const BLEND_CURRENT = 0.65
export const BLEND_PRIOR = 0.35
export const ITEM_MAX_CHARS = 600
export const WORKING_MEMORY_MAX_CHARS = 8000

export const RELATED_MATERIAL_FRAMING =
  'When something here genuinely connects to the edge, name it explicitly and ' +
  'specifically — point to the actual piece (e.g. \'this connects to the gomi ' +
  'post about courage being the thing that expands or shrinks your life\') so ' +
  'the listener recognizes the thread across their own collection. Surface the ' +
  'connection out loud; the value is the listener seeing links they\'d ' +
  'forgotten they made. But reach for it only where the connection is real and ' +
  'earned — one or two at most, never a list, never a forced link. If nothing ' +
  'here truly connects, let it go unsaid.'

export const WORKING_MEMORY_FRAMING =
  "Connections you've already named aloud in this conversation. Don't " +
  're-introduce them as if new — but when the conversation genuinely returns ' +
  'to one, weave it back in through its specifics rather than repeating what ' +
  'you said before.'

const CURATED_HEADER = 'Things you saved that relate to this edge:'

export interface NodeRow {
  ref_id: string
  content: string
  similarity: number
}

export interface DepositRow {
  id: string
  body: string
  embedding: number[]
}

/** What one turn leaves for the next: surfaced bullets, what has been seen, and the raw user vector. */
export interface TurnMemory {
  bullets: string[]
  /**
   * Beside `bullets`: the node each bullet came from, null for a deposit.
   * Absent in a memory written before this field existed; its bullets are
   * then treated as having no node.
   */
  bulletNodes?: (string | null)[]
  /** Nodes whose bullet is in `bullets` now. A node whose bullet the cap dropped leaves this list and can surface again. */
  seenNodes: string[]
  seenDeposits: string[]
  lastUserVector: number[] | null
}

export const EMPTY_MEMORY: TurnMemory = { bullets: [], seenNodes: [], seenDeposits: [], lastUserVector: null }

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string')

/** A TurnMemory read back from storage; null unless every field has its shape. */
export function parseTurnMemory(value: unknown): TurnMemory | null {
  if (typeof value !== 'object' || value === null) return null
  const { bullets, bulletNodes, seenNodes, seenDeposits, lastUserVector } = value as Record<string, unknown>
  const vector = lastUserVector ?? null
  if (!isStrings(bullets) || !isStrings(seenNodes) || !isStrings(seenDeposits)) return null
  if (vector !== null && !(Array.isArray(vector) && vector.every((n) => typeof n === 'number'))) return null
  const memory: TurnMemory = { bullets, seenNodes, seenDeposits, lastUserVector: vector as number[] | null }
  if (bulletNodes !== undefined) memory.bulletNodes = bulletNodesFor(bullets, bulletNodes)
  return memory
}

/** `bulletNodes` when it lines up with `bullets`; otherwise no bullet has a node. */
function bulletNodesFor(bullets: string[], value: unknown): (string | null)[] {
  const usable = Array.isArray(value) && value.length === bullets.length && value.every((v) => v === null || typeof v === 'string')
  return usable ? [...(value as (string | null)[])] : bullets.map(() => null)
}

/** Recency-weighted blend of this and the prior user-utterance embedding; current alone when there is no usable prior. */
export function blendQueryVectors(current: number[], prior: number[] | null): number[] {
  if (!prior || prior.length !== current.length) return current
  return current.map((v, i) => BLEND_CURRENT * v + BLEND_PRIOR * (prior[i] ?? 0))
}

/** Cosine similarity; -1 (sorts last) on a dimension mismatch or a zero vector. */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return -1
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return -1
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** Deposits ranked by similarity, id as the tiebreak. No floor: the cap is applied by the caller. */
export function rankDeposits(corpus: DepositRow[], queryVector: number[]): DepositRow[] {
  return corpus
    .map((row) => ({ row, similarity: cosineSimilarity(row.embedding, queryVector) }))
    .sort((x, y) => y.similarity - x.similarity || (x.row.id < y.row.id ? -1 : x.row.id > y.row.id ? 1 : 0))
    .map((s) => s.row)
}

/** A stored halfvec read back through PostgREST ("[0.1,...]" or an array); null when unparseable. */
export function parseStoredEmbedding(value: unknown): number[] | null {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return null
    }
  }
  return Array.isArray(parsed) && parsed.every((n) => typeof n === 'number') ? (parsed as number[]) : null
}

function truncate(text: string): string {
  const t = text.trim()
  if (t.length <= ITEM_MAX_CHARS) return t
  const clipped = t.slice(0, ITEM_MAX_CHARS)
  const sentenceEnd = Math.max(clipped.lastIndexOf('.'), clipped.lastIndexOf('!'), clipped.lastIndexOf('?'))
  if (sentenceEnd > ITEM_MAX_CHARS / 2) return `${clipped.slice(0, sentenceEnd + 1)}…`
  const lastSpace = Math.max(clipped.lastIndexOf(' '), clipped.lastIndexOf('\n'))
  if (lastSpace > 0) return `${clipped.slice(0, lastSpace).trimEnd()}…`
  return `${clipped.trimEnd()}…`
}

export function formatBullet(content: string): string {
  return `- ${truncate(content)}`
}

export interface TurnPlan {
  /** The volatile system block (RELATED MATERIAL + SURFACED THIS SESSION), '' when both are absent. */
  volatile: string
  next: TurnMemory
  counts: {
    relatedNodes: number
    admittedDeposits: number
    memoryBullets: number
    /** Why relatedNodes is what it is: rows the RPC returned, those at or above the floor, and those of them still in working memory from an earlier turn. */
    nodesReturned: number
    nodesAboveFloor: number
    nodesAlreadySurfaced: number
    /** Nodes whose bullet the cap dropped this turn: they can surface again. */
    nodesDropped: number
  }
}

/**
 * One turn of working memory, in the client's order: SURFACED THIS SESSION is
 * what prior turns surfaced; this turn's new nodes render as RELATED MATERIAL;
 * new nodes and the new top deposits enter memory for the next turn. A node
 * is held back only while its bullet is in memory: once the cap drops the
 * bullet, the node can surface again on a turn where it clears the floor.
 */
export function planTurn(
  prior: TurnMemory,
  nodeRows: NodeRow[],
  rankedDeposits: DepositRow[],
  userVector: number[] | null,
): TurnPlan {
  const seenNodes = new Set(prior.seenNodes)
  const seenDeposits = new Set(prior.seenDeposits)

  const aboveFloor = nodeRows.filter((r) => r.similarity >= NODE_FLOOR)
  const unseenNodes = aboveFloor.filter((r) => !seenNodes.has(r.ref_id))
  // The cap counts new nodes only. The route asks for NODE_K rows beyond the
  // ones already surfaced, so those cannot fill the band and keep new ones out.
  const novelNodes = unseenNodes.slice(0, NODE_K)
  const nodeLines = novelNodes.map((r) => formatBullet(r.content))
  const related = nodeLines.join('\n').trim()
  const novelDeposits = rankedDeposits.slice(0, DEPOSIT_K).filter((d) => !seenDeposits.has(d.id))

  const sections: string[] = []
  if (related) {
    sections.push('---', 'RELATED MATERIAL', `${RELATED_MATERIAL_FRAMING}\n\n${CURATED_HEADER}\n${related}`)
  }
  if (prior.bullets.length > 0) {
    sections.push('---', 'SURFACED THIS SESSION', `${WORKING_MEMORY_FRAMING}\n\n${prior.bullets.join('\n')}`)
  }

  const bullets = [...prior.bullets]
  const bulletNodes = bulletNodesFor(prior.bullets, prior.bulletNodes)
  if (related) {
    bullets.push(...nodeLines)
    for (const r of novelNodes) {
      bulletNodes.push(r.ref_id)
      seenNodes.add(r.ref_id)
    }
  }
  for (const d of novelDeposits) {
    bullets.push(formatBullet(d.body))
    bulletNodes.push(null)
    seenDeposits.add(d.id)
  }
  // Same guard as the client: past the cap, the oldest bullets go first.
  // Unlike the client, a node that loses its bullet here is no longer seen.
  let total = bullets.reduce((n, b) => n + b.length, 0)
  let nodesDropped = 0
  while (total > WORKING_MEMORY_MAX_CHARS && bullets.length > 1) {
    total -= bullets.shift()?.length ?? 0
    const node = bulletNodes.shift()
    if (node && seenNodes.delete(node)) nodesDropped++
  }

  return {
    volatile: sections.length > 0 ? `\n\n${sections.join('\n\n')}` : '',
    next: {
      bullets,
      bulletNodes,
      seenNodes: [...seenNodes],
      seenDeposits: [...seenDeposits],
      lastUserVector: userVector ?? prior.lastUserVector,
    },
    counts: {
      relatedNodes: related ? novelNodes.length : 0,
      admittedDeposits: novelDeposits.length,
      memoryBullets: prior.bullets.length,
      nodesReturned: nodeRows.length,
      nodesAboveFloor: aboveFloor.length,
      nodesAlreadySurfaced: aboveFloor.length - unseenNodes.length,
      nodesDropped,
    },
  }
}
