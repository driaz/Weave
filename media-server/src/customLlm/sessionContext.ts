// What the app's voice session hands its prompt and retrieval from the canvas
// (EdgeDetailPopup.tsx handleSpeak), rebuilt server-side from the ids in the
// session token. A port of the pure parts of src/services/voice/voiceContext.ts,
// src/utils/voicePayload.ts, src/utils/retrievalExclusions.ts,
// src/persistence/hydration.ts and buildSystemPrompt.ts: same rendered bytes,
// which customLlmSession.test.ts compares against the client originals.

export interface EdgeRow {
  id: string
  source_node_id: string
  target_node_id: string
  relationship_label: string | null
  data: unknown
}

export interface BoardNodeRow {
  id: string
  card_type: string
  link_type: string | null
  url: string | null
  title: string | null
  description: string | null
  text_content: string | null
  data: unknown
}

/** An edge in the client's id space, as hydration.ts connectionFromEdge builds it. */
export interface Connection {
  from: string
  to: string
  mode?: 'weave' | 'deeper' | 'tensions'
}

export interface SessionContext {
  connectionContext: string
  nodeContent: string
  /** The latest profile snapshot's narrative; used on the opener only. */
  recentThinking: string | null
  /** The anchor edge's endpoints and their direct neighbours (client node ids). */
  excludedNodeIds: string[]
  /** Every node on the board, for orphan-drop. Null turns orphan-drop off; an empty list would drop everything. */
  liveNodeIds: string[] | null
  /** The anchor edge's stored embedding: the opener's query vector. Null when not embedded yet. */
  edgeVector: number[] | null
}

export const RECENT_THINKING_FRAMING =
  "A recent analytical read of patterns across the user's canvas — " +
  'interpretive threads, not facts, as of recently. Use it as ground ' +
  'for committing to specific reads of the current edge rather than ' +
  "hedging. Do not refer to it, summarize it, or signal you've read " +
  'it. Let it shape what you notice and what you say, not how you ' +
  'announce yourself.'

const blob = (data: unknown): Record<string, unknown> => (data && typeof data === 'object' ? (data as Record<string, unknown>) : {})
const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const bare = (id: string): string => id.replace(/^node-/, '')

/** The id the canvas knows a node by: `_clientNodeId` from its data, else the row id. */
export function clientNodeId(row: { id: string; data?: unknown; client_id?: string | null }): string {
  const fromBlob = blob(row.data)._clientNodeId
  return row.client_id || (typeof fromBlob === 'string' && fromBlob ? fromBlob : row.id)
}

export function connectionFromEdge(edge: EdgeRow, clientIds: Map<string, string>): Connection | null {
  const data = blob(edge.data)
  const from = clientIds.get(edge.source_node_id) ?? (typeof data.from === 'string' ? data.from : undefined)
  const to = clientIds.get(edge.target_node_id) ?? (typeof data.to === 'string' ? data.to : undefined)
  if (!from || !to) return null
  const mode = data.mode === 'weave' || data.mode === 'deeper' || data.mode === 'tensions' ? data.mode : undefined
  return { from, to, mode }
}

/** weave_edge_embeddings identity: mode coalesced to '', node ids bare and sorted. */
export function connectionIdentity(conn: Connection): { mode: string; lo: string; hi: string } {
  const a = bare(conn.from)
  const b = bare(conn.to)
  const [lo, hi] = a <= b ? [a, b] : [b, a]
  return { mode: conn.mode ?? '', lo, hi }
}

export function buildConnectionContext(edge: EdgeRow): string {
  const label = trimmed(edge.relationship_label)
  const explanation = trimmed(blob(edge.data).explanation)
  if (!label) return explanation
  if (!explanation) return label
  return `${label} — ${explanation}`
}

const TEXT_TITLE_MAX = 60
const LINK_TYPES = new Map([['tweet', 'twitter'], ['youtube', 'youtube'], ['generic', 'generic']])

/** One node's NODE CONTENT lines, or null when the card has nothing to say (as nodeToVoicePayload). */
function nodePayload(row: BoardNodeRow): { title: string; description: string; type: string } | null {
  const data = blob(row.data)
  // A truthy column wins over the blob, as nodeFromSupabase overlays them.
  const pick = (column: string | null, key: string) => trimmed(column || data[key])
  switch (row.card_type) {
    case 'link': {
      const url = pick(row.url, 'url')
      const title = pick(row.title, 'title') || url
      const description =
        trimmed(data.contentDescription) || pick(row.description, 'description') || trimmed(data.tweetText) || trimmed(data.transcript) || url
      const type = trimmed(LINK_TYPES.get(row.link_type ?? '') ?? data.type ?? 'generic') || 'link'
      return title && description ? { title, description, type } : null
    }
    case 'image':
    case 'pdf': {
      const title = trimmed(data.label) || trimmed(data.fileName)
      if (!title) return null
      if (row.card_type === 'image') return { title, description: `Image titled "${title}".`, type: 'image' }
      const count = data.pageCount
      const pages = count ? `${String(count)} ${count === 1 ? 'page' : 'pages'}` : 'a PDF document'
      return { title, description: `PDF titled "${title}" (${pages}).`, type: 'pdf' }
    }
    default: {
      // 'text', and any unknown card type, which the client hydrates as a text card.
      const text = trimmed(row.text_content && data.text == null ? row.text_content : data.text)
      if (!text) return null
      const firstLine = text.split('\n')[0] ?? ''
      const title = firstLine.length > TEXT_TITLE_MAX ? `${firstLine.slice(0, TEXT_TITLE_MAX)}…` : firstLine
      return { title, description: text, type: 'text' }
    }
  }
}

export function buildNodeContent(node1: BoardNodeRow | undefined, node2: BoardNodeRow | undefined): string {
  const blocks: string[] = []
  ;[node1, node2].forEach((node, i) => {
    const p = node ? nodePayload(node) : null
    if (p) blocks.push(`Node ${i + 1} (${p.type}): ${p.title}\n${p.description}`)
  })
  return blocks.join('\n\n')
}

/** The anchors plus every node sharing a connection with one of them: direct adjacency only. */
export function computeExclusions(connections: Connection[], anchorNodeIds: string[]): string[] {
  const anchors = new Set(anchorNodeIds.map(bare))
  const excluded = new Set(anchors)
  for (const c of connections) {
    const from = bare(c.from)
    const to = bare(c.to)
    if (anchors.has(from)) excluded.add(to)
    if (anchors.has(to)) excluded.add(from)
  }
  return [...excluded]
}

/**
 * The session-stable system block: cadence, RECENT THINKING when given,
 * CONNECTION CONTEXT, NODE CONTENT. Byte for byte buildSystemBlocks()[1].
 */
export function buildStableBlock(
  cadence: string,
  ctx: Pick<SessionContext, 'connectionContext' | 'nodeContent'> & { recentThinking?: string | null },
): string {
  const sections = [cadence]
  if (ctx.recentThinking && ctx.recentThinking.trim().length > 0) {
    sections.push('---', 'RECENT THINKING', RECENT_THINKING_FRAMING, ctx.recentThinking)
  }
  sections.push('---', 'CONNECTION CONTEXT', '', ctx.connectionContext, '---', 'NODE CONTENT', '', ctx.nodeContent)
  return sections.join('\n\n')
}

/** Everything about the anchor edge that comes from the board's rows alone. `clientIds` maps nodes.id to the canvas id. */
export function assembleEdgeContext(
  anchor: EdgeRow,
  edges: EdgeRow[],
  clientIds: Map<string, string>,
  endpoints: BoardNodeRow[],
): Pick<SessionContext, 'connectionContext' | 'nodeContent' | 'excludedNodeIds' | 'liveNodeIds'> {
  const connection = connectionFromEdge(anchor, clientIds)
  const connections = edges.map((e) => connectionFromEdge(e, clientIds)).filter((c): c is Connection => c !== null)
  const live = [...clientIds.values()].map(bare)
  return {
    connectionContext: buildConnectionContext(anchor),
    nodeContent: buildNodeContent(
      endpoints.find((n) => n.id === anchor.source_node_id),
      endpoints.find((n) => n.id === anchor.target_node_id),
    ),
    excludedNodeIds: connection ? computeExclusions(connections, [connection.from, connection.to]) : [],
    liveNodeIds: live.length > 0 ? live : null,
  }
}
