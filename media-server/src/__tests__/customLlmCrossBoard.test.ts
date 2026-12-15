import Fastify from 'fastify'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryStore, loadUserNodes, supabaseSessionReads } from '../customLlm/deps'
import {
  CROSS_BOARD_FLOOR,
  CROSS_BOARD_FRAMING,
  CROSS_BOARD_K,
  EMPTY_MEMORY,
  crossBoardK,
  crossBoardKey,
  formatBullet,
  formatCrossBoardBullet,
  maxCosine,
  planTurn,
  rankCrossBoard,
  type CrossBoardRow,
  type DepositRow,
  type NodeRow,
  type TurnMemory,
  type UserNodeRow,
} from '../customLlm/retrieval'
import { memoryKey, registerCustomLlmRoute, type CustomLlmDeps } from '../customLlm/route'
import type { SessionContext } from '../customLlm/sessionContext'
import { signSessionToken, type SessionClaims } from '../customLlm/sessionToken'

// The cross-board band: cards of the user's other boards in a turn's working
// memory. Client node ids are per-board counters, so every board has a "2".

const BOARD = '11111111-2222-4333-8444-555555555555'
const ART = '22222222-3333-4444-8555-666666666666'
const TECH = '33333333-4444-4555-8666-777777777777'
const KEY = 'test-llm-key'
const SECRET = 'test-session-secret-0123456789abcdef'
const CLAIMS: SessionClaims = {
  sessionId: 'aaaaaaaa-1111-4111-8111-111111111111',
  userId: 'bbbbbbbb-2222-4222-8222-222222222222',
  boardId: BOARD,
  edgeId: 'cccccccc-3333-4333-8333-333333333333',
  expiresAt: Math.floor(Date.now() / 1000) + 600,
}
const TOKEN = signSessionToken(CLAIMS, SECRET)

const BOARD_NAMES: Record<string, string> = { [BOARD]: 'Absurdity', [ART]: 'Philosophy and Art', [TECH]: 'Tech and Business' }
const card = (boardId: string, nodeId: string, content: string, embedding: number[]): UserNodeRow => ({
  boardId,
  nodeId,
  boardName: BOARD_NAMES[boardId] ?? 'Unnamed',
  content,
  embedding,
})
/** A unit vector whose cosine against the query [1, 0] is `similarity`. */
const at = (similarity: number) => [similarity, Math.sqrt(1 - similarity * similarity)]
const QUERY = [1, 0]

const HERE_2 = card(BOARD, '2', 'A card on the current board about absurd heroes.', at(0.95))
const ART_2 = card(ART, '2', 'Camus on Sisyphus and the dignity of the repeated task.', at(0.9))
const TECH_2 = card(TECH, '2', 'A founder memo on doing unscalable things by hand.', at(0.8))
const ART_7 = card(ART, '7', 'A painting of a figure pushing against a wall of weather.', at(0.7))
const TECH_9 = card(TECH, '9', 'Quarterly pricing notes with no bearing on anything here.', at(0.59))
const CORPUS = [HERE_2, ART_2, TECH_2, ART_7, TECH_9]

describe('crossBoardK', () => {
  it('is the default unless CROSS_BOARD_NODE_K is a whole number of zero or more', () => {
    expect(CROSS_BOARD_K).toBe(2)
    expect(CROSS_BOARD_FLOOR).toBe(0.6)
    for (const raw of [undefined, '', '  ', 'x', '-1', '1.5', 'NaN']) expect(crossBoardK(raw), String(raw)).toBe(CROSS_BOARD_K)
    expect(crossBoardK('0')).toBe(0)
    expect(crossBoardK('3')).toBe(3)
  })
})

describe('rankCrossBoard', () => {
  it('leaves the current board out and ranks the rest by cosine under composite keys', () => {
    const ranked = rankCrossBoard(CORPUS, QUERY, BOARD)
    expect(ranked.map((r) => r.key)).toEqual([`${ART}:2`, `${TECH}:2`, `${ART}:7`, `${TECH}:9`])
    expect(ranked.map((r) => r.boardName)).toEqual(['Philosophy and Art', 'Tech and Business', 'Philosophy and Art', 'Tech and Business'])
    expect(ranked.map((r) => Number(r.similarity.toFixed(2)))).toEqual([0.9, 0.8, 0.7, 0.59])
    expect(crossBoardKey(ART, '2')).toBe(`${ART}:2`)
  })

  it('leaves the current board out whatever the case of its id', () => {
    expect(rankCrossBoard(CORPUS, QUERY, BOARD.toUpperCase()).some((r) => r.key.startsWith(BOARD))).toBe(false)
  })

  it('gives the same node id on two boards two keys', () => {
    const keys = rankCrossBoard(CORPUS, QUERY, BOARD).map((r) => r.key)
    expect(keys.filter((k) => k.endsWith(':2'))).toEqual([`${ART}:2`, `${TECH}:2`])
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('drops a card whose text is on the current board, and the second copy of one saved to two other boards', () => {
    const copyOfHere = card(ART, '3', `  ${HERE_2.content} `, at(0.99))
    const copyOfArt = card(TECH, '4', ART_2.content, ART_2.embedding)
    const ranked = rankCrossBoard([...CORPUS, copyOfHere, copyOfArt], QUERY, BOARD)
    expect(ranked.map((r) => r.key)).toEqual([`${ART}:2`, `${TECH}:2`, `${ART}:7`, `${TECH}:9`])
  })

  it('ranks a card whose embedding does not fit the query last, below any floor', () => {
    const ranked = rankCrossBoard([ART_2, card(TECH, '5', 'An embedding of another size entirely.', [1, 0, 0])], QUERY, BOARD)
    expect(ranked.at(-1)).toMatchObject({ key: `${TECH}:5`, similarity: -1 })
  })
})

describe('planTurn with the cross-board band', () => {
  const NODES: NodeRow[] = [{ ref_id: '2', content: HERE_2.content, similarity: 0.8 }]
  const DEPOSITS: DepositRow[] = [{ id: 'd1', body: 'They kept circling back to restraint as a form of nerve.', embedding: [1, 0] }]
  const ranked = rankCrossBoard(CORPUS, QUERY, BOARD)

  it('renders the picks inside RELATED MATERIAL on their own lines, each behind its board name', () => {
    const plan = planTurn(EMPTY_MEMORY, NODES, DEPOSITS, QUERY, ranked)
    const [, related] = plan.volatile.split('RELATED MATERIAL')
    expect(related).toContain(
      `\n${formatBullet(HERE_2.content)}\n\n${CROSS_BOARD_FRAMING}\n- [Philosophy and Art] ${ART_2.content}\n- [Tech and Business] ${TECH_2.content}`,
    )
    expect(plan.volatile.match(/RELATED MATERIAL/g)).toHaveLength(1)
    expect(CROSS_BOARD_FRAMING).toMatch(/other boards/)
    expect(CROSS_BOARD_FRAMING).toMatch(/name the board/)
  })

  it('holds the floor and k', () => {
    const plan = planTurn(EMPTY_MEMORY, [], [], QUERY, ranked)
    // Four rows ranked, three at or above 0.6, two surfaced.
    expect(plan.crossBoard).toMatchObject({ returned: 4, aboveFloor: 3 })
    expect(plan.crossBoard.surfaced.map((r) => r.key)).toEqual([`${ART}:2`, `${TECH}:2`])
    expect(plan.volatile).not.toContain(ART_7.content)
    expect(plan.volatile).not.toContain(TECH_9.content)
    // A wider k still stops at the floor; a row exactly on it is in.
    expect(planTurn(EMPTY_MEMORY, [], [], QUERY, ranked, 10).crossBoard.surfaced.map((r) => r.key)).toEqual([`${ART}:2`, `${TECH}:2`, `${ART}:7`])
    const onFloor: CrossBoardRow = { key: `${ART}:8`, boardName: 'Philosophy and Art', content: 'Exactly on the floor.', embedding: [1, 0], similarity: CROSS_BOARD_FLOOR }
    expect(planTurn(EMPTY_MEMORY, [], [], QUERY, [onFloor]).crossBoard.surfaced).toHaveLength(1)
    expect(planTurn(EMPTY_MEMORY, [], [], QUERY, [{ ...onFloor, similarity: CROSS_BOARD_FLOOR - 0.001 }]).volatile).toBe('')
  })

  it('surfaces with no board node beside it: the section has the framing and the band only', () => {
    const plan = planTurn(EMPTY_MEMORY, [], [], QUERY, ranked)
    expect(plan.volatile).toContain(`\n\n${CROSS_BOARD_FRAMING}\n- [Philosophy and Art]`)
    expect(plan.volatile).not.toContain('Things you saved that relate to this edge:')
    expect(plan.counts.relatedNodes).toBe(0)
  })

  it('keeps the same id on this board and on two others apart in memory and in the seen set', () => {
    const first = planTurn(EMPTY_MEMORY, NODES, [], QUERY, ranked)
    expect(first.next.seenNodes).toEqual(['2', `${ART}:2`, `${TECH}:2`])
    expect(first.next.bulletNodes).toEqual(['2', `${ART}:2`, `${TECH}:2`])
    expect(first.next.bullets).toEqual([
      formatBullet(HERE_2.content),
      `- [Philosophy and Art] ${ART_2.content}`,
      `- [Tech and Business] ${TECH_2.content}`,
    ])
    // This board's "2" being seen does not hold another board's "2" back, nor the other way round.
    const onlyHere = planTurn({ ...EMPTY_MEMORY, seenNodes: ['2'] }, NODES, [], QUERY, ranked)
    expect(onlyHere.counts.relatedNodes).toBe(0)
    expect(onlyHere.crossBoard.surfaced.map((r) => r.key)).toEqual([`${ART}:2`, `${TECH}:2`])
    const onlyArt = planTurn({ ...EMPTY_MEMORY, seenNodes: [`${ART}:2`] }, NODES, [], QUERY, ranked)
    expect(onlyArt.counts.relatedNodes).toBe(1)
    expect(onlyArt.crossBoard.surfaced.map((r) => r.key)).toEqual([`${TECH}:2`, `${ART}:7`])
  })

  it('moves a surfaced card to SURFACED THIS SESSION with its board name, and lets the next ones in', () => {
    const first = planTurn(EMPTY_MEMORY, NODES, DEPOSITS, QUERY, ranked)
    const second = planTurn(first.next, NODES, DEPOSITS, QUERY, ranked)
    const [related, surfaced] = second.volatile.split('SURFACED THIS SESSION')
    expect(surfaced).toContain(`- [Philosophy and Art] ${ART_2.content}`)
    expect(surfaced).toContain(`- [Tech and Business] ${TECH_2.content}`)
    // k counts new cards only: the third card above the floor takes the turn.
    expect(related).toContain(`- [Philosophy and Art] ${ART_7.content}`)
    expect(related).not.toContain(ART_2.content)
    expect(second.crossBoard).toMatchObject({ returned: 4, aboveFloor: 3 })
    expect(second.crossBoard.surfaced.map((r) => r.key)).toEqual([`${ART}:7`])
    // A third turn has nothing new: no RELATED MATERIAL at all.
    const third = planTurn(second.next, NODES, DEPOSITS, QUERY, ranked)
    expect(third.volatile).not.toContain('RELATED MATERIAL')
    expect(third.crossBoard.surfaced).toEqual([])
    expect(third.next.bullets).toEqual(second.next.bullets)
  })

  it('is byte-identical to a turn without the band at K = 0 and with no rows', () => {
    const without = planTurn(EMPTY_MEMORY, NODES, DEPOSITS, QUERY)
    for (const plan of [planTurn(EMPTY_MEMORY, NODES, DEPOSITS, QUERY, ranked, 0), planTurn(EMPTY_MEMORY, NODES, DEPOSITS, QUERY, [], 2)]) {
      expect(plan.volatile).toBe(without.volatile)
      expect(plan.next).toEqual(without.next)
      expect(plan.counts).toEqual(without.counts)
      expect(plan.crossBoard.surfaced).toEqual([])
    }
    // The same on a later turn, where memory renders too.
    const later = planTurn(without.next, NODES, DEPOSITS, QUERY)
    expect(planTurn(without.next, NODES, DEPOSITS, QUERY, ranked, 0).volatile).toBe(later.volatile)
  })

  it('keeps a board name on one line and falls back when it is empty', () => {
    expect(formatCrossBoardBullet({ boardName: ' Two\nlines ', content: 'Body.' })).toBe('- [Two lines] Body.')
    expect(formatCrossBoardBullet({ boardName: '  ', content: 'Body.' })).toBe('- [another board] Body.')
  })

  describe('a cross-board card whose bullet the cap dropped', () => {
    // Bullets of about 600 characters: thirteen fit under the cap and a fourteenth pushes the oldest out.
    const wide = (id: string): NodeRow => ({ ref_id: id, content: `${id} ${'x'.repeat(598 - id.length - 1)}`, similarity: 0.9 })
    const deposit = (id: string): DepositRow => ({ id, body: `${id} ${'y'.repeat(598 - id.length - 1)}`, embedding: [1] })
    const old: CrossBoardRow = { key: `${ART}:2`, boardName: 'B', content: `old ${'z'.repeat(590)}`, embedding: [1, 0], similarity: 0.9 }
    const oldBullet = formatCrossBoardBullet(old)
    const crowd = ['a', 'b', 'c', 'd', 'e', 'f'].map(wide)
    const fillers = ['f0', 'f1', 'f2', 'f3', 'f4', 'f5'].map(deposit)
    const afterDrop = () => {
      const first = planTurn(EMPTY_MEMORY, [], [], [1], [old])
      const full = planTurn(first.next, crowd, fillers, [1], [old])
      return { first, full, dropped: planTurn(full.next, [], [deposit('last')], [1], []) }
    }

    it('leaves the seen set with its bullet and is counted as dropped', () => {
      const { first, full, dropped } = afterDrop()
      expect(first.next.seenNodes).toEqual([old.key])
      expect(full.next.bullets).toHaveLength(13)
      expect(full.next.bullets[0]).toBe(oldBullet)
      expect(full.crossBoard).toMatchObject({ returned: 1, aboveFloor: 1, surfaced: [] })
      expect(dropped.next.bullets).not.toContain(oldBullet)
      expect(dropped.next.seenNodes).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
      expect(dropped.counts.nodesDropped).toBe(1)
      expect(dropped.next.bulletNodes).toHaveLength(dropped.next.bullets.length)
    })

    it('surfaces again on a later turn where it clears the floor, and stays out below it', () => {
      const { dropped } = afterDrop()
      const again = planTurn(dropped.next, [], [], [1], [old])
      expect(again.volatile.split('SURFACED THIS SESSION')[0]).toContain(oldBullet)
      expect(again.crossBoard.surfaced.map((r) => r.key)).toEqual([old.key])
      expect(again.next.seenNodes).toContain(old.key)
      const below = planTurn(dropped.next, [], [], [1], [{ ...old, similarity: CROSS_BOARD_FLOOR - 0.01 }])
      expect(below.volatile).not.toContain('RELATED MATERIAL')
      expect(below.next.seenNodes).not.toContain(old.key)
    })

    it('counts toward the same 8,000-character cap as every other bullet', () => {
      const { full, dropped } = afterDrop()
      for (const plan of [full, dropped]) expect(plan.next.bullets.reduce((n, b) => n + b.length, 0)).toBeLessThanOrEqual(8000)
    })
  })
})

describe('maxCosine', () => {
  it('is the closest pair, and null when either side is empty', () => {
    expect(maxCosine([{ embedding: [1, 0] }, { embedding: [0, 1] }], [{ embedding: at(0.5) }, { embedding: at(0.25) }])).toBeCloseTo(Math.sqrt(1 - 0.25 * 0.25))
    expect(maxCosine([], [{ embedding: [1, 0] }])).toBeNull()
    expect(maxCosine([{ embedding: [1, 0] }], [])).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The corpus read.

type Op = { table: string; columns?: string; filters: [string, string, unknown][] }

function fakeClient(tables: Record<string, { data?: unknown; error?: { message: string } }>) {
  const ops: Op[] = []
  const client = {
    from(table: string) {
      const op: Op = { table, filters: [] }
      ops.push(op)
      const result = { data: tables[table]?.data ?? null, error: tables[table]?.error ?? null }
      const filter = (name: string) => (col: string, ...rest: unknown[]) => (op.filters.push([name, col, rest.length === 1 ? rest[0] : rest]), query)
      const query = {
        select: (columns: string) => ((op.columns = columns), query),
        eq: filter('eq'),
        is: filter('is'),
        not: filter('not'),
        in: filter('in'),
        then: (resolve: (r: typeof result) => unknown) => resolve(result),
      }
      return query
    },
  }
  return { client: client as unknown as SupabaseClient, ops }
}

const NODE_TABLES = {
  boards: { data: [{ id: BOARD, name: 'Absurdity' }, { id: ART, name: 'Philosophy and Art' }] },
  weave_embeddings: {
    data: [
      { board_id: BOARD, node_id: '2', content_summary: 'A card on the current board about absurd heroes.', embedding: '[0.1,0.2]' },
      { board_id: ART, node_id: '2', content_summary: '  Camus on Sisyphus and the repeated task.  ', embedding: [0.3, 0.4] },
      { board_id: ART.toUpperCase(), node_id: '3', content_summary: 'Stored with an upper-case board id.', embedding: '[0.5,0.6]' },
      { board_id: ART, node_id: '4', content_summary: '   nineteen chars....   ', embedding: '[0.1,0.2]' },
      { board_id: ART, node_id: '5', content_summary: null, embedding: '[0.1,0.2]' },
      { board_id: ART, node_id: '6', content_summary: 'A summary long enough but no vector.', embedding: 'nope' },
      { board_id: TECH, node_id: '2', content_summary: 'On a board this user no longer has.', embedding: '[0.1,0.2]' },
      { board_id: ART, node_id: null, content_summary: 'A row with no node id at all here.', embedding: '[0.1,0.2]' },
    ],
  },
}

describe('the per-session node read', () => {
  it("filters both reads by the token's user and asks only for live, embedded rows on the user's boards", async () => {
    const { client, ops } = fakeClient(NODE_TABLES)
    await loadUserNodes(client, CLAIMS.userId)
    expect(ops).toEqual([
      { table: 'boards', columns: 'id, name', filters: [['eq', 'user_id', CLAIMS.userId]] },
      {
        table: 'weave_embeddings',
        columns: 'board_id, node_id, content_summary, embedding',
        filters: [
          ['eq', 'user_id', CLAIMS.userId],
          ['is', 'archived_at', null],
          ['not', 'embedding', ['is', null]],
          ['in', 'board_id', [BOARD, ART]],
        ],
      },
    ])
  })

  it('returns board, node, board name, trimmed content and embedding, and drops what cannot surface', async () => {
    const { client } = fakeClient(NODE_TABLES)
    expect(await loadUserNodes(client, CLAIMS.userId)).toEqual([
      { boardId: BOARD, nodeId: '2', boardName: 'Absurdity', content: 'A card on the current board about absurd heroes.', embedding: [0.1, 0.2] },
      { boardId: ART, nodeId: '2', boardName: 'Philosophy and Art', content: 'Camus on Sisyphus and the repeated task.', embedding: [0.3, 0.4] },
      { boardId: ART, nodeId: '3', boardName: 'Philosophy and Art', content: 'Stored with an upper-case board id.', embedding: [0.5, 0.6] },
    ])
  })

  it('reads no embeddings for a user with no boards', async () => {
    const { client, ops } = fakeClient({ boards: { data: [] }, weave_embeddings: NODE_TABLES.weave_embeddings })
    expect(await loadUserNodes(client, CLAIMS.userId)).toEqual([])
    expect(ops.map((o) => o.table)).toEqual(['boards'])
  })

  it('loads once per voice session, again for another session, and does not cache a failure', async () => {
    const { client, ops } = fakeClient(NODE_TABLES)
    const { loadNodes } = supabaseSessionReads(client)
    expect(await loadNodes(CLAIMS)).toHaveLength(3)
    await loadNodes(CLAIMS)
    expect(ops).toHaveLength(2)
    await loadNodes({ ...CLAIMS, sessionId: 'dddddddd-4444-4444-8444-444444444444' })
    expect(ops).toHaveLength(4)

    const broken = fakeClient({ boards: NODE_TABLES.boards, weave_embeddings: { error: { message: 'boom' } } })
    const reads = supabaseSessionReads(broken.client)
    await expect(reads.loadNodes(CLAIMS)).rejects.toThrow('weave_embeddings: boom')
    await expect(reads.loadNodes(CLAIMS)).rejects.toThrow('weave_embeddings: boom')
    expect(broken.ops).toHaveLength(4)
  })

  it('keeps at most ten corpora', async () => {
    const { client, ops } = fakeClient(NODE_TABLES)
    const { loadNodes } = supabaseSessionReads(client)
    const session = (i: number) => ({ ...CLAIMS, sessionId: `session-${String(i)}` })
    for (let i = 0; i < 11; i++) await loadNodes(session(i))
    expect(ops).toHaveLength(22)
    // The newest ten are still held; the first was pushed out and loads again.
    await loadNodes(session(10))
    expect(ops).toHaveLength(22)
    await loadNodes(session(0))
    expect(ops).toHaveLength(24)
  })
})

// ---------------------------------------------------------------------------
// The endpoint.

const CONTEXT: SessionContext = {
  connectionContext: 'Restraint — both treat holding back as nerve.',
  nodeContent: 'Node 1 (text): A\nA body\n\nNode 2 (text): B\nB body',
  recentThinking: null,
  excludedNodeIds: ['1'],
  liveNodeIds: ['1', '2'],
  edgeVector: null,
}
const NODES: NodeRow[] = [{ ref_id: '2', content: HERE_2.content, similarity: 0.8 }]
const DEPOSITS: DepositRow[] = [
  { id: 'd1', body: 'They kept circling back to restraint as a form of nerve.', embedding: at(0.5) },
  { id: 'd2', body: 'An unrelated deposit.', embedding: [0, 1] },
]

const sseEvent = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`
const anthropicBody = () =>
  new Response(
    [
      { type: 'message_start', message: { usage: { input_tokens: 12 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]
      .map(sseEvent)
      .join(''),
  )

function build(overrides: Partial<CustomLlmDeps> = {}, env: Partial<ReturnType<CustomLlmDeps['getEnv']>> = {}) {
  const lines: Record<string, unknown>[] = []
  const deps = {
    getEnv: () => ({ pipeline: 'agents', key: KEY, sessionSecret: SECRET, ...env }),
    prompts: { role: 'ROLE', cadenceOpening: 'OPENING', cadenceFollowup: 'FOLLOWUP' },
    embedQuery: vi.fn(async () => QUERY),
    matchNodes: vi.fn(async () => NODES),
    loadContext: vi.fn(async () => CONTEXT),
    loadDeposits: vi.fn(async () => DEPOSITS),
    loadNodes: vi.fn(async () => CORPUS),
    callAnthropic: vi.fn(async () => anthropicBody()),
    memory: createMemoryStore(),
    ...overrides,
  } satisfies CustomLlmDeps
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
  registerCustomLlmRoute(app, deps)
  const turnLine = () => lines.filter((l) => l.event === 'custom_llm.turn').at(-1)
  return { app, deps, turnLine }
}

const post = (app: ReturnType<typeof Fastify>, messages: unknown) =>
  app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-weave-session': TOKEN, 'x-weave-llm-key': KEY },
    payload: { messages, stream: true },
  })

type Sent = { system: { text: string }[]; messages: unknown[] }
const sent = (deps: { callAnthropic: ReturnType<typeof vi.fn> }, call = 0) => deps.callAnthropic.mock.calls[call]?.[0] as Sent
const TURN_1 = [{ role: 'assistant', content: 'Opening.' }, { role: 'user', content: 'What about the repeated task?' }]

describe('POST /v1/chat/completions with the cross-board band', () => {
  it('surfaces cards of other boards beside the board band, ranked against the same query vector', async () => {
    const { app, deps } = build()
    expect((await post(app, TURN_1)).statusCode).toBe(200)
    expect(deps.loadNodes).toHaveBeenCalledExactlyOnceWith(CLAIMS)
    const volatile = sent(deps).system[2]?.text ?? ''
    expect(volatile).toContain(
      `${formatBullet(HERE_2.content)}\n\n${CROSS_BOARD_FRAMING}\n- [Philosophy and Art] ${ART_2.content}\n- [Tech and Business] ${TECH_2.content}`,
    )
    expect(volatile).not.toContain(ART_7.content)
    // The current board's cards reach the prompt through match_retrieval_context only.
    expect(volatile).not.toContain('[Absurdity]')
    const memory = deps.memory.get(memoryKey(CLAIMS.sessionId, ['What about the repeated task?'])) as TurnMemory
    expect(memory.seenNodes).toEqual(['2', `${ART}:2`, `${TECH}:2`])
  })

  it('logs the band on the turn line, with the closest surfaced card to the top deposits', async () => {
    const { app, turnLine } = build()
    await post(app, TURN_1)
    const turn = turnLine()
    expect(turn).toMatchObject({ crossBoardReturned: 4, crossBoardAboveFloor: 3, crossBoardSurfaced: 2, relatedNodes: 1, retrievalFailures: [] })
    expect(turn?.crossBoardMs).toEqual(expect.any(Number))
    // ART_2 sits at 0.9 to the query and d1 at 0.5, both in the same half-plane: the closest surfaced pair.
    expect(turn?.crossBoardDepositCosine).toBeCloseTo(maxCosine([ART_2, TECH_2], DEPOSITS) as number)
    expect(turn?.crossBoardDepositCosine as number).toBeGreaterThan(0.8)
  })

  it('logs which cards surfaced, how close each was, and the best card of the turn', async () => {
    const { app, turnLine } = build()
    await post(app, TURN_1)
    expect(turnLine()).toMatchObject({
      crossBoardKeys: [`${ART}:2`, `${TECH}:2`],
      crossBoardSimilarities: [0.9, 0.8],
      crossBoardTopSimilarity: 0.9,
    })
    // Next turn the two best are in memory: the pick is the third card, and the top figure shows how far below the best it sits.
    await post(app, [...TURN_1, { role: 'assistant', content: 'Reply.' }, { role: 'user', content: 'Go on.' }])
    expect(turnLine()).toMatchObject({ crossBoardKeys: [`${ART}:7`], crossBoardSimilarities: [0.7], crossBoardTopSimilarity: 0.9 })
    // Ids and numbers only: no card text and no board name reaches the log.
    const logged = JSON.stringify(turnLine())
    for (const text of [ART_2.content, ART_7.content, 'Philosophy and Art']) expect(logged).not.toContain(text)
  })

  it('logs an empty list and no top figure when the band did not run', async () => {
    const off = build({}, { crossBoardK: '0' })
    await post(off.app, TURN_1)
    expect(off.turnLine()).toMatchObject({ crossBoardKeys: [], crossBoardSimilarities: [], crossBoardTopSimilarity: null })
    // Nothing above the floor: nothing surfaced, and the top figure still says how close the best card came.
    const far = build({ loadNodes: vi.fn(async () => [HERE_2, TECH_9]) })
    await post(far.app, TURN_1)
    expect(far.turnLine()).toMatchObject({ crossBoardKeys: [], crossBoardSimilarities: [], crossBoardTopSimilarity: 0.59, crossBoardSurfaced: 0 })
  })

  it('carries a surfaced card into the next turn under its composite key', async () => {
    const { app, deps, turnLine } = build()
    await post(app, TURN_1)
    await post(app, [...TURN_1, { role: 'assistant', content: 'Reply.' }, { role: 'user', content: 'Go on.' }])
    const [related, surfaced] = (sent(deps, 1).system[2]?.text ?? '').split('SURFACED THIS SESSION')
    expect(surfaced).toContain(`- [Philosophy and Art] ${ART_2.content}`)
    expect(related).toContain(`- [Philosophy and Art] ${ART_7.content}`)
    expect(related).not.toContain(ART_2.content)
    expect(turnLine()).toMatchObject({ crossBoardReturned: 4, crossBoardAboveFloor: 3, crossBoardSurfaced: 1 })
    // One corpus per session however many turns: the dep is asked each turn and is expected to cache.
    expect(deps.loadNodes).toHaveBeenCalledTimes(2)
  })

  it('leaves the request byte-identical at CROSS_BOARD_NODE_K=0 and does not load the corpus', async () => {
    const off = build({}, { crossBoardK: '0' })
    const without = build({ loadNodes: undefined })
    for (const { app } of [off, without]) {
      await post(app, [])
      await post(app, TURN_1)
    }
    expect(off.deps.loadNodes).not.toHaveBeenCalled()
    for (const call of [0, 1]) expect(JSON.stringify(sent(off.deps, call))).toBe(JSON.stringify(sent(without.deps, call)))
    expect(sent(off.deps, 1).system[2]?.text).toContain('RELATED MATERIAL')
    expect(sent(off.deps, 1).system[2]?.text).not.toContain(CROSS_BOARD_FRAMING)
    expect(off.turnLine()).toMatchObject({ crossBoardReturned: 0, crossBoardAboveFloor: 0, crossBoardSurfaced: 0, crossBoardMs: null, crossBoardDepositCosine: null })
  })

  it('honours a wider CROSS_BOARD_NODE_K, still under the floor', async () => {
    const { app, turnLine } = build({}, { crossBoardK: '5' })
    await post(app, TURN_1)
    expect(turnLine()).toMatchObject({ crossBoardAboveFloor: 3, crossBoardSurfaced: 3 })
  })

  it('skips the band on the opener but starts the load', async () => {
    const { app, deps, turnLine } = build({ loadContext: vi.fn(async () => ({ ...CONTEXT, edgeVector: QUERY })) })
    expect((await post(app, [{ role: 'system', content: 'ctx' }])).statusCode).toBe(200)
    expect(deps.loadNodes).toHaveBeenCalledExactlyOnceWith(CLAIMS)
    const volatile = sent(deps).system[2]?.text ?? ''
    expect(volatile).toContain(formatBullet(HERE_2.content))
    expect(volatile).not.toContain(CROSS_BOARD_FRAMING)
    expect(turnLine()).toMatchObject({ crossBoardSurfaced: 0, crossBoardMs: null })
    // With no edge embedding the opener has no retrieval at all, and still warms the corpus.
    const bare = build()
    await post(bare.app, [])
    expect(bare.deps.loadNodes).toHaveBeenCalledOnce()
    expect(sent(bare.deps).system).toHaveLength(2)
  })

  it('answers with the board band alone when the corpus read fails, on the opener too', async () => {
    const { app, deps, turnLine } = build({ loadNodes: vi.fn(async () => Promise.reject(new Error('embeddings down'))) })
    expect((await post(app, [])).statusCode).toBe(200)
    expect((await post(app, TURN_1)).statusCode).toBe(200)
    const volatile = sent(deps, 1).system[2]?.text ?? ''
    expect(volatile).toContain(formatBullet(HERE_2.content))
    expect(volatile).not.toContain(CROSS_BOARD_FRAMING)
    expect(turnLine()).toMatchObject({ crossBoardReturned: 0, crossBoardSurfaced: 0, relatedNodes: 1, retrievalFailures: ['crossBoard: embeddings down'] })
  })

  it('gives up on a slow corpus at the retrieval timeout and keeps the board band', async () => {
    const { app, deps, turnLine } = build({ loadNodes: vi.fn(() => new Promise<UserNodeRow[]>(() => {})), retrievalTimeoutMs: 30 })
    const startedAt = Date.now()
    expect((await post(app, TURN_1)).statusCode).toBe(200)
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(sent(deps).system[2]?.text).toContain(formatBullet(HERE_2.content))
    expect(sent(deps).system[2]?.text).not.toContain(CROSS_BOARD_FRAMING)
    expect(turnLine()?.retrievalFailures).toEqual([expect.stringMatching(/^crossBoard: /)])
    expect(turnLine()).toMatchObject({ crossBoardSurfaced: 0, relatedNodes: 1 })
  })

  it('does not rank a corpus when the embedding failed', async () => {
    const { app, deps, turnLine } = build({ embedQuery: vi.fn(async () => Promise.reject(new Error('gemini down'))) })
    expect((await post(app, TURN_1)).statusCode).toBe(200)
    expect(sent(deps).system).toHaveLength(2)
    expect(turnLine()).toMatchObject({ crossBoardReturned: 0, crossBoardMs: null })
  })
})
