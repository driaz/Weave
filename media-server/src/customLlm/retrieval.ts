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
/** Cards from the user's other boards: fewer than the board's own, and a higher bar to clear. */
export const CROSS_BOARD_K = 2
export const CROSS_BOARD_FLOOR = 0.6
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

/** Leads the cross-board lines inside RELATED MATERIAL. The client voice path has no such band. */
export const CROSS_BOARD_FRAMING =
  "These come from the listener's other boards, not this one; when you connect to one, name the board it lives on:"

/** CROSS_BOARD_NODE_K: unset is the default, 0 turns the band off, anything unusable is the default. */
export function crossBoardK(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return CROSS_BOARD_K
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : CROSS_BOARD_K
}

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

/** One embedded card of the user's, on any of their boards. */
export interface UserNodeRow {
  boardId: string
  /** The client node id: a per-board counter, so the same id exists on many boards. */
  nodeId: string
  boardName: string
  content: string
  embedding: number[]
}

/** A card on another board, scored against this turn's query. */
export interface CrossBoardRow {
  /** `${boardId}:${nodeId}`: what the seen set and working memory know the card by. */
  key: string
  boardName: string
  content: string
  embedding: number[]
  similarity: number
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
  /**
   * Nodes whose bullet is in `bullets` now. A node whose bullet the cap dropped leaves this list and can surface again.
   * A card of this board is its client node id; a card of another board is its `${boardId}:${nodeId}` key.
   */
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

export const crossBoardKey = (boardId: string, nodeId: string): string => `${boardId}:${nodeId}`

/**
 * The cards on the user's other boards, ranked by similarity, key as the
 * tiebreak. The current board's own cards are the board band's business and
 * are left out, and so is a card whose text is already on the current board
 * or on a better-ranked row: the same card saved to two boards is one card.
 * No floor and no cap: planTurn applies both.
 */
export function rankCrossBoard(corpus: UserNodeRow[], queryVector: number[], currentBoardId: string): CrossBoardRow[] {
  const here = currentBoardId.toLowerCase()
  const taken = new Set<string>()
  const elsewhere: CrossBoardRow[] = []
  for (const row of corpus) {
    if (row.boardId.toLowerCase() === here) taken.add(row.content.trim())
    else {
      elsewhere.push({
        key: crossBoardKey(row.boardId, row.nodeId),
        boardName: row.boardName,
        content: row.content,
        embedding: row.embedding,
        similarity: cosineSimilarity(row.embedding, queryVector),
      })
    }
  }
  return elsewhere
    .sort((x, y) => y.similarity - x.similarity || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
    .filter((row) => {
      const text = row.content.trim()
      if (taken.has(text)) return false
      taken.add(text)
      return true
    })
}

/** The highest cosine between any of `rows` and any of `deposits`; null when either is empty. */
export function maxCosine(rows: { embedding: number[] }[], deposits: { embedding: number[] }[]): number | null {
  let best: number | null = null
  for (const row of rows) {
    for (const deposit of deposits) {
      const similarity = cosineSimilarity(row.embedding, deposit.embedding)
      if (best === null || similarity > best) best = similarity
    }
  }
  return best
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

/** A cross-board bullet: the card's text behind its board's name, on one line. */
export function formatCrossBoardBullet(row: Pick<CrossBoardRow, 'boardName' | 'content'>): string {
  const board = row.boardName.replace(/\s+/g, ' ').trim() || 'another board'
  return `- [${board}] ${truncate(row.content)}`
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
  /**
   * The cross-board band, beside `counts` rather than in it: ranked rows
   * handed in, those at or above CROSS_BOARD_FLOOR, and the ones that
   * surfaced this turn.
   */
  crossBoard: { returned: number; aboveFloor: number; surfaced: CrossBoardRow[] }
}

/**
 * One turn of working memory, in the client's order: SURFACED THIS SESSION is
 * what prior turns surfaced; this turn's new nodes render as RELATED MATERIAL;
 * new nodes and the new top deposits enter memory for the next turn. A node
 * is held back only while its bullet is in memory: once the cap drops the
 * bullet, the node can surface again on a turn where it clears the floor.
 *
 * `crossBoardRows` are the ranked cards of the user's other boards
 * (rankCrossBoard). At most `crossBoardCap` new ones at or above
 * CROSS_BOARD_FLOOR render inside RELATED MATERIAL on their own lines, each
 * behind its board's name, and enter memory and the seen set under their
 * composite key, so the cap and the resurfacing rule treat them as any node.
 * With none, every byte is what it was before the band existed.
 */
export function planTurn(
  prior: TurnMemory,
  nodeRows: NodeRow[],
  rankedDeposits: DepositRow[],
  userVector: number[] | null,
  crossBoardRows: CrossBoardRow[] = [],
  crossBoardCap: number = CROSS_BOARD_K,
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
  const crossAboveFloor = crossBoardRows.filter((r) => r.similarity >= CROSS_BOARD_FLOOR)
  const novelCross = crossAboveFloor.filter((r) => !seenNodes.has(r.key)).slice(0, Math.max(crossBoardCap, 0))
  const crossLines = novelCross.map(formatCrossBoardBullet)
  const novelDeposits = rankedDeposits.slice(0, DEPOSIT_K).filter((d) => !seenDeposits.has(d.id))

  const sections: string[] = []
  if (related || crossLines.length > 0) {
    const parts = [RELATED_MATERIAL_FRAMING]
    if (related) parts.push(`${CURATED_HEADER}\n${related}`)
    if (crossLines.length > 0) parts.push(`${CROSS_BOARD_FRAMING}\n${crossLines.join('\n')}`)
    sections.push('---', 'RELATED MATERIAL', parts.join('\n\n'))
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
  novelCross.forEach((r, i) => {
    bullets.push(crossLines[i] ?? formatCrossBoardBullet(r))
    bulletNodes.push(r.key)
    seenNodes.add(r.key)
  })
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
    crossBoard: { returned: crossBoardRows.length, aboveFloor: crossAboveFloor.length, surfaced: novelCross },
  }
}
