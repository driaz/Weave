import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { WORKING_MEMORY_TABLE, createMemoryStore, supabaseMemoryStore } from '../customLlm/deps'
import { BLEND_CURRENT, BLEND_PRIOR, EMPTY_MEMORY, parseTurnMemory, type NodeRow, type TurnMemory } from '../customLlm/retrieval'
import { memoryKey, registerCustomLlmRoute, type CustomLlmDeps, type SharedMemoryStore } from '../customLlm/route'
import type { SessionContext } from '../customLlm/sessionContext'
import { signSessionToken } from '../customLlm/sessionToken'

// Working memory that both Fly machines reach (migration 046): the table's
// store, and what the endpoint reads from it and writes to it.

const SECRET = 'test-session-secret-0123456789abcdef'
const KEY = 'test-llm-key'
const SESSION = 'aaaaaaaa-1111-4111-8111-111111111111'
const TOKEN = signSessionToken(
  {
    sessionId: SESSION,
    userId: 'bbbbbbbb-2222-4222-8222-222222222222',
    boardId: '11111111-2222-4333-8444-555555555555',
    edgeId: 'cccccccc-3333-4333-8333-333333333333',
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  },
  SECRET,
)
const MEMORY: TurnMemory = { bullets: ['- A post about courage.'], seenNodes: ['n1'], seenDeposits: ['d1'], lastUserVector: [0.25, 0.75] }

describe('parseTurnMemory', () => {
  it('returns a stored memory as it was written', () => {
    expect(parseTurnMemory(JSON.parse(JSON.stringify(MEMORY)))).toEqual(MEMORY)
    expect(parseTurnMemory({ ...MEMORY, lastUserVector: null })).toEqual({ ...MEMORY, lastUserVector: null })
    // The opener's memory has no user vector; a missing field reads as none.
    expect(parseTurnMemory({ bullets: [], seenNodes: [], seenDeposits: [] })).toEqual(EMPTY_MEMORY)
  })

  it('keeps the node of each bullet, and reads a list that does not line up as no nodes', () => {
    const two = { ...MEMORY, bullets: ['- A post about courage.', '- A deposit.'] }
    expect(parseTurnMemory({ ...two, bulletNodes: ['n1', null] })?.bulletNodes).toEqual(['n1', null])
    // A memory written before the field existed has none: its bullets are never traced to a node.
    expect(parseTurnMemory(two)?.bulletNodes).toBeUndefined()
    for (const bulletNodes of [['n1'], ['n1', 7], 'n1']) expect(parseTurnMemory({ ...two, bulletNodes })?.bulletNodes).toEqual([null, null])
  })

  it('refuses anything that is not a whole memory', () => {
    const broken: unknown[] = [
      null,
      undefined,
      'text',
      [],
      {},
      { ...MEMORY, bullets: 'one' },
      { ...MEMORY, bullets: [1] },
      { ...MEMORY, seenNodes: undefined },
      { ...MEMORY, seenDeposits: [null] },
      { ...MEMORY, lastUserVector: ['0.1'] },
      { ...MEMORY, lastUserVector: 'x' },
    ]
    for (const value of broken) expect(parseTurnMemory(value), JSON.stringify(value)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The table's store.

type Op = { table: string; op: string; columns?: string; row?: unknown; options?: unknown; filters: Record<string, unknown>; signal?: AbortSignal }

/** A PostgREST-shaped fake that records each operation and answers it from `answer`. */
function fakeClient(answer: (op: Op) => { data?: unknown; error?: { message: string } } = () => ({})) {
  const ops: Op[] = []
  const client = {
    from(table: string) {
      const op: Op = { table, op: '', filters: {} }
      ops.push(op)
      const settle = async () => ({ data: null, error: null, ...answer(op) })
      const builder = {
        select: (columns: string) => ((op.op = 'select'), (op.columns = columns), builder),
        upsert: (row: unknown, options: unknown) => ((op.op = 'upsert'), (op.row = row), (op.options = options), builder),
        delete: () => ((op.op = 'delete'), builder),
        eq: (col: string, val: unknown) => ((op.filters[col] = val), builder),
        lt: (col: string, val: unknown) => ((op.filters[`${col}<`] = val), builder),
        abortSignal: (signal: AbortSignal) => ((op.signal = signal), builder),
        maybeSingle: settle,
        then: (resolve: (r: unknown) => unknown, reject: (e: unknown) => unknown) => settle().then(resolve, reject),
      }
      return builder
    },
  }
  return { client: client as unknown as SupabaseClient, ops }
}

describe('supabaseMemoryStore', () => {
  const signal = new AbortController().signal

  it('reads one row by session and key, with the request’s signal', async () => {
    const { client, ops } = fakeClient(() => ({ data: { memory: MEMORY } }))
    expect(await supabaseMemoryStore(client).get(SESSION, 'k'.repeat(64), signal)).toEqual(MEMORY)
    expect(ops).toEqual([
      { table: WORKING_MEMORY_TABLE, op: 'select', columns: 'memory', filters: { session_id: SESSION, memory_key: 'k'.repeat(64) }, signal },
    ])
  })

  it('answers null for no row and for a row that is not a memory', async () => {
    expect(await supabaseMemoryStore(fakeClient().client).get(SESSION, 'k', signal)).toBeNull()
    expect(await supabaseMemoryStore(fakeClient(() => ({ data: { memory: { bullets: 'x' } } })).client).get(SESSION, 'k', signal)).toBeNull()
  })

  it('upserts on the session and key', async () => {
    const { client, ops } = fakeClient()
    await supabaseMemoryStore(client).put({ sessionId: SESSION, key: 'k', userTurn: 3, memory: MEMORY })
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({
      table: WORKING_MEMORY_TABLE,
      op: 'upsert',
      row: { session_id: SESSION, memory_key: 'k', user_turn: 3, memory: MEMORY },
      options: { onConflict: 'session_id,memory_key' },
    })
    // The column default only applies on insert: an overwrite has to say when.
    expect(Date.parse((ops[0]?.row as { updated_at: string }).updated_at)).toBeGreaterThan(Date.now() - 5000)
  })

  it('prunes only this session’s rows below the given turn', async () => {
    const { client, ops } = fakeClient()
    await supabaseMemoryStore(client).prune(SESSION, 4)
    expect(ops).toEqual([{ table: WORKING_MEMORY_TABLE, op: 'delete', filters: { session_id: SESSION, 'user_turn<': 4 } }])
  })

  it('throws on an error from any of the three', async () => {
    const store = supabaseMemoryStore(fakeClient(() => ({ error: { message: 'relation does not exist' } })).client)
    await expect(store.get(SESSION, 'k', signal)).rejects.toThrow('voice_working_memory: relation does not exist')
    await expect(store.put({ sessionId: SESSION, key: 'k', userTurn: 0, memory: MEMORY })).rejects.toThrow('voice_working_memory: relation')
    await expect(store.prune(SESSION, 1)).rejects.toThrow('voice_working_memory: relation')
  })
})

// ---------------------------------------------------------------------------
// The endpoint.

const NODE_A: NodeRow = { ref_id: 'n1', content: 'A post about courage.', similarity: 0.8 }
const NODE_B: NodeRow = { ref_id: 'n2', content: 'A note on restraint.', similarity: 0.7 }
const CONTEXT: SessionContext = {
  connectionContext: 'Restraint — Both hold back.',
  nodeContent: 'Node 1 (text): A\nA body',
  recentThinking: null,
  excludedNodeIds: [],
  liveNodeIds: null,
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

/** The table, as two machines would share it: rows by session and key, every call recorded. */
function sharedStore(overrides: Partial<SharedMemoryStore> = {}) {
  const rows = new Map<string, { userTurn: number; memory: TurnMemory }>()
  const store = {
    get: vi.fn(async (sessionId: string, key: string) => rows.get(`${sessionId}/${key}`)?.memory ?? null),
    put: vi.fn(async (row: { sessionId: string; key: string; userTurn: number; memory: TurnMemory }) => {
      rows.set(`${row.sessionId}/${row.key}`, { userTurn: row.userTurn, memory: row.memory })
    }),
    prune: vi.fn(async (sessionId: string, beforeTurn: number) => {
      for (const [id, row] of rows) if (id.startsWith(`${sessionId}/`) && row.userTurn < beforeTurn) rows.delete(id)
    }),
    ...overrides,
  }
  return { store, rows }
}

/** One Fly machine: its own process memory, and whatever shared store it is given. */
function machine(sharedMemory: SharedMemoryStore | undefined, overrides: Partial<CustomLlmDeps> = {}) {
  const lines: Record<string, unknown>[] = []
  const deps = {
    getEnv: () => ({ pipeline: 'agents', key: KEY, sessionSecret: SECRET }),
    prompts: { role: 'ROLE', cadenceOpening: 'OPENING', cadenceFollowup: 'FOLLOWUP' },
    embedQuery: vi.fn(async () => [1, 0]),
    matchNodes: vi.fn(async () => [NODE_A]),
    loadContext: vi.fn(async () => CONTEXT),
    loadDeposits: vi.fn(async () => []),
    callAnthropic: vi.fn(async () => anthropicReply()),
    memory: createMemoryStore(),
    sharedMemory,
    ...overrides,
  } satisfies CustomLlmDeps
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
  registerCustomLlmRoute(app, deps)
  const post = (messages: unknown) =>
    app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { 'x-weave-llm-key': KEY, 'x-weave-session': TOKEN }, payload: { messages, stream: true } })
  const system = (call = 0) =>
    ((deps.callAnthropic.mock.calls[call] as unknown[] | undefined)?.[0] as { system: { text: string }[] }).system.map((b) => b.text).join('')
  const turnLine = (n = 0) => lines.filter((l) => l.event === 'custom_llm.turn')[n]
  return { app, deps, lines, post, system, turnLine }
}

const OPENER = [{ role: 'user', content: 'Begin.' }]
const said = (...utterances: string[]) => [
  ...OPENER,
  ...utterances.flatMap((u) => [
    { role: 'assistant', content: 'A reply.' },
    { role: 'user', content: u },
  ]),
]
const settled = (store: { put: ReturnType<typeof vi.fn> }, writes: number) => vi.waitFor(() => expect(store.put).toHaveBeenCalledTimes(writes))

describe('POST /v1/chat/completions: working memory across machines', () => {
  it('finds on one machine what a turn on the other machine surfaced', async () => {
    const { store } = sharedStore()
    const a = machine(store)
    const b = machine(store)
    expect((await a.post(OPENER)).statusCode).toBe(200)
    await settled(store, 2)
    expect(a.system()).toContain('RELATED MATERIAL')

    expect((await b.post(said('Tell me more.'))).statusCode).toBe(200)
    // Machine B never saw the opener: the bullet can only have come from the table.
    expect(b.system()).toContain('SURFACED THIS SESSION')
    expect(b.system()).toContain('- A post about courage.')
    // Already surfaced, so not offered as new.
    expect(b.system()).not.toContain('RELATED MATERIAL')
    expect(b.turnLine()).toMatchObject({ memorySource: 'shared', memoryBullets: 1, relatedNodes: 0 })
    expect(typeof b.turnLine()?.memoryReadMs).toBe('number')
  })

  it('loses the thread across machines without the shared store, which is what this replaces', async () => {
    const a = machine(undefined)
    const b = machine(undefined)
    await a.post(OPENER)
    await b.post(said('Tell me more.'))
    expect(b.system()).not.toContain('SURFACED THIS SESSION')
    expect(b.system()).toContain('RELATED MATERIAL')
    expect(b.turnLine()).toMatchObject({ memorySource: 'none', memoryReadMs: null, memoryBullets: 0 })
    expect(b.turnLine()?.memoryWrite).toBeUndefined()
  })

  it('blends the query with the last user vector another machine stored', async () => {
    const { store } = sharedStore()
    const a = machine(store, { embedQuery: vi.fn(async () => [1, 0]) })
    const b = machine(store, { embedQuery: vi.fn(async () => [0, 1]) })
    await a.post(said('First thing.'))
    await settled(store, 1)
    await b.post(said('First thing.', 'Second thing.'))
    expect((b.deps.matchNodes.mock.calls[0] as unknown[])[0]).toMatchObject({ queryVector: [BLEND_PRIOR, BLEND_CURRENT] })
  })

  it('reads the table while the utterance is being embedded, not after', async () => {
    const { store } = sharedStore()
    let release: (vector: number[]) => void = () => {}
    const embedQuery = vi.fn(() => new Promise<number[]>((resolve) => (release = resolve)))
    const m = machine(store, { embedQuery })
    const reply = m.post(said('Tell me more.'))
    await vi.waitFor(() => expect(embedQuery).toHaveBeenCalled())
    expect(store.get).toHaveBeenCalledWith(SESSION, memoryKey(SESSION, []), expect.any(AbortSignal))
    release([1, 0])
    expect((await reply).statusCode).toBe(200)
  })

  it('prefers the table to this process’s own copy', async () => {
    const { store, rows } = sharedStore()
    const memory = createMemoryStore()
    const key = memoryKey(SESSION, [])
    memory.set(key, { ...EMPTY_MEMORY, bullets: ['- From this process.'] })
    rows.set(`${SESSION}/${key}`, { userTurn: 0, memory: { ...EMPTY_MEMORY, bullets: ['- From the table.'] } })
    const m = machine(store, { memory, matchNodes: vi.fn(async () => []) })
    await m.post(said('Tell me more.'))
    expect(m.system()).toContain('- From the table.')
    expect(m.system()).not.toContain('- From this process.')
    expect(m.turnLine()).toMatchObject({ memorySource: 'shared' })
  })

  it('does not read on the opener: it starts from nothing', async () => {
    const { store } = sharedStore()
    const m = machine(store)
    await m.post(OPENER)
    await m.post(OPENER)
    expect(store.get).not.toHaveBeenCalled()
    expect(m.system(1)).toContain('RELATED MATERIAL')
    expect(m.turnLine(1)).toMatchObject({ memorySource: 'none', memoryReadMs: null })
  })
})

describe('POST /v1/chat/completions: what is written to the table', () => {
  it('writes each turn under its own key with its turn number', async () => {
    const { store, rows } = sharedStore()
    const m = machine(store)
    await m.post(said('One.'))
    await settled(store, 1)
    expect(store.put).toHaveBeenCalledWith({
      sessionId: SESSION,
      key: memoryKey(SESSION, ['One.']),
      userTurn: 1,
      memory: { bullets: ['- A post about courage.'], bulletNodes: ['n1'], seenNodes: ['n1'], seenDeposits: [], lastUserVector: [1, 0] },
    })
    expect(rows.size).toBe(1)
    await vi.waitFor(() => expect(m.turnLine()).toMatchObject({ memoryWrite: 'ok' }))
  })

  it('writes the opener twice, in order: at once, then with the deposits', async () => {
    const { store, rows } = sharedStore()
    const m = machine(store, { loadDeposits: vi.fn(async () => [{ id: 'd1', body: 'They kept circling back.', embedding: [0.6, 0.8] }]) })
    await m.post(OPENER)
    await settled(store, 2)
    const writes = store.put.mock.calls.map(([row]) => row)
    expect(writes.map((w) => [w.key, w.userTurn])).toEqual([
      [memoryKey(SESSION, []), 0],
      [memoryKey(SESSION, []), 0],
    ])
    expect(writes[0]?.memory.seenDeposits).toEqual([])
    expect(writes[1]?.memory.seenDeposits).toEqual(['d1'])
    expect(rows.get(`${SESSION}/${memoryKey(SESSION, [])}`)?.memory.seenDeposits).toEqual(['d1'])
  })

  it('does not start the opener’s second write until its first has landed', async () => {
    let land: () => void = () => {}
    const put = vi
      .fn<SharedMemoryStore['put']>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (land = resolve)))
      .mockResolvedValue(undefined)
    const { store } = sharedStore({ put })
    const m = machine(store)
    expect((await m.post(OPENER)).statusCode).toBe(200)
    // The reply is out and the deposits have loaded, and the second write is still waiting.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(put).toHaveBeenCalledTimes(1)
    expect(m.turnLine()).toMatchObject({ memoryWrite: 'pending' })
    land()
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2))
  })

  it('keeps a restarted turn’s requests apart, and the next turn reads the one that was spoken', async () => {
    const { store } = sharedStore()
    const speculative = machine(store, { matchNodes: vi.fn(async () => [NODE_B]) })
    const spoken = machine(store, { matchNodes: vi.fn(async () => [NODE_A]) })
    const next = machine(store, { matchNodes: vi.fn(async () => []) })
    // ElevenLabs asks at a pause, then again when the user has finished.
    await spoken.post(said('What about Japan, though?'))
    await settled(store, 1)
    // The cancelled request's write lands last. It has its own key.
    await speculative.post(said('What about'))
    await settled(store, 2)

    await next.post(said('What about Japan, though?', 'Go on.'))
    expect(next.system()).toContain('- A post about courage.')
    expect(next.system()).not.toContain('- A note on restraint.')
  })

  it('prunes what is older than the previous turn, from the second turn on', async () => {
    const { store, rows } = sharedStore()
    const m = machine(store)
    await m.post(OPENER)
    await m.post(said('One.'))
    await settled(store, 3)
    expect(store.prune).not.toHaveBeenCalled()

    await m.post(said('One.', 'Two.'))
    await vi.waitFor(() => expect(store.prune).toHaveBeenCalledWith(SESSION, 1))
    await m.post(said('One.', 'Two.', 'Three.'))
    await vi.waitFor(() => expect(store.prune).toHaveBeenLastCalledWith(SESSION, 2))
    // The latest turn and the one before it: a restart of the latest still reads its prior.
    expect([...rows.values()].map((r) => r.userTurn).sort()).toEqual([2, 3])
    // Pruning never ran ahead of the write it follows.
    expect(store.prune.mock.invocationCallOrder[1]).toBeGreaterThan(store.put.mock.invocationCallOrder[4] ?? Infinity)
  })

  it('does not write for a request that ElevenLabs has already cancelled', async () => {
    const { store } = sharedStore()
    const memory = createMemoryStore()
    const localSet = vi.spyOn(memory, 'set')
    const embedQuery = vi.fn(
      (_text: string, signal: AbortSignal) => new Promise<number[]>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    )
    const m = machine(store, { memory, embedQuery })
    await m.app.listen({ host: '127.0.0.1', port: 0 })
    try {
      const client = new AbortController()
      const request = fetch(`http://127.0.0.1:${(m.app.server.address() as AddressInfo).port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-weave-llm-key': KEY, 'x-weave-session': TOKEN },
        body: JSON.stringify({ messages: said('What about'), stream: true }),
        signal: client.signal,
      }).catch(() => null)
      await vi.waitFor(() => expect(embedQuery).toHaveBeenCalled())
      client.abort()
      await request
      // The turn was planned (this process's copy is set) and the table was left alone.
      await vi.waitFor(() => expect(localSet).toHaveBeenCalled())
      expect(store.put).not.toHaveBeenCalled()
      expect(m.deps.callAnthropic).not.toHaveBeenCalled()
    } finally {
      await m.app.close()
    }
  })
})

describe('POST /v1/chat/completions: when the table cannot be used', () => {
  const failing = () => sharedStore({ get: vi.fn(async () => Promise.reject(new Error('voice_working_memory: relation does not exist'))) })

  it('falls back to this process’s memory when the read fails, and says so in the log', async () => {
    const { store } = failing()
    const m = machine(store)
    await m.post(OPENER)
    expect((await m.post(said('Tell me more.'))).statusCode).toBe(200)
    expect(m.system(1)).toContain('SURFACED THIS SESSION')
    expect(m.turnLine(1)).toMatchObject({ memorySource: 'local', memoryBullets: 1 })
    expect(m.turnLine(1)?.retrievalFailures).toEqual(['memory: voice_working_memory: relation does not exist'])
  })

  it('falls back when the row is not there', async () => {
    // The T1 script's random session id: the foreign key refuses every write.
    const { store } = sharedStore({ put: vi.fn(async () => Promise.reject(new Error('violates foreign key constraint'))) })
    const m = machine(store)
    await m.post(OPENER)
    await m.post(said('Tell me more.'))
    expect(m.system(1)).toContain('SURFACED THIS SESSION')
    expect(m.turnLine(1)).toMatchObject({ memorySource: 'local', retrievalFailures: [] })
  })

  it('gives the read the retrieval timeout and then carries on', async () => {
    const { store } = sharedStore({ get: vi.fn(() => new Promise<TurnMemory | null>(() => {})) })
    const m = machine(store, { retrievalTimeoutMs: 20 })
    await m.post(OPENER)
    expect((await m.post(said('Tell me more.'))).statusCode).toBe(200)
    expect(m.turnLine(1)).toMatchObject({ memorySource: 'local' })
    expect((m.turnLine(1)?.retrievalFailures as string[])[0]).toMatch(/^memory: /)
  })

  it('starts from an empty memory when neither has the turn', async () => {
    const { store } = failing()
    const other = machine(store)
    expect((await other.post(said('Tell me more.'))).statusCode).toBe(200)
    expect(other.system()).not.toContain('SURFACED THIS SESSION')
    expect(other.turnLine()).toMatchObject({ memorySource: 'none', memoryBullets: 0 })
  })

  it('answers the turn when the write fails, and logs the failure', async () => {
    const { store } = sharedStore({ put: vi.fn(async () => Promise.reject(new Error('voice_working_memory: down'))) })
    const m = machine(store)
    expect((await m.post(said('One.'))).statusCode).toBe(200)
    await vi.waitFor(() =>
      expect(m.lines.find((l) => l.event === 'custom_llm.error')).toMatchObject({
        phase: 'memory.write',
        sessionId: SESSION,
        turn: 1,
        err: 'Error: voice_working_memory: down',
      }),
    )
    expect(m.turnLine()).toMatchObject({ memoryWrite: 'failed' })
    expect(store.prune).not.toHaveBeenCalled()
  })

  it('logs a failed prune without failing the write', async () => {
    const { store } = sharedStore({ prune: vi.fn(async () => Promise.reject(new Error('voice_working_memory: down'))) })
    const m = machine(store)
    await m.post(said('One.', 'Two.'))
    await vi.waitFor(() => expect(m.lines.find((l) => l.event === 'custom_llm.error')).toMatchObject({ phase: 'memory.prune', turn: 2 }))
    expect(m.turnLine()).toMatchObject({ memoryWrite: 'ok' })
  })

  it('never puts memory content in a log line', async () => {
    const { store } = failing()
    const m = machine(store)
    await m.post(OPENER)
    await m.post(said('Tell me more.'))
    expect(JSON.stringify(m.lines)).not.toContain('courage')
  })
})
