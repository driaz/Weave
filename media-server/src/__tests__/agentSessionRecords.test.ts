import Fastify from 'fastify'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { WORKING_MEMORY_TABLE, createMemoryStore } from '../customLlm/deps'
import { CONVERSATION_HEADER, registerCustomLlmRoute, type CustomLlmDeps } from '../customLlm/route'
import type { SessionContext } from '../customLlm/sessionContext'
import { signSessionToken } from '../customLlm/sessionToken'
import {
  CONVERSATION_BOUND_PHASE,
  CONVERSATION_REBOUND_PHASE,
  createSessionRecorder,
  type ConversationBinding,
  type SessionLogEntry,
  type SessionRecorder,
} from '../agentSessions/sessionLog'
import { fetchConversation, supabaseAgentSessionStore } from '../agentSessions/store'
import { CONVERSATIONS_URL, type UtteranceRow } from '../agentSessions/transcript'
import { registerVoiceAgentTokenRoute, type VoiceAgentTokenDeps } from '../voiceAgentToken'

// What an Agents call writes to its voice_sessions row while it runs
// (migration 047): the label and conversation id from the token route, the
// conversation id from the call's own requests, each turn's timings.

const SECRET = 'test-session-secret-0123456789abcdef'
const KEY = 'test-llm-key'
const USER = 'bbbbbbbb-2222-4222-8222-222222222222'
const SESSION = 'aaaaaaaa-1111-4111-8111-111111111111'
const BOARD = '11111111-2222-4333-8444-555555555555'
const EDGE = 'cccccccc-3333-4333-8333-333333333333'
const CONV = 'conv_1401m9cm68pcexavjsbdv3b05b12'
const OTHER_CONV = 'conv_0801m9bznk0gexxt0x880v3pnf6x'
const TOKEN = signSessionToken({ sessionId: SESSION, userId: USER, boardId: BOARD, edgeId: EDGE, expiresAt: Math.floor(Date.now() / 1000) + 600 }, SECRET)
const tick = () => new Promise((resolve) => setImmediate(resolve))

// ---------------------------------------------------------------------------
// The store.

type Op = { table: string; op: string; columns?: string; row?: unknown; options?: unknown; filters: Record<string, unknown>; order?: string; limit?: number }
type Answer = { data?: unknown; error?: { message: string }; count?: number }

/** A PostgREST-shaped fake that records each operation and answers it from `answer`. */
function fakeClient(answer: (op: Op) => Answer = () => ({})) {
  const ops: Op[] = []
  const rpcs: { fn: string; args: unknown }[] = []
  const client = {
    from(table: string) {
      const op: Op = { table, op: '', filters: {} }
      ops.push(op)
      const settle = async () => ({ data: null, error: null, count: null, ...answer(op) })
      const builder = {
        // A select after a write asks for the written rows back; it does not change what the operation is.
        select: (columns: string, options?: unknown) => ((op.op ||= 'select'), (op.columns = columns), options && (op.options = options), builder),
        update: (row: unknown) => ((op.op = 'update'), (op.row = row), builder),
        upsert: (row: unknown, options: unknown) => ((op.op = 'upsert'), (op.row = row), (op.options = options), builder),
        delete: () => ((op.op = 'delete'), builder),
        eq: (col: string, val: unknown) => ((op.filters[col] = val), builder),
        is: (col: string, val: unknown) => ((op.filters[`${col} is`] = val), builder),
        lt: (col: string, val: unknown) => ((op.filters[`${col}<`] = val), builder),
        order: (col: string) => ((op.order = col), builder),
        limit: (n: number) => ((op.limit = n), builder),
        maybeSingle: settle,
        then: (resolve: (r: unknown) => unknown, reject: (e: unknown) => unknown) => settle().then(resolve, reject),
      }
      return builder
    },
    rpc: async (fn: string, args: unknown) => (rpcs.push({ fn, args }), { data: null, error: null, ...answer({ table: `rpc:${fn}`, op: 'rpc', filters: {} }) }),
  }
  return { store: supabaseAgentSessionStore(client as unknown as SupabaseClient), ops, rpcs }
}
const ROW = { id: SESSION, user_id: USER, pipeline: 'agents', elevenlabs_conversation_id: null as string | null, started_at: '2026-12-10T10:00:00.000Z', ended_at: null as string | null }

describe('supabaseAgentSessionStore', () => {
  it('reads the session with its label and conversation id', async () => {
    const { store, ops } = fakeClient(() => ({ data: { ...ROW, elevenlabs_conversation_id: CONV } }))
    expect(await store.getSession(SESSION)).toEqual({ id: SESSION, userId: USER, pipeline: 'agents', conversationId: CONV, startedAt: ROW.started_at, endedAt: null })
    expect(ops).toEqual([{ table: 'voice_sessions', op: 'select', columns: 'id, user_id, pipeline, elevenlabs_conversation_id, started_at, ended_at', filters: { id: SESSION } }])
    expect(await fakeClient().store.getSession(SESSION)).toBeNull()
  })

  it('labels an open session as agents with the conversation the mint named', async () => {
    const { store, ops } = fakeClient(() => ({ data: [{ id: SESSION }] }))
    await store.stampSession(SESSION, CONV)
    expect(ops).toEqual([
      { table: 'voice_sessions', op: 'update', row: { pipeline: 'agents', elevenlabs_conversation_id: CONV }, columns: 'id', filters: { id: SESSION, 'ended_at is': null } },
    ])
    // A signed URL names no conversation: the label goes on and the id is cleared for the call's own header to fill.
    const signed = fakeClient(() => ({ data: [{ id: SESSION }] }))
    await signed.store.stampSession(SESSION, null)
    expect(signed.ops[0]?.row).toEqual({ pipeline: 'agents', elevenlabs_conversation_id: null })
  })

  it('throws when there was no open session to label, or the write failed', async () => {
    await expect(fakeClient(() => ({ data: [] })).store.stampSession(SESSION, CONV)).rejects.toThrow('no open session to label')
    await expect(fakeClient(() => ({ error: { message: 'column "pipeline" does not exist' } })).store.stampSession(SESSION, CONV)).rejects.toThrow(
      'voice_sessions stamp: column "pipeline" does not exist',
    )
  })

  describe('bindConversation', () => {
    const bind = async (row: Partial<typeof ROW> | null, written = 1) => {
      const fake = fakeClient((op) => (op.op === 'select' ? { data: row && { ...ROW, ...row } } : { data: Array.from({ length: written }, () => ({ id: SESSION })) }))
      return { result: await fake.store.bindConversation(SESSION, CONV), writes: fake.ops.filter((o) => o.op === 'update') }
    }

    it('fills the id on a row that has none', async () => {
      const { result, writes } = await bind({})
      expect(result).toEqual({ result: 'bound', previous: null })
      // Only an open Agents session is ever written to.
      expect(writes).toEqual([
        { table: 'voice_sessions', op: 'update', row: { elevenlabs_conversation_id: CONV }, columns: 'id', filters: { id: SESSION, pipeline: 'agents', 'ended_at is': null } },
      ])
    })

    it('writes nothing when the row already names this conversation', async () => {
      const { result, writes } = await bind({ elevenlabs_conversation_id: CONV })
      expect(result).toEqual({ result: 'unchanged' })
      expect(writes).toEqual([])
    })

    it('replaces another id with the one that is talking, and hands the old one back', async () => {
      const { result, writes } = await bind({ elevenlabs_conversation_id: OTHER_CONV })
      expect(result).toEqual({ result: 'rebound', previous: OTHER_CONV })
      expect(writes).toHaveLength(1)
    })

    it('leaves alone a session that is not an Agents one, has ended, or does not exist', async () => {
      for (const row of [{ pipeline: null }, { pipeline: 'app' }, { ended_at: '2026-12-10T10:30:00.000Z' }, null]) {
        const { result, writes } = await bind(row as Partial<typeof ROW> | null)
        expect(result, JSON.stringify(row)).toEqual({ result: 'skipped' })
        expect(writes).toEqual([])
      }
    })

    it('reports skipped when the session ended between the read and the write', async () => {
      expect((await bind({}, 0)).result).toEqual({ result: 'skipped' })
    })
  })

  it('appends through the function, passing the guard phase when there is one', async () => {
    const entries: SessionLogEntry[] = [{ ts: 't', phase: 'custom_llm.turn', outcome: 'success', detail: { turn: 1 } }]
    const { store, rpcs } = fakeClient(() => ({ data: 1 }))
    expect(await store.appendLog(SESSION, entries)).toBe(1)
    expect(await store.appendLog(SESSION, entries, 'voice.agents.session_ended')).toBe(1)
    expect(rpcs).toEqual([
      { fn: 'append_voice_session_processing_log', args: { p_session_id: SESSION, p_entries: entries, p_unless_phase: null } },
      { fn: 'append_voice_session_processing_log', args: { p_session_id: SESSION, p_entries: entries, p_unless_phase: 'voice.agents.session_ended' } },
    ])
    await expect(fakeClient(() => ({ error: { message: 'function does not exist' } })).store.appendLog(SESSION, entries)).rejects.toThrow(
      'append_voice_session_processing_log: function does not exist',
    )
  })

  it('inserts utterances in one statement that leaves existing rows alone', async () => {
    const rows = [0, 1].map(
      (i): UtteranceRow => ({ session_id: SESSION, user_id: USER, speaker: 'user', text: `t${i}`, utterance_index: i, started_at: 'a', ended_at: 'b', embedding: null }),
    )
    const { store, ops } = fakeClient()
    await store.insertUtterances(rows)
    expect(ops).toEqual([{ table: 'voice_utterances', op: 'upsert', row: rows, options: { onConflict: 'session_id,utterance_index', ignoreDuplicates: true }, filters: {} }])
    const none = fakeClient()
    await none.store.insertUtterances([])
    expect(none.ops).toEqual([])
  })

  it('counts a session’s utterances', async () => {
    const { store, ops } = fakeClient(() => ({ count: 7 }))
    expect(await store.countUtterances(SESSION)).toBe(7)
    expect(ops[0]).toMatchObject({ table: 'voice_utterances', op: 'select', options: { count: 'exact', head: true }, filters: { session_id: SESSION } })
  })

  it('ends only a session that has not ended, and says whether it did', async () => {
    const won = fakeClient(() => ({ data: [{ id: SESSION }] }))
    expect(await won.store.endSession(SESSION, '2026-12-10T10:30:00.000Z', 'user_closed')).toBe(true)
    expect(won.ops).toEqual([
      { table: 'voice_sessions', op: 'update', row: { ended_at: '2026-12-10T10:30:00.000Z', end_reason: 'user_closed' }, columns: 'id', filters: { id: SESSION, 'ended_at is': null } },
    ])
    expect(await fakeClient(() => ({ data: [] })).store.endSession(SESSION, 'x', 'error')).toBe(false)
  })

  it('deletes the session’s working memory, and only that session’s', async () => {
    const { store, ops } = fakeClient()
    await store.deleteWorkingMemory(SESSION)
    expect(ops).toEqual([{ table: WORKING_MEMORY_TABLE, op: 'delete', filters: { session_id: SESSION } }])
  })

  it('lists the utterances that have no embedding and writes one as a vector literal', async () => {
    const { store, ops } = fakeClient((op) => (op.op === 'select' ? { data: [{ id: 'u1', text: 'Hello.' }] } : {}))
    expect(await store.listUnembedded(SESSION)).toEqual([{ id: 'u1', text: 'Hello.' }])
    expect(ops[0]).toMatchObject({ table: 'voice_utterances', op: 'select', filters: { session_id: SESSION, 'embedding is': null }, order: 'utterance_index' })
    await store.setEmbedding('u1', [0.5, -1])
    expect(ops[1]).toEqual({ table: 'voice_utterances', op: 'update', row: { embedding: '[0.5,-1]' }, filters: { id: 'u1' } })
  })

  it('lists open Agents sessions that started before a time, oldest first', async () => {
    const { store, ops } = fakeClient(() => ({ data: [{ id: 's1' }, { id: 's2' }, { id: null }] }))
    expect(await store.listOpenSessions('2026-12-10T10:00:00.000Z', 10)).toEqual(['s1', 's2'])
    expect(ops).toEqual([
      { table: 'voice_sessions', op: 'select', columns: 'id', filters: { pipeline: 'agents', 'ended_at is': null, 'started_at<': '2026-12-10T10:00:00.000Z' }, order: 'started_at', limit: 10 },
    ])
  })

  it('throws on an error from any read or write', async () => {
    const { store } = fakeClient(() => ({ error: { message: 'boom' } }))
    const calls: [string, () => Promise<unknown>][] = [
      ['getSession', () => store.getSession(SESSION)],
      ['bindConversation', () => store.bindConversation(SESSION, CONV)],
      ['countUtterances', () => store.countUtterances(SESSION)],
      ['insertUtterances', () => store.insertUtterances([{} as UtteranceRow])],
      ['endSession', () => store.endSession(SESSION, 'x', 'error')],
      ['deleteWorkingMemory', () => store.deleteWorkingMemory(SESSION)],
      ['listUnembedded', () => store.listUnembedded(SESSION)],
      ['setEmbedding', () => store.setEmbedding('u1', [1])],
      ['listOpenSessions', () => store.listOpenSessions('x', 1)],
    ]
    for (const [name, call] of calls) await expect(call(), name).rejects.toThrow('boom')
  })
})

describe('fetchConversation', () => {
  const answer = (res: () => Response | Promise<Response>) => vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => res())

  it('asks ElevenLabs for the conversation with the server’s key', async () => {
    const fetchImpl = answer(() => Response.json({ conversation_id: CONV, status: 'done' }))
    expect(await fetchConversation(CONV, 'key-1', fetchImpl as unknown as typeof fetch)).toEqual({ kind: 'ok', conversation: { conversation_id: CONV, status: 'done' } })
    const [url, init] = fetchImpl.mock.calls[0] ?? []
    expect(url).toBe(`${CONVERSATIONS_URL}/${CONV}`)
    expect(init?.headers).toEqual({ 'xi-api-key': 'key-1' })
    expect(init?.method).toBeUndefined()
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('tells a conversation that does not exist from one that could not be read', async () => {
    expect(await fetchConversation(CONV, 'k', answer(() => new Response('{}', { status: 404 })) as unknown as typeof fetch)).toEqual({ kind: 'not_found' })
    expect(await fetchConversation(CONV, 'k', answer(() => new Response('x'.repeat(900), { status: 401 })) as unknown as typeof fetch)).toEqual({
      kind: 'unavailable',
      detail: `401 ${'x'.repeat(300)}`,
    })
    expect(await fetchConversation(CONV, 'k', answer(() => new Response('<html>', { status: 200 })) as unknown as typeof fetch)).toEqual({ kind: 'unavailable', detail: 'response was not JSON' })
    expect(await fetchConversation(CONV, 'k', answer(() => Promise.reject(new Error('socket hang up'))) as unknown as typeof fetch)).toEqual({ kind: 'unavailable', detail: 'socket hang up' })
  })

  it('makes no request without a key, and gives up on a hung one', async () => {
    const fetchImpl = answer(() => Response.json({}))
    expect(await fetchConversation(CONV, undefined, fetchImpl as unknown as typeof fetch)).toEqual({ kind: 'unavailable', detail: 'ELEVENLABS_API_KEY not configured' })
    expect(fetchImpl).not.toHaveBeenCalled()
    const hang = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
    expect(await fetchConversation(CONV, 'k', hang as unknown as typeof fetch, 20)).toEqual({ kind: 'unavailable', detail: 'timed out after 20 ms' })
  })

  it('cannot be pointed at another path by the id', async () => {
    const fetchImpl = answer(() => new Response('{}', { status: 404 }))
    await fetchConversation('../agents/x?y=1', 'k', fetchImpl as unknown as typeof fetch)
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${CONVERSATIONS_URL}/..%2Fagents%2Fx%3Fy%3D1`)
  })
})

// ---------------------------------------------------------------------------
// The recorder the endpoint writes through.

function recorder(overrides: { appendLog?: (...args: unknown[]) => Promise<number>; bind?: (sessionId: string, conversationId: string) => Promise<ConversationBinding>; machine?: string } = {}) {
  const errors: Record<string, unknown>[] = []
  const appendLog = vi.fn(overrides.appendLog ?? (async (_id: string, entries: SessionLogEntry[]) => entries.length))
  const bindConversation = vi.fn(overrides.bind ?? (async (): Promise<ConversationBinding> => ({ result: 'bound', previous: null })))
  const records = createSessionRecorder({
    appendLog: appendLog as never,
    bindConversation,
    log: { error: (obj) => void errors.push(obj) },
    machine: overrides.machine,
  })
  return { records, appendLog, bindConversation, errors }
}

describe('createSessionRecorder: log', () => {
  it('appends one entry, stamped with the time and the machine', async () => {
    const { records, appendLog } = recorder({ machine: '7813e26c00d948' })
    const before = Date.now()
    records.log(SESSION, { phase: 'custom_llm.turn', outcome: 'success', detail: { turn: 2 }, correlationId: 'r1', parentCorrelationId: SESSION })
    await tick()
    expect(appendLog).toHaveBeenCalledTimes(1)
    const [sessionId, entries, unless] = appendLog.mock.calls[0] as unknown as [string, SessionLogEntry[], string | undefined]
    expect([sessionId, unless]).toEqual([SESSION, undefined])
    expect(entries).toEqual([
      { ts: expect.any(String), phase: 'custom_llm.turn', outcome: 'success', detail: { turn: 2, machine: '7813e26c00d948' }, correlationId: 'r1', parentCorrelationId: SESSION },
    ])
    expect(Date.parse(entries[0]?.ts ?? '')).toBeGreaterThanOrEqual(before)
    // The entry shape the app writes: ts, phase, outcome, detail, correlationId.
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual(['correlationId', 'detail', 'outcome', 'parentCorrelationId', 'phase', 'ts'])
  })

  it('leaves the detail as given when the machine is not known', async () => {
    const { records, appendLog } = recorder()
    records.log(SESSION, { phase: 'custom_llm.turn', outcome: 'success', detail: { turn: 1 } })
    await tick()
    expect((appendLog.mock.calls[0]?.[1] as SessionLogEntry[])[0]?.detail).toEqual({ turn: 1 })
  })

  it('returns before the append has happened, and never throws', async () => {
    let finish: () => void = () => {}
    const slow = recorder({ appendLog: () => new Promise<number>((resolve) => (finish = () => resolve(1))) })
    slow.records.log(SESSION, { phase: 'custom_llm.turn', outcome: 'success', detail: {} })
    // Still pending, and the caller already has control back.
    expect(slow.errors).toEqual([])
    finish()

    for (const appendLog of [() => Promise.reject(new Error('function does not exist')), () => { throw new Error('thrown at once') }]) {
      const { records, errors } = recorder({ appendLog: appendLog as never })
      expect(() => records.log(SESSION, { phase: 'custom_llm.turn', outcome: 'success', detail: {} })).not.toThrow()
      await tick()
      expect(errors).toEqual([expect.objectContaining({ event: 'custom_llm.error', phase: 'session_log', sessionId: SESSION })])
    }
  })
})

describe('createSessionRecorder: seeConversation', () => {
  it('puts the header’s conversation id on the session, once', async () => {
    const { records, bindConversation, appendLog } = recorder()
    for (let i = 0; i < 5; i++) records.seeConversation(SESSION, CONV)
    await tick()
    expect(bindConversation).toHaveBeenCalledExactlyOnceWith(SESSION, CONV)
    expect(appendLog).toHaveBeenCalledTimes(1)
    const [, entries, unless] = appendLog.mock.calls[0] as unknown as [string, SessionLogEntry[], string]
    expect(entries[0]).toMatchObject({ phase: CONVERSATION_BOUND_PHASE, outcome: 'success', detail: { conversationId: CONV, source: 'x-el-conversation' }, correlationId: CONV })
    // Both machines may bind the same call: the entry is written once between them.
    expect(unless).toBe(CONVERSATION_BOUND_PHASE)
  })

  it('checks the value is a conversation id before using it', async () => {
    const { records, bindConversation, appendLog, errors } = recorder()
    const bad = ['{{system__conversation_id}}', '', undefined, 'not-an-id', `conv_${'x'.repeat(200)}`]
    for (const value of bad) {
      records.seeConversation(SESSION, value)
      records.seeConversation(SESSION, value)
    }
    await tick()
    expect(bindConversation).not.toHaveBeenCalled()
    expect(appendLog).not.toHaveBeenCalled()
    // Said once per value, not on every request of the call; '' and a missing header are the same thing.
    expect(errors.map((e) => e.header)).toEqual(['{{system__conversation_id}}', '', 'not-an-id', `conv_${'x'.repeat(55)}`])
    expect(errors.every((e) => e.event === 'custom_llm.error' && e.phase === 'conversation_header' && e.sessionId === SESSION)).toBe(true)
  })

  it('says "absent" when the header is not sent at all', async () => {
    const { records, errors } = recorder()
    records.seeConversation(SESSION, undefined)
    await tick()
    expect(errors).toEqual([{ event: 'custom_llm.error', phase: 'conversation_header', sessionId: SESSION, header: 'absent' }])
  })

  it('takes the first value of a repeated header', async () => {
    const { records, bindConversation } = recorder()
    records.seeConversation(SESSION, [CONV, OTHER_CONV])
    await tick()
    expect(bindConversation).toHaveBeenCalledExactlyOnceWith(SESSION, CONV)
  })

  it('writes no entry when the row already had this id, or the session is not one to write to', async () => {
    for (const result of ['unchanged', 'skipped'] as const) {
      const { records, appendLog } = recorder({ bind: async () => ({ result }) })
      records.seeConversation(SESSION, CONV)
      await tick()
      expect(appendLog, result).not.toHaveBeenCalled()
    }
  })

  it('keeps the id it replaced in the log', async () => {
    const { records, appendLog } = recorder({ bind: async () => ({ result: 'rebound', previous: OTHER_CONV }) })
    records.seeConversation(SESSION, CONV)
    await tick()
    const [, entries, unless] = appendLog.mock.calls[0] as unknown as [string, SessionLogEntry[], string]
    expect(entries[0]).toMatchObject({ phase: CONVERSATION_REBOUND_PHASE, outcome: 'degraded', detail: { conversationId: CONV, previous: OTHER_CONV } })
    expect(unless).toBe(CONVERSATION_REBOUND_PHASE)
  })

  it('tries again on the next request after a failure, and never throws', async () => {
    let fail = true
    const { records, bindConversation, errors } = recorder({
      bind: async () => {
        if (fail) throw new Error('column does not exist')
        return { result: 'bound', previous: null }
      },
    })
    expect(() => records.seeConversation(SESSION, CONV)).not.toThrow()
    await tick()
    expect(errors).toEqual([expect.objectContaining({ phase: 'conversation_bind', sessionId: SESSION, err: 'Error: column does not exist' })])
    fail = false
    records.seeConversation(SESSION, CONV)
    records.seeConversation(SESSION, CONV)
    await tick()
    expect(bindConversation).toHaveBeenCalledTimes(2)
  })

  it('keeps sessions apart', async () => {
    const { records, bindConversation } = recorder()
    records.seeConversation(SESSION, CONV)
    records.seeConversation('99999999-9999-4999-8999-999999999999', OTHER_CONV)
    await tick()
    expect(bindConversation.mock.calls).toEqual([
      [SESSION, CONV],
      ['99999999-9999-4999-8999-999999999999', OTHER_CONV],
    ])
  })
})

// ---------------------------------------------------------------------------
// The endpoint.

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
      { type: 'message_start', message: { usage: { input_tokens: 11 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]),
  )
const OPENER = [{ role: 'user', content: 'Begin.' }]
const TURN = [...OPENER, { role: 'assistant', content: 'A reply.' }, { role: 'user', content: 'Tell me more.' }]

function endpoint(records: SessionRecorder | undefined, overrides: Partial<CustomLlmDeps> = {}) {
  const lines: Record<string, unknown>[] = []
  const deps = {
    getEnv: () => ({ enabled: '1', key: KEY, sessionSecret: SECRET }),
    prompts: { role: 'ROLE', cadenceOpening: 'OPENING', cadenceFollowup: 'FOLLOWUP' },
    embedQuery: vi.fn(async () => [1, 0]),
    matchNodes: vi.fn(async () => []),
    loadContext: vi.fn(async () => CONTEXT),
    loadDeposits: vi.fn(async () => []),
    callAnthropic: vi.fn(async () => anthropicReply()),
    memory: createMemoryStore(),
    records,
    ...overrides,
  } satisfies CustomLlmDeps
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
  registerCustomLlmRoute(app, deps)
  const post = (messages: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'x-weave-llm-key': KEY, 'x-weave-session': TOKEN, [CONVERSATION_HEADER]: CONV, ...headers },
      payload: { messages, stream: true },
    })
  return { app, deps, lines, post }
}
const spy = () => ({ log: vi.fn<SessionRecorder['log']>(), seeConversation: vi.fn<SessionRecorder['seeConversation']>() })

describe('POST /v1/chat/completions: the session’s own record', () => {
  it('puts each turn’s timings in the session’s log, the same numbers as the log line', async () => {
    const records = spy()
    const { lines, post } = endpoint(records)
    const res = await post(TURN)
    expect(res.statusCode).toBe(200)
    expect(records.log).toHaveBeenCalledTimes(1)
    const [sessionId, entry] = records.log.mock.calls[0] ?? []
    expect(sessionId).toBe(SESSION)
    expect(entry).toMatchObject({ phase: 'custom_llm.turn', outcome: 'success', parentCorrelationId: SESSION })
    const { event, level, time, pid, hostname, reqId, msg, ...line } = lines.find((l) => l.event === 'custom_llm.turn') ?? {}
    expect([event, msg]).toEqual(['custom_llm.turn', 'custom_llm.turn'])
    void [level, time, pid, hostname, reqId]
    // undefined fields are dropped by JSON on the log's side.
    expect(JSON.parse(JSON.stringify(entry?.detail))).toEqual(line)
    expect(entry?.detail).toMatchObject({ outcome: 'completed', turn: 1, opening: false, sessionId: SESSION, textChars: 6, stopReason: 'end_turn', inputTokens: 11 })
    for (const timing of ['contextMs', 'embedMs', 'retrievalMs', 'firstTokenMs', 'opusFirstTextMs', 'streamEndMs']) {
      expect(typeof (entry?.detail as Record<string, unknown>)[timing], timing).toBe('number')
    }
    // The same id as the reply's own, so an entry can be matched to what ElevenLabs received.
    expect(res.body).toContain(`"id":"chatcmpl-${entry?.correlationId}"`)
  })

  it('records the opener too, and one entry per request', async () => {
    const records = spy()
    const { post } = endpoint(records)
    await post(OPENER)
    await post(TURN)
    await post(TURN)
    expect(records.log.mock.calls.map((c) => [c[1].phase, c[1].detail.turn, c[1].detail.opening])).toEqual([
      ['custom_llm.turn', 0, true],
      ['custom_llm.turn', 1, false],
      ['custom_llm.turn', 1, false],
    ])
    expect(new Set(records.log.mock.calls.map((c) => c[1].correlationId)).size).toBe(3)
  })

  it('never puts what was said in the log', async () => {
    const records = spy()
    const { post } = endpoint(records)
    await post(TURN)
    const written = JSON.stringify(records.log.mock.calls)
    for (const text of ['Tell me more.', 'A reply.', 'Hello.', 'Restraint', TOKEN]) expect(written).not.toContain(text)
  })

  it('does not wait for the write: the reply ends while the append is still pending', async () => {
    const pending = recorder({ appendLog: () => new Promise<number>(() => {}), bind: () => new Promise<ConversationBinding>(() => {}) })
    const { post } = endpoint(pending.records)
    const res = await post(TURN)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('Hello.')
    expect(res.body).toContain('[DONE]')
    expect(pending.appendLog).toHaveBeenCalledTimes(1)
  })

  it('answers the turn the same when the session’s log cannot be written', async () => {
    const plain = await endpoint(undefined).post(TURN)
    const failing = recorder({ appendLog: () => Promise.reject(new Error('function does not exist')), bind: () => Promise.reject(new Error('column does not exist')) })
    const { post, lines } = endpoint(failing.records)
    const res = await post(TURN)
    await tick()
    expect(res.statusCode).toBe(200)
    const text = (body: string) => body.replace(/chatcmpl-[0-9a-f-]+/g, 'id').replace(/"created":\d+/g, '')
    expect(text(res.body)).toBe(text(plain.body))
    expect(lines.filter((l) => l.event === 'custom_llm.turn')).toHaveLength(1)
    expect(failing.errors.map((e) => e.phase).sort()).toEqual(['conversation_bind', 'session_log'])
  })

  it('starts the Opus request without waiting on the record', async () => {
    const order: string[] = []
    const records: SessionRecorder = { log: () => void order.push('log'), seeConversation: () => void order.push('seeConversation') }
    const { post } = endpoint(records, { callAnthropic: vi.fn(async () => (order.push('anthropic'), anthropicReply())) })
    await post(TURN)
    // The turn's entry is written after the reply; only the cheap header hand-off comes before it.
    expect(order).toEqual(['seeConversation', 'anthropic', 'log'])
  })

  it('records an error that stopped the turn', async () => {
    const context = spy()
    const a = endpoint(context, { loadContext: vi.fn(async () => Promise.reject(new Error('edges: timeout'))) })
    expect((await a.post(TURN)).statusCode).toBe(503)
    expect(context.log).toHaveBeenCalledTimes(1)
    expect(context.log.mock.calls[0]?.[1]).toMatchObject({
      phase: 'custom_llm.error',
      outcome: 'failed',
      detail: { phase: 'context', turn: 1, err: 'Error: edges: timeout' },
      parentCorrelationId: SESSION,
    })
    // The Fly log line is unchanged.
    expect(a.lines.find((l) => l.event === 'custom_llm.error')).toMatchObject({ phase: 'context', sessionId: SESSION, err: 'Error: edges: timeout' })

    const status = spy()
    const b = endpoint(status, { callAnthropic: vi.fn(async () => new Response('overloaded', { status: 529 })) })
    expect((await b.post(TURN)).statusCode).toBe(502)
    expect(status.log.mock.calls.map((c) => [c[1].phase, c[1].outcome, c[1].detail])).toEqual([
      ['custom_llm.error', 'failed', { turn: 1, phase: 'anthropic.status', status: 529, detail: 'overloaded' }],
    ])

    const thrown = spy()
    const c = endpoint(thrown, { callAnthropic: vi.fn(async () => Promise.reject(new Error('socket hang up'))) })
    expect((await c.post(TURN)).statusCode).toBe(502)
    expect(thrown.log.mock.calls[0]?.[1]).toMatchObject({ phase: 'custom_llm.error', detail: { phase: 'anthropic.fetch' } })
  })

  it('records a reply that failed part-way as failed', async () => {
    const records = spy()
    const broken = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse([{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }])))
          controller.error(new Error('upstream reset'))
        },
      }),
    )
    const { post } = endpoint(records, { callAnthropic: vi.fn(async () => broken) })
    await post(TURN)
    expect(records.log.mock.calls[0]?.[1]).toMatchObject({ phase: 'custom_llm.turn', outcome: 'failed', detail: { outcome: 'error', streamError: 'Error: upstream reset' } })
  })

  it('writes nothing for a request it refuses', async () => {
    const records = spy()
    const { post, deps } = endpoint(records)
    expect((await post(TURN, { 'x-weave-llm-key': 'wrong' })).statusCode).toBe(401)
    expect((await post(TURN, { 'x-weave-session': 'v1.bad.token' })).statusCode).toBe(401)
    expect(records.log).not.toHaveBeenCalled()
    // A conversation id is only ever taken from a request that carried a valid session token.
    expect(records.seeConversation).not.toHaveBeenCalled()
    expect(deps.callAnthropic).not.toHaveBeenCalled()
    const off = endpoint(records, { getEnv: () => ({ enabled: '0', key: KEY, sessionSecret: SECRET }) })
    expect((await off.post(TURN)).statusCode).toBe(404)
    expect(records.seeConversation).not.toHaveBeenCalled()
  })

  it('hands the conversation header of every accepted request to the recorder, for the token’s session', async () => {
    const records = spy()
    const { post } = endpoint(records)
    await post(OPENER)
    await post(TURN, { [CONVERSATION_HEADER]: '{{system__conversation_id}}' })
    expect(records.seeConversation.mock.calls).toEqual([
      [SESSION, CONV],
      [SESSION, '{{system__conversation_id}}'],
    ])
  })

  it('binds the conversation from the first request and not again, end to end', async () => {
    const real = recorder()
    const { post } = endpoint(real.records)
    await post(OPENER)
    await post(TURN)
    await tick()
    expect(real.bindConversation).toHaveBeenCalledExactlyOnceWith(SESSION, CONV)
    expect(real.appendLog.mock.calls.map((c) => (c[1] as SessionLogEntry[])[0]?.phase).sort()).toEqual(['custom_llm.turn', 'custom_llm.turn', CONVERSATION_BOUND_PHASE].sort())
  })

  it('runs as before with no recorder at all', async () => {
    const { post, lines } = endpoint(undefined)
    expect((await post(TURN)).statusCode).toBe(200)
    expect(lines.filter((l) => l.event === 'custom_llm.turn')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// The token route's label.

const ENV = { pipeline: 'agents', customLlmEnabled: '1', apiKey: 'el-key', agentId: 'agent_1', sessionSecret: SECRET }
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function tokenRoute(overrides: Partial<VoiceAgentTokenDeps> = {}, mint: { token?: () => Response } = {}) {
  const lines: Record<string, unknown>[] = []
  const order: string[] = []
  const deps = {
    verifyUserToken: vi.fn(async (token: string) => (token === 'good-jwt' ? USER : null)),
    getEnv: () => ENV as ReturnType<VoiceAgentTokenDeps['getEnv']>,
    getSession: vi.fn(async () => ({ userId: USER, anchorEdgeId: EDGE as string | null, endedAt: null as string | null })),
    getBoard: vi.fn(async () => ({ userId: USER })),
    getEdge: vi.fn(async () => ({ userId: USER, boardId: BOARD })),
    stampSession: vi.fn(async () => void order.push('stamp')),
    fetchImpl: (async (url: string) => {
      order.push('mint')
      if (url.includes('/conversation/token')) return (mint.token ?? (() => json(200, { token: 'lk_tok', conversation_id: CONV })))()
      return json(200, { signed_url: 'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=a&conversation_signature=s' })
    }) as unknown as typeof fetch,
    ...overrides,
  } satisfies VoiceAgentTokenDeps
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
  registerVoiceAgentTokenRoute(app, deps)
  const post = (headers: Record<string, string> = { authorization: 'Bearer good-jwt' }, payload: Record<string, unknown> = { voice_session_id: SESSION, board_id: BOARD, anchor_edge_id: EDGE }) =>
    app.inject({ method: 'POST', url: '/api/voice-agent-token', headers, payload })
  return { deps, lines, order, post }
}

describe('POST /api/voice-agent-token: the pipeline label', () => {
  it('labels the session and records the conversation the WebRTC mint named, before the credential goes out', async () => {
    const { deps, order, post } = tokenRoute()
    const res = await post()
    expect(res.json()).toMatchObject({ pipeline: 'agents', connection: 'webrtc', conversation_id: CONV })
    expect(deps.stampSession).toHaveBeenCalledExactlyOnceWith(SESSION, CONV)
    expect(order).toEqual(['mint', 'stamp'])
  })

  it('labels the session without a conversation id on the signed-URL fallback', async () => {
    const { deps, post } = tokenRoute({}, { token: () => new Response('nope', { status: 401 }) })
    expect((await post()).json()).toMatchObject({ pipeline: 'agents', connection: 'websocket', conversation_id: null })
    expect(deps.stampSession).toHaveBeenCalledExactlyOnceWith(SESSION, null)
  })

  it('labels with no id when the WebRTC mint did not name the conversation', async () => {
    const { deps, post } = tokenRoute({}, { token: () => json(200, { token: 'lk_tok' }) })
    expect((await post()).json()).toMatchObject({ pipeline: 'agents', connection: 'webrtc' })
    expect(deps.stampSession).toHaveBeenCalledExactlyOnceWith(SESSION, null)
  })

  it('answers "app" and hands out no credential when the row cannot be labelled', async () => {
    const { lines, post } = tokenRoute({ stampSession: vi.fn(async () => Promise.reject(new Error('voice_sessions stamp: column "pipeline" does not exist'))) })
    const res = await post()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ pipeline: 'app', reason: 'stamp_failed' })
    expect(res.body).not.toContain('lk_tok')
    expect(lines.find((l) => l.event === 'voice.agent_token.app')).toMatchObject({ reason: 'stamp_failed', detail: 'voice_sessions stamp: column "pipeline" does not exist', level: 50 })
  })

  it('labels nothing unless the answer is "agents"', async () => {
    const cases: Partial<VoiceAgentTokenDeps>[] = [
      { getEnv: () => ({ ...ENV, pipeline: undefined }) },
      { getEnv: () => ({ ...ENV, customLlmEnabled: '0' }) },
      { getSession: vi.fn(async () => ({ userId: 'eeeeeeee-5555-4555-8555-555555555555', anchorEdgeId: EDGE, endedAt: null })) },
      { getSession: vi.fn(async () => ({ userId: USER, anchorEdgeId: EDGE, endedAt: '2026-12-10T10:00:00Z' })) },
      { getSession: vi.fn(async () => ({ userId: USER, anchorEdgeId: null, endedAt: null })) },
      { fetchImpl: (async () => new Response('down', { status: 500 })) as unknown as typeof fetch },
    ]
    for (const overrides of cases) {
      const { deps, post } = tokenRoute(overrides)
      const res = await post({ authorization: 'Bearer good-jwt' }, { voice_session_id: SESSION, board_id: BOARD })
      expect(res.json().pipeline === 'agents', JSON.stringify(res.json())).toBe(false)
      expect(deps.stampSession).not.toHaveBeenCalled()
    }
    const unauthenticated = tokenRoute()
    expect((await unauthenticated.post({})).statusCode).toBe(401)
    expect(unauthenticated.deps.stampSession).not.toHaveBeenCalled()
  })
})
