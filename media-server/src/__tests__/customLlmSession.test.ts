import { createHmac } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import Fastify from 'fastify'
import type { Node } from '@xyflow/react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryStore, loadSessionContext, memoize, supabaseSessionReads } from '../customLlm/deps'
import * as retrieval from '../customLlm/retrieval'
import { T1_PROBE_VALUE, buildSystem, registerCustomLlmRoute, type CustomLlmDeps } from '../customLlm/route'
import * as ctx from '../customLlm/sessionContext'
import {
  SESSION_TOKEN_TTL_SECONDS,
  readSessionToken,
  sessionSecretUsable,
  signSessionToken,
  verifySessionToken,
  type SessionClaims,
} from '../customLlm/sessionToken'
import type { Connection as ClientConnection } from '../../../src/api/claude'
import { buildSystemBlocks } from '../../../src/services/voice/buildSystemPrompt'
import { buildConnectionContext, buildNodeContent } from '../../../src/services/voice/voiceContext'
import { connectionIdentityFields } from '../../../src/utils/connectionIdentity'
import { computeRetrievalExclusions } from '../../../src/utils/retrievalExclusions'

const SECRET = 'test-session-secret-0123456789abcdef'
const KEY = 'test-llm-key'
const NOW = 1_800_000_000_000
const CLAIMS: SessionClaims = {
  sessionId: 'aaaaaaaa-1111-4111-8111-111111111111',
  userId: 'bbbbbbbb-2222-4222-8222-222222222222',
  boardId: '11111111-2222-4333-8444-555555555555',
  edgeId: 'cccccccc-3333-4333-8333-333333333333',
  expiresAt: NOW / 1000 + 600,
}
const live = (claims: Partial<SessionClaims> = {}) =>
  signSessionToken({ ...CLAIMS, expiresAt: Math.floor(Date.now() / 1000) + 600, ...claims }, SECRET)

describe('the Weave session token', () => {
  it('round-trips the four ids and the expiry', () => {
    expect(verifySessionToken(signSessionToken(CLAIMS, SECRET), SECRET, NOW)).toEqual({ ok: true, claims: CLAIMS })
  })

  it('refuses a token signed with another secret, and one whose payload was edited', () => {
    const token = signSessionToken(CLAIMS, SECRET)
    expect(verifySessionToken(token, `${SECRET}x`, NOW)).toEqual({ ok: false, reason: 'bad_signature' })
    // Same signature, another user's id in the payload.
    const [version, , signature] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ sid: CLAIMS.sessionId, uid: CLAIMS.edgeId, bid: CLAIMS.boardId, eid: CLAIMS.edgeId, exp: CLAIMS.expiresAt })).toString('base64url')
    expect(verifySessionToken(`${version}.${forged}.${signature}`, SECRET, NOW)).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('refuses an expired token, to the second', () => {
    const token = signSessionToken(CLAIMS, SECRET)
    expect(verifySessionToken(token, SECRET, CLAIMS.expiresAt * 1000 - 1).ok).toBe(true)
    expect(verifySessionToken(token, SECRET, CLAIMS.expiresAt * 1000)).toEqual({ ok: false, reason: 'expired' })
  })

  it('refuses anything that is not a v1 token with four uuids, without throwing', () => {
    // Correctly signed, so only the version and payload checks can refuse these.
    const resign = (payload: unknown, version = 'v1') => {
      const body = `${version}.${Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)).toString('base64url')}`
      return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`
    }
    const good = { sid: CLAIMS.sessionId, uid: CLAIMS.userId, bid: CLAIMS.boardId, eid: CLAIMS.edgeId, exp: CLAIMS.expiresAt }
    expect(verifySessionToken(resign(good), SECRET, NOW).ok).toBe(true)
    for (const token of [
      '',
      'not-a-token',
      'v1..',
      'a.b.c.d',
      resign(good, 'v2'),
      resign({ ...good, uid: 'not-a-uuid' }),
      resign({ ...good, eid: undefined }),
      resign({ ...good, exp: String(CLAIMS.expiresAt) }),
      resign('not json'),
      resign(null),
    ]) {
      expect(verifySessionToken(token, SECRET, NOW)).toEqual({ ok: false, reason: 'malformed' })
    }
  })

  it('treats a missing or short secret as not configured', () => {
    expect(sessionSecretUsable(undefined)).toBe(false)
    expect(sessionSecretUsable('short')).toBe(false)
    expect(sessionSecretUsable(SECRET)).toBe(true)
  })

  it('outlives a call: 15 minutes to start plus the 30-minute cap', () => {
    expect(SESSION_TOKEN_TTL_SECONDS).toBeGreaterThanOrEqual((15 + 30) * 60)
  })
})

describe('readSessionToken', () => {
  const token = signSessionToken(CLAIMS, SECRET)
  const other = signSessionToken({ ...CLAIMS, edgeId: CLAIMS.userId }, SECRET)

  it('finds the token in the bound header, the nested extra body, or an extra body merged into the top level', () => {
    expect(readSessionToken({ 'x-weave-session': token }, {}, SECRET, NOW)).toMatchObject({ claims: CLAIMS, route: 'header' })
    expect(readSessionToken({}, { elevenlabs_extra_body: { weave_session: token } }, SECRET, NOW)).toMatchObject({ claims: CLAIMS, route: 'extra_body' })
    expect(readSessionToken({}, { weave_session: token }, SECRET, NOW)).toMatchObject({ claims: CLAIMS, route: 'body' })
  })

  it('prefers the header, and reports what every route carried', () => {
    const read = readSessionToken({ 'x-weave-session': token }, { elevenlabs_extra_body: { weave_session: other } }, SECRET, NOW)
    expect(read.claims).toEqual(CLAIMS)
    expect(read.status).toEqual({ header: 'valid', extra_body: 'valid', body: 'absent' })
  })

  it('falls through a bad header to a valid extra body', () => {
    const read = readSessionToken({ 'x-weave-session': 'garbage' }, { elevenlabs_extra_body: { weave_session: token } }, SECRET, NOW)
    expect(read).toMatchObject({ claims: CLAIMS, route: 'extra_body', status: { header: 'malformed', extra_body: 'valid' } })
  })

  it('accepts nothing when no route carries a valid token', () => {
    const expired = signSessionToken({ ...CLAIMS, expiresAt: NOW / 1000 - 1 }, SECRET)
    const read = readSessionToken({ 'x-weave-session': expired }, { elevenlabs_extra_body: 'nope', weave_session: 42 }, SECRET, NOW)
    expect(read).toEqual({ claims: null, route: null, status: { header: 'expired', extra_body: 'absent', body: 'absent' } })
  })
})

// ---------------------------------------------------------------------------
// The edge's context, against the client code it is ported from.

const row = (over: Partial<ctx.BoardNodeRow> & { id: string }): ctx.BoardNodeRow => ({
  card_type: 'text',
  link_type: null,
  url: null,
  title: null,
  description: null,
  text_content: null,
  data: {},
  ...over,
})
const node = (type: string, data: Record<string, unknown>): Node => ({ id: 'x', type, position: { x: 0, y: 0 }, data })

describe('parity with what the app passes to its voice session', () => {
  it('renders CONNECTION CONTEXT like buildConnectionContext', () => {
    const cases = [
      { label: ' Restraint ', explanation: ' Both treat holding back as nerve. ' },
      { label: '', explanation: 'Only an explanation.' },
      { label: 'Only a label', explanation: '' },
      { label: '', explanation: '' },
    ]
    for (const c of cases) {
      const edge: ctx.EdgeRow = { id: 'e', source_node_id: 'a', target_node_id: 'b', relationship_label: c.label || null, data: { explanation: c.explanation } }
      expect(ctx.buildConnectionContext(edge)).toBe(buildConnectionContext(c as ClientConnection))
    }
  })

  it('renders NODE CONTENT like buildNodeContent for every card type', () => {
    // [the nodes row as stored, the node the canvas hydrates from it]
    const pairs: [ctx.BoardNodeRow, Node][] = [
      [row({ id: '1', card_type: 'text', text_content: 'First line\nand more', data: { text: 'First line\nand more' } }), node('textCard', { text: 'First line\nand more' })],
      [row({ id: '2', card_type: 'text', text_content: `${'long title '.repeat(10)}\nbody`, data: {} }), node('textCard', { text: `${'long title '.repeat(10)}\nbody` })],
      [
        row({ id: '3', card_type: 'link', link_type: 'youtube', url: 'https://y.t/1', title: 'A talk', description: 'og description', data: { contentDescription: ' Analysed text. ', transcript: 't' } }),
        node('linkCard', { type: 'youtube', url: 'https://y.t/1', title: 'A talk', description: 'og description', contentDescription: ' Analysed text. ', transcript: 't' }),
      ],
      [
        row({ id: '4', card_type: 'link', link_type: 'tweet', url: 'https://x.com/1', data: { tweetText: 'a tweet' } }),
        node('linkCard', { type: 'twitter', url: 'https://x.com/1', tweetText: 'a tweet' }),
      ],
      [row({ id: '5', card_type: 'link', link_type: null, url: 'https://e.com', data: {} }), node('linkCard', { type: 'generic', url: 'https://e.com' })],
      [row({ id: '6', card_type: 'link', link_type: null, url: null, data: { title: 'No url, no description' } }), node('linkCard', { type: 'generic', title: 'No url, no description' })],
      [row({ id: '7', card_type: 'image', data: { fileName: 'photo.png' } }), node('imageCard', { fileName: 'photo.png' })],
      [row({ id: '8', card_type: 'pdf', data: { label: 'Paper', pageCount: 1 } }), node('pdfCard', { label: 'Paper', pageCount: 1 })],
      [row({ id: '9', card_type: 'pdf', data: { fileName: 'paper.pdf' } }), node('pdfCard', { fileName: 'paper.pdf' })],
      [row({ id: '10', card_type: 'text', data: { text: '   ' } }), node('textCard', { text: '   ' })],
    ]
    for (const [a, na] of pairs) {
      for (const [b, nb] of pairs) {
        expect(ctx.buildNodeContent(a, b)).toBe(buildNodeContent(na, nb))
      }
    }
    expect(ctx.buildNodeContent(undefined, pairs[0]![0])).toBe(buildNodeContent(undefined, pairs[0]![1]))
  })

  it('excludes the anchor endpoints and their direct neighbours like computeRetrievalExclusions', () => {
    const connections = [
      { from: 'node-a', to: 'b' },
      { from: 'c', to: 'node-a' },
      { from: 'b', to: 'd' },
      { from: 'd', to: 'e' },
      { from: 'f', to: 'g' },
    ]
    const ours = ctx.computeExclusions(connections, ['node-a', 'b'])
    expect(ours).toEqual(computeRetrievalExclusions(connections as ClientConnection[], ['node-a', 'b']))
    expect([...ours].sort()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('names an edge embedding like connectionIdentityFields', () => {
    for (const conn of [{ from: 'node-z', to: 'a', mode: 'deeper' as const }, { from: 'a', to: 'node-z' }]) {
      expect(ctx.connectionIdentity(conn)).toEqual(connectionIdentityFields(conn))
    }
  })

  it('renders the stable block like buildSystemBlocks, with and without RECENT THINKING', () => {
    const base = { role: 'ROLE', cadence: 'CADENCE', connectionContext: 'conn', nodeContent: 'nodes' }
    expect(ctx.buildStableBlock('CADENCE', { connectionContext: 'conn', nodeContent: 'nodes' })).toBe(buildSystemBlocks(base)[1])
    expect(ctx.buildStableBlock('CADENCE', { connectionContext: 'conn', nodeContent: 'nodes', recentThinking: 'A read.' })).toBe(
      buildSystemBlocks({ ...base, recentThinking: 'A read.' })[1],
    )
    expect(ctx.buildStableBlock('CADENCE', { connectionContext: 'conn', nodeContent: 'nodes', recentThinking: '  ' })).toBe(buildSystemBlocks(base)[1])
  })

  it('puts RECENT THINKING on the opening turn only', () => {
    const context = { connectionContext: 'conn', nodeContent: 'nodes', recentThinking: 'A read.' }
    const prompts = { role: 'ROLE', cadenceOpening: 'OPENING', cadenceFollowup: 'FOLLOWUP' }
    const text = (opening: boolean) => buildSystem(prompts, { opening, context, volatile: '' })[1]?.text as string
    expect(text(true)).toContain('RECENT THINKING')
    expect(text(true)).toContain('A read.')
    expect(text(false)).not.toContain('RECENT THINKING')
    expect(text(false)).not.toContain('A read.')
  })
})

// ---------------------------------------------------------------------------
// The Supabase reads behind the context.

const N1 = '00000000-0000-4000-8000-000000000001'
const N2 = '00000000-0000-4000-8000-000000000002'
const N3 = '00000000-0000-4000-8000-000000000003'
const N4 = '00000000-0000-4000-8000-000000000004'
const OTHER_EDGE = 'dddddddd-4444-4444-8444-444444444444'

type Result = { data?: unknown; error?: { message: string } }
type Query = { table: string; columns: string; filters: Record<string, unknown> }

/** A PostgREST-shaped fake: each table answers from the query's columns and filters, and every query is recorded. */
function fakeClient(tables: Record<string, (q: Query) => Result>) {
  const queries: Query[] = []
  const client = {
    from(table: string) {
      const q: Query = { table, columns: '', filters: {} }
      queries.push(q)
      const settle = async () => ({ data: null, error: null, ...(tables[table]?.(q) ?? {}) })
      const builder = {
        select: (columns: string) => ((q.columns = columns), builder),
        eq: (col: string, val: unknown) => ((q.filters[col] = val), builder),
        in: (col: string, val: unknown) => ((q.filters[col] = val), builder),
        order: () => builder,
        limit: () => builder,
        maybeSingle: settle,
        then: (resolve: (r: unknown) => unknown, reject: (e: unknown) => unknown) => settle().then(resolve, reject),
      }
      return builder
    },
  }
  return { client: client as unknown as SupabaseClient, queries }
}

const BOARD_TABLES: Record<string, (q: Query) => Result> = {
  edges: () => ({
    data: [
      { id: CLAIMS.edgeId, source_node_id: N1, target_node_id: N2, relationship_label: 'Restraint', data: { explanation: 'Both hold back.', mode: 'deeper' } },
      { id: OTHER_EDGE, source_node_id: N2, target_node_id: N3, relationship_label: 'Echo', data: {} },
    ],
  }),
  nodes: (q) =>
    q.columns.includes('client_id')
      ? { data: [{ id: N1, client_id: 'node-7' }, { id: N2, client_id: '3' }, { id: N3, client_id: '9' }, { id: N4, client_id: null }] }
      : {
          data: [
            // Returned target-first: the order comes from the edge, not from the rows.
            row({ id: N2, card_type: 'link', link_type: 'generic', url: 'https://e.com', title: 'Second', data: { contentDescription: 'Second body' } }),
            row({ id: N1, card_type: 'text', text_content: 'First\nbody', data: {} }),
          ],
        },
  weave_edge_embeddings: () => ({ data: { embedding: '[0.5,0.5]' } }),
  weave_profile_snapshots: () => ({ data: { narrative: '  A recent read.  ' } }),
}

describe('loadSessionContext', () => {
  it('builds the context of the token\'s edge from the board\'s rows', async () => {
    const { client } = fakeClient(BOARD_TABLES)
    expect(await loadSessionContext(client, CLAIMS)).toEqual({
      connectionContext: 'Restraint — Both hold back.',
      nodeContent: 'Node 1 (text): First\nFirst\nbody\n\nNode 2 (generic): Second\nSecond body',
      recentThinking: 'A recent read.',
      // The anchor's endpoints (7, 3) and 3's neighbour (9). The unconnected node is not excluded.
      excludedNodeIds: ['7', '3', '9'],
      liveNodeIds: ['7', '3', '9', N4],
      edgeVector: [0.5, 0.5],
    })
  })

  it('filters every read by the token\'s user, and every board read by its board', async () => {
    const { client, queries } = fakeClient(BOARD_TABLES)
    await loadSessionContext(client, CLAIMS)
    expect(queries.map((q) => q.table).sort()).toEqual(['edges', 'nodes', 'nodes', 'weave_edge_embeddings', 'weave_profile_snapshots'])
    for (const q of queries) expect(q.filters.user_id).toBe(CLAIMS.userId)
    for (const q of queries.filter((q) => q.table !== 'weave_profile_snapshots')) expect(q.filters.board_id).toBe(CLAIMS.boardId)
    // The edge embedding is looked up on the client's identity: mode, then the bare client ids sorted.
    expect(queries.find((q) => q.table === 'weave_edge_embeddings')?.filters).toMatchObject({ mode: 'deeper', node_lo: '3', node_hi: '7' })
    expect(queries.find((q) => q.table === 'nodes' && !q.columns.includes('client_id'))?.filters.id).toEqual([N1, N2])
  })

  it('throws when the edge is not on the board, or a board read fails', async () => {
    await expect(loadSessionContext(fakeClient(BOARD_TABLES).client, { ...CLAIMS, edgeId: N4 })).rejects.toThrow('anchor edge not found')
    await expect(loadSessionContext(fakeClient({ ...BOARD_TABLES, edges: () => ({ error: { message: 'boom' } }) }).client, CLAIMS)).rejects.toThrow('edges: boom')
    const noEndpoints = { ...BOARD_TABLES, nodes: (q: Query) => (q.columns.includes('client_id') ? BOARD_TABLES.nodes!(q) : { error: { message: 'down' } }) }
    await expect(loadSessionContext(fakeClient(noEndpoints).client, CLAIMS)).rejects.toThrow('nodes: down')
  })

  it('goes without the edge embedding or the snapshot when either is missing or fails', async () => {
    const cases: Record<string, (q: Query) => Result>[] = [
      { weave_edge_embeddings: () => ({ data: null }), weave_profile_snapshots: () => ({ data: null }) },
      { weave_edge_embeddings: () => ({ error: { message: 'x' } }), weave_profile_snapshots: () => ({ error: { message: 'y' } }) },
      { weave_edge_embeddings: () => ({ data: { embedding: 'nope' } }), weave_profile_snapshots: () => ({ data: { narrative: '   ' } }) },
    ]
    for (const over of cases) {
      const context = await loadSessionContext(fakeClient({ ...BOARD_TABLES, ...over }).client, CLAIMS)
      expect(context).toMatchObject({ edgeVector: null, recentThinking: null, connectionContext: 'Restraint — Both hold back.' })
    }
  })

  it('is read once per voice session', async () => {
    const { client, queries } = fakeClient(BOARD_TABLES)
    const { loadContext } = supabaseSessionReads(client)
    const first = await loadContext(CLAIMS)
    expect(await loadContext(CLAIMS)).toBe(first)
    expect(queries).toHaveLength(5)
    await loadContext({ ...CLAIMS, sessionId: OTHER_EDGE })
    expect(queries).toHaveLength(10)
  })
})

describe('memoize', () => {
  it('forgets a rejected load and keeps only the newest entries', async () => {
    const cached = memoize<number>(60_000, 2)
    const load = vi.fn(async (n: number) => n)
    await expect(cached('a', () => Promise.reject(new Error('down')))).rejects.toThrow('down')
    expect(await cached('a', () => load(1))).toBe(1)
    await cached('b', () => load(2))
    await cached('c', () => load(3))
    // 'a' was the oldest of three: it is loaded again, 'c' is not.
    expect(await cached('a', () => load(4))).toBe(4)
    expect(await cached('c', () => load(5))).toBe(3)
  })
})

// ---------------------------------------------------------------------------
// The endpoint.

const PROMPTS = { role: 'ROLE', cadenceOpening: 'OPENING', cadenceFollowup: 'FOLLOWUP' }
const NODES: retrieval.NodeRow[] = [{ ref_id: 'n1', content: 'A post about courage.', similarity: 0.8 }]
const DEPOSITS: retrieval.DepositRow[] = [{ id: 'd1', body: 'They kept circling back to restraint.', embedding: [1, 0] }]
const CONTEXT: ctx.SessionContext = {
  connectionContext: 'Restraint — Both hold back.',
  nodeContent: 'Node 1 (text): A\nA body',
  recentThinking: 'A recent read.',
  excludedNodeIds: ['7', '3'],
  liveNodeIds: ['7', '3', '9'],
  edgeVector: [0.6, 0.8],
}
const sse = (events: Record<string, unknown>[]) => events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('')
const anthropicReply = () =>
  new Response(
    sse([
      { type: 'message_start', message: { usage: { input_tokens: 1 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]),
  )

function build(overrides: Partial<CustomLlmDeps> = {}) {
  const lines: Record<string, unknown>[] = []
  const deps = {
    getEnv: () => ({ pipeline: 'agents', key: KEY, sessionSecret: SECRET }),
    prompts: PROMPTS,
    embedQuery: vi.fn(async () => [1, 0]),
    matchNodes: vi.fn(async () => NODES),
    loadContext: vi.fn(async () => CONTEXT),
    loadDeposits: vi.fn(async () => DEPOSITS),
    callAnthropic: vi.fn(async () => anthropicReply()),
    memory: createMemoryStore(),
    ...overrides,
  } satisfies CustomLlmDeps
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
  registerCustomLlmRoute(app, deps)
  return { app, deps, lines }
}
type Sent = { system: { text: string }[]; messages: { role: string; content: string }[] }
const sent = (deps: { callAnthropic: ReturnType<typeof vi.fn> }, call = 0) => deps.callAnthropic.mock.calls[call]?.[0] as Sent
const post = (app: ReturnType<typeof Fastify>, messages: unknown, opts: { headers?: Record<string, string>; body?: Record<string, unknown> } = {}) =>
  app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-weave-llm-key': KEY, ...(opts.headers ?? { 'x-weave-session': live() }) },
    payload: { messages, stream: true, ...opts.body },
  })
const OPENER = [{ role: 'user', content: 'Begin.' }]
const TURN1 = [...OPENER, { role: 'assistant', content: 'An opening.' }, { role: 'user', content: 'Tell me more.' }]

describe('POST /v1/chat/completions: the session token', () => {
  it('refuses a request with no token, a forged one, an expired one, or a garbled one, before any read', async () => {
    const { app, deps } = build()
    const refused = [
      {},
      { 'x-weave-session': signSessionToken({ ...CLAIMS, expiresAt: Math.floor(Date.now() / 1000) + 600 }, 'another-secret-another-secret-1234') },
      { 'x-weave-session': live({ expiresAt: Math.floor(Date.now() / 1000) - 1 }) },
      { 'x-weave-session': 'v1.e30.AAAA' },
    ]
    for (const headers of refused) {
      const res = await post(app, TURN1, { headers })
      expect(res.statusCode).toBe(401)
      expect(res.json()).toEqual({ error: 'invalid session token' })
    }
    expect(deps.loadContext).not.toHaveBeenCalled()
    expect(deps.loadDeposits).not.toHaveBeenCalled()
    expect(deps.embedQuery).not.toHaveBeenCalled()
    expect(deps.callAnthropic).not.toHaveBeenCalled()
  })

  it('still wants the shared secret: a valid session token alone is not enough', async () => {
    const { app } = build()
    const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { 'x-weave-session': live() }, payload: { messages: TURN1 } })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual({ error: 'unauthorized' })
  })

  it('accepts the token in the extra body, nested or merged, when there is no header', async () => {
    for (const body of [{ elevenlabs_extra_body: { weave_session: live() } }, { weave_session: live() }]) {
      const { app, lines } = build()
      expect((await post(app, TURN1, { headers: {}, body })).statusCode).toBe(200)
      expect(lines.find((l) => l.event === 'custom_llm.turn')?.tokenRoute).toBe('elevenlabs_extra_body' in body ? 'extra_body' : 'body')
    }
  })

  it('takes user, board, edge and session from the token and from nowhere else', async () => {
    const { app, deps, lines } = build()
    const claims = { ...CLAIMS, expiresAt: Math.floor(Date.now() / 1000) + 600 }
    // A body that names another board and user is ignored.
    const res = await post(app, TURN1, {
      headers: { 'x-weave-session': signSessionToken(claims, SECRET) },
      body: { user_id: 'someone-else', board_id: N1, elevenlabs_extra_body: { board_id: N1, user_id: N2 } },
    })
    expect(res.statusCode).toBe(200)
    expect(deps.loadContext).toHaveBeenCalledExactlyOnceWith(claims)
    expect(deps.loadDeposits).toHaveBeenCalledExactlyOnceWith(claims)
    expect(deps.matchNodes.mock.calls[0]?.[0]).toMatchObject({ boardId: CLAIMS.boardId, excludedNodeIds: ['7', '3'], liveNodeIds: ['7', '3', '9'] })
    expect(lines.find((l) => l.event === 'custom_llm.turn')).toMatchObject({
      boardId: CLAIMS.boardId,
      sessionId: CLAIMS.sessionId,
      edgeId: CLAIMS.edgeId,
      tokenRoute: 'header',
    })
  })

  it('no longer reads CUSTOM_LLM_BOARD_ID anywhere in the server', () => {
    const src = new URL('../', import.meta.url)
    const files = ['index.ts', ...readdirSync(new URL('customLlm/', src)).map((f) => `customLlm/${f}`)]
    for (const file of files) expect(readFileSync(new URL(file, src), 'utf8')).not.toContain('CUSTOM_LLM_BOARD_ID')
  })

  it('answers 503, and calls nothing, when the edge context cannot be loaded or is slow', async () => {
    const cases: Partial<CustomLlmDeps>[] = [
      { loadContext: vi.fn(async () => Promise.reject(new Error('edges: anchor edge not found on this board'))) },
      { loadContext: vi.fn(() => new Promise<ctx.SessionContext>(() => {})), contextTimeoutMs: 20 },
    ]
    for (const overrides of cases) {
      const { app, deps, lines } = build(overrides)
      const res = await post(app, TURN1)
      expect(res.statusCode).toBe(503)
      expect(deps.callAnthropic).not.toHaveBeenCalled()
      expect(lines.find((l) => l.event === 'custom_llm.error')).toMatchObject({ phase: 'context', sessionId: CLAIMS.sessionId })
    }
  })
})

describe('POST /v1/chat/completions: the prompt and the opener', () => {
  it('sends the app\'s prompt for the edge: RECENT THINKING on the opener, not after', async () => {
    const { app, deps } = build()
    await post(app, OPENER)
    await post(app, TURN1)
    const app0 = buildSystemBlocks({ role: 'ROLE', cadence: 'OPENING', recentThinking: 'A recent read.', connectionContext: CONTEXT.connectionContext, nodeContent: CONTEXT.nodeContent })
    const app1 = buildSystemBlocks({ role: 'ROLE', cadence: 'FOLLOWUP', connectionContext: CONTEXT.connectionContext, nodeContent: CONTEXT.nodeContent })
    expect(sent(deps, 0).system.slice(0, 2).map((b) => b.text)).toEqual([app0[0], app0[1]])
    expect(sent(deps, 1).system.slice(0, 2).map((b) => b.text)).toEqual([app1[0], app1[1]])
    expect(sent(deps, 0).messages).toEqual(OPENER)
  })

  it('opens from the edge: its stored embedding is the query, with the exclusions and live ids', async () => {
    const { app, deps, lines } = build()
    // No messages at all and a client "Begin." are the same opener.
    for (const messages of [[], OPENER, [{ role: 'system', content: 'agent prompt' }]]) {
      expect((await post(app, messages)).statusCode).toBe(200)
    }
    expect(deps.embedQuery).not.toHaveBeenCalled()
    expect(deps.matchNodes).toHaveBeenCalledTimes(3)
    expect(deps.matchNodes.mock.calls[0]?.[0]).toEqual({
      queryVector: [0.6, 0.8],
      boardId: CLAIMS.boardId,
      cap: retrieval.NODE_K,
      excludedNodeIds: ['7', '3'],
      liveNodeIds: ['7', '3', '9'],
    })
    // A restarted opener is the same request again: the same RELATED MATERIAL, nothing "already surfaced".
    for (const call of [0, 1, 2]) {
      expect(sent(deps, call).system[2]?.text).toContain('RELATED MATERIAL')
      expect(sent(deps, call).system[2]?.text).toContain('A post about courage.')
      expect(sent(deps, call).system[2]?.text).not.toContain('SURFACED THIS SESSION')
    }
    expect(lines.filter((l) => l.event === 'custom_llm.turn').map((l) => [l.turn, l.opening, l.openerQuery])).toEqual([[0, true, true], [0, true, true], [0, true, true]])
  })

  it('carries what the opener surfaced, nodes and deposits, into the first turn', async () => {
    const { app, deps } = build()
    await post(app, OPENER)
    await post(app, TURN1)
    const volatile = sent(deps, 1).system[2]?.text ?? ''
    expect(volatile).toContain('SURFACED THIS SESSION')
    expect(volatile).toContain('A post about courage.')
    expect(volatile).toContain('They kept circling back to restraint.')
    // The opener's node is not offered as new again.
    expect(volatile).not.toContain('RELATED MATERIAL')
    // The edge vector is not a user utterance: the first follow-up query is not blended with it.
    expect(deps.matchNodes.mock.calls[1]?.[0].queryVector).toEqual([1, 0])
  })

  it('does not hold the opener for the deposit corpus', async () => {
    const { app, deps } = build({ loadDeposits: vi.fn(() => new Promise<retrieval.DepositRow[]>(() => {})) })
    const res = await post(app, OPENER)
    expect(res.statusCode).toBe(200)
    expect(sent(deps).system[2]?.text).toContain('RELATED MATERIAL')
  })

  it('keeps one call\'s opener memory out of another call on the same board', async () => {
    const { app, deps } = build()
    await post(app, OPENER)
    const otherSession = { 'x-weave-session': live({ sessionId: OTHER_EDGE }) }
    await post(app, TURN1, { headers: otherSession })
    expect(sent(deps, 1).system[2]?.text).not.toContain('SURFACED THIS SESSION')
  })

  it('opens without retrieval when the edge has no embedding yet', async () => {
    const { app, deps, lines } = build({ loadContext: vi.fn(async () => ({ ...CONTEXT, edgeVector: null })) })
    expect((await post(app, OPENER)).statusCode).toBe(200)
    expect(deps.matchNodes).not.toHaveBeenCalled()
    expect(deps.loadDeposits).not.toHaveBeenCalled()
    expect(sent(deps).system).toHaveLength(2)
    expect(lines.find((l) => l.event === 'custom_llm.turn')).toMatchObject({ openerQuery: false })
  })
})

describe('POST /v1/chat/completions: the T1 line', () => {
  const t1 = (lines: Record<string, unknown>[]) => lines.filter((l) => l.event === 'custom_llm.request')

  it('logs what each request carried, by name and presence only', async () => {
    const { app, lines } = build()
    const token = live()
    await post(app, [{ role: 'system', content: `Agent prompt. ${T1_PROBE_VALUE}` }, ...TURN1], {
      headers: { 'x-weave-session': token, 'x-el-conversation': 'conv_secret_value_123' },
      body: { model: 'm', user_id: 'user-value-456', elevenlabs_extra_body: { weave_session: token, other: 'extra-value-789' } },
    })
    expect(t1(lines)).toHaveLength(1)
    expect(t1(lines)[0]).toMatchObject({
      turn: 1,
      opening: false,
      messages: 3,
      bodyKeys: ['elevenlabs_extra_body', 'messages', 'model', 'stream', 'user_id'],
      extraBodyKeys: ['other', 'weave_session'],
      sessionHeader: true,
      conversationHeader: true,
      probe: 'resolved',
      token: { header: 'valid', extra_body: 'valid', body: 'absent' },
      tokenRoute: 'header',
    })
    expect(t1(lines)[0]?.headerNames).toEqual(expect.arrayContaining(['x-el-conversation', 'x-weave-llm-key', 'x-weave-session']))
    // Never a value: not the token, the shared secret, a header value, a body value or the probe's text.
    const logged = JSON.stringify(lines)
    for (const value of [token, token.split('.')[2]!, KEY, 'conv_secret_value_123', 'user-value-456', 'extra-value-789', T1_PROBE_VALUE, 'Tell me more.']) {
      expect(logged).not.toContain(value)
    }
  })

  it('is written for a request that is then refused, so a failed route still shows', async () => {
    const { app, lines } = build()
    const res = await post(app, [{ role: 'system', content: 'Prompt with {{weave_probe}} unresolved' }], { headers: {}, body: { elevenlabs_extra_body: {} } })
    expect(res.statusCode).toBe(401)
    expect(t1(lines)[0]).toMatchObject({
      turn: 0,
      opening: true,
      extraBodyKeys: [],
      sessionHeader: false,
      conversationHeader: false,
      probe: 'unresolved',
      token: { header: 'absent', extra_body: 'absent', body: 'absent' },
      tokenRoute: null,
    })
  })

  it('says so when the secret is not configured, and when there is no probe or extra body', async () => {
    const { app, lines } = build({ getEnv: () => ({ pipeline: 'agents', key: KEY }) })
    expect((await post(app, OPENER)).statusCode).toBe(500)
    expect(t1(lines)[0]).toMatchObject({ token: 'no_secret', tokenRoute: null, probe: 'absent', extraBodyKeys: null })
  })

  it('is not written for a request without the shared secret', async () => {
    const { app, lines } = build()
    await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { 'x-weave-session': live() }, payload: { messages: OPENER } })
    expect(t1(lines)).toHaveLength(0)
  })
})
