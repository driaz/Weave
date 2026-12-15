import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryStore, loadUserDeposits, loadVoicePrompts, supabaseSessionReads } from '../customLlm/deps'
import { translateStream, type StreamSummary } from '../customLlm/openaiStream'
import * as server from '../customLlm/retrieval'
import {
  CUSTOM_LLM_MODEL,
  buildCachedPrompt,
  buildSystem,
  memoryKey,
  readMessages,
  registerCustomLlmRoute,
  type CustomLlmDeps,
} from '../customLlm/route'
import type { SessionContext } from '../customLlm/sessionContext'
import { signSessionToken, type SessionClaims } from '../customLlm/sessionToken'
import { buildSystemBlocks } from '../../../src/services/voice/buildSystemPrompt'
import { toSystemParam } from '../../../src/services/voice/conversationOrchestrator'
import { DEPOSIT_K, scoreDeposits } from '../../../src/services/voice/depositRetrieval'
import * as client from '../../../src/services/voice/retrievalContext'

const BOARD = '11111111-2222-4333-8444-555555555555'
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
/** What the session's anchor edge loads to. No edge embedding and no snapshot unless a test says so. */
const CONTEXT: SessionContext = {
  connectionContext: 'Restraint — both treat holding back as nerve.',
  nodeContent: 'Node 1 (text): A\nA body\n\nNode 2 (text): B\nB body',
  recentThinking: null,
  excludedNodeIds: ['a', 'b', 'c'],
  liveNodeIds: ['a', 'b', 'c', 'n1', 'n2', 'n3'],
  edgeVector: null,
}
const PROMPTS = { role: 'ROLE', cadenceOpening: 'OPENING', cadenceFollowup: 'FOLLOWUP' }
const repoFile = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')
/** The app's own stable block for the same edge: what the endpoint must send, byte for byte. */
const stable = (cadence: string, recentThinking?: string) =>
  buildSystemBlocks({ role: 'ROLE', cadence, recentThinking, connectionContext: CONTEXT.connectionContext, nodeContent: CONTEXT.nodeContent })[1]

const NODES: server.NodeRow[] = [
  { ref_id: 'n1', content: 'A post about courage expanding or shrinking your life.', similarity: 0.8 },
  { ref_id: 'n2', content: `${'Long sentence here. '.repeat(40)}`, similarity: 0.6 },
  { ref_id: 'n3', content: 'Below the floor.', similarity: 0.49 },
]
const DEPOSITS: server.DepositRow[] = [
  { id: 'd1', body: 'They kept circling back to restraint as a form of nerve.', embedding: [1, 0] },
  { id: 'd2', body: 'An unrelated deposit.', embedding: [0, 1] },
]

const sseEvent = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`
const ANTHROPIC_EVENTS = [
  { type: 'message_start', message: { usage: { input_tokens: 12, cache_read_input_tokens: 900 } } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' there.' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
]

/** An Anthropic SSE body split at awkward byte boundaries. */
function anthropicBody(events: Record<string, unknown>[] = ANTHROPIC_EVENTS): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(events.map(sseEvent).join(''))
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 37) controller.enqueue(bytes.slice(i, i + 37))
      controller.close()
    },
  })
}

function build(overrides: Partial<CustomLlmDeps> = {}, env: Partial<ReturnType<CustomLlmDeps['getEnv']>> = {}) {
  const deps = {
    getEnv: () => ({ pipeline: 'agents', key: KEY, sessionSecret: SECRET, ...env }),
    prompts: PROMPTS,
    embedQuery: vi.fn(async () => [1, 0]),
    matchNodes: vi.fn(async () => NODES),
    loadContext: vi.fn(async () => CONTEXT),
    loadDeposits: vi.fn(async () => DEPOSITS),
    callAnthropic: vi.fn(async () => new Response(anthropicBody())),
    memory: createMemoryStore(),
    ...overrides,
  } satisfies CustomLlmDeps
  const app = Fastify()
  registerCustomLlmRoute(app, deps)
  return { app, deps }
}

// Every request carries a valid session token unless a test passes its own: without one the route refuses.
const post = (
  app: ReturnType<typeof Fastify>,
  messages: unknown,
  headers: Record<string, string> = { 'x-weave-llm-key': KEY },
  extra: Record<string, unknown> = {},
) =>
  app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'x-weave-session': TOKEN, ...headers },
    payload: { model: 'ignored', messages, stream: true, temperature: 0.3, ...extra },
  })

const frames = (body: string) =>
  body
    .split('\n\n')
    .filter(Boolean)
    .map((f) => f.replace(/^data: /, ''))

type Sent = { system: { text: string; cache_control?: unknown }[]; messages: { role: string; content: string }[] } & Record<string, unknown>
const sentBody = (deps: { callAnthropic: ReturnType<typeof vi.fn> }, call = 0) => deps.callAnthropic.mock.calls[call]?.[0] as Sent

describe('parity with the client voice path', () => {
  it('keeps the retrieval constants and framing in step', () => {
    expect(server.NODE_FLOOR).toBe(client.RETRIEVAL_FLOOR)
    expect(server.NODE_K).toBe(client.RETRIEVAL_K)
    expect(server.DEPOSIT_K).toBe(DEPOSIT_K)
    expect(server.BLEND_CURRENT).toBe(client.BLEND_CURRENT)
    expect(server.BLEND_PRIOR).toBe(client.BLEND_PRIOR)
    expect(server.WORKING_MEMORY_MAX_CHARS).toBe(client.WORKING_MEMORY_MAX_CHARS)
    expect(server.RELATED_MATERIAL_FRAMING).toBe(client.RELATED_MATERIAL_FRAMING)
    expect(server.WORKING_MEMORY_FRAMING).toBe(client.WORKING_MEMORY_FRAMING)
  })

  it('uses the model the voice path uses', () => {
    expect(repoFile('src/services/voice/conversationOrchestrator.ts')).toContain(`const MODEL = '${CUSTOM_LLM_MODEL}'`)
  })

  it('ships byte-identical copies of the voice prompts', () => {
    const prompts = loadVoicePrompts()
    expect(prompts?.role).toBe(repoFile('prompts/role.txt'))
    expect(prompts?.cadenceOpening).toBe(repoFile('prompts/cadence-opening.txt'))
    expect(prompts?.cadenceFollowup).toBe(repoFile('prompts/cadence-followup.txt'))
  })

  it('formats bullets, blends and ranks like the client', () => {
    for (const row of NODES) expect(server.formatBullet(row.content)).toBe(client.formatRetrievalBullet(row.content))
    expect(server.blendQueryVectors([1, 2], [3, 4])).toEqual(client.blendQueryVectors([1, 2], [3, 4]))
    expect(server.blendQueryVectors([1, 2], null)).toEqual([1, 2])
    const corpus = DEPOSITS.map((d) => ({ ...d, sessionId: 's', type: 'deposit', sourceBoard: null }))
    expect(server.rankDeposits(DEPOSITS, [0.2, 0.9]).map((d) => d.id)).toEqual(scoreDeposits(corpus, [0.2, 0.9]).map((d) => d.id))
  })

  it('renders the same volatile block as buildSystemBlocks over two turns', () => {
    // Turn 1: nothing surfaced before; nodes above the floor are RELATED MATERIAL.
    const first = server.planTurn(server.EMPTY_MEMORY, NODES, DEPOSITS, [1, 0])
    const related = client.buildRelatedMaterial([NODES[0], NODES[1]] as client.RetrievalRow[]) ?? undefined
    const base = { role: 'r', cadence: 'c', connectionContext: 'x', nodeContent: 'y' }
    expect(first.volatile).toBe(buildSystemBlocks({ ...base, relatedMaterial: related })[2])
    expect(first.counts).toEqual({ relatedNodes: 2, admittedDeposits: 2, memoryBullets: 0, nodesReturned: 3, nodesAboveFloor: 2, nodesAlreadySurfaced: 0, nodesDropped: 0 })

    // Turn 2: the same rows come back; nothing is new, everything is SURFACED.
    const memory = new Map<string, client.WorkingMemoryEntry>()
    client.admitToWorkingMemory(memory, [NODES[0], NODES[1]].map((n) => ({ refType: 'node' as const, refId: n!.ref_id, sourceBoard: BOARD, content: n!.content })), 1)
    client.admitToWorkingMemory(memory, DEPOSITS.map((d) => ({ refType: 'deposit' as const, refId: d.id, sourceBoard: 'unresolved', content: d.body })), 2)
    const second = server.planTurn(first.next, NODES, DEPOSITS, [0, 1])
    const surfaced = client.buildWorkingMemoryBlock([...memory.values()]) ?? undefined
    expect(second.volatile).toBe(buildSystemBlocks({ ...base, workingMemory: surfaced })[2])
    expect(second.next.bullets).toEqual(first.next.bullets)
    expect(second.next.lastUserVector).toEqual([0, 1])
    // The log says why nothing was new: both rows above the floor had already surfaced.
    expect(second.counts).toMatchObject({ relatedNodes: 0, nodesReturned: 3, nodesAboveFloor: 2, nodesAlreadySurfaced: 2 })
  })

  it('differs from the client block by the cross-board band and nothing else', () => {
    // The client voice path has no cross-board band. With no rows handed in
    // (every assertion above), the server renders the client's bytes; with
    // rows, taking the band's own lines back out leaves the client's bytes.
    const cross: server.CrossBoardRow[] = [
      { key: 'other-board:n1', boardName: 'Philosophy and Art', content: 'A card saved on another board.', embedding: [1, 0], similarity: 0.9 },
    ]
    const band = `\n\n${server.CROSS_BOARD_FRAMING}\n- [Philosophy and Art] A card saved on another board.`
    const base = { role: 'r', cadence: 'c', connectionContext: 'x', nodeContent: 'y' }
    const related = client.buildRelatedMaterial([NODES[0], NODES[1]] as client.RetrievalRow[]) ?? undefined
    const first = server.planTurn(server.EMPTY_MEMORY, NODES, DEPOSITS, [1, 0], cross)
    expect(first.volatile.split(band)).toHaveLength(2)
    expect(first.volatile.replace(band, '')).toBe(buildSystemBlocks({ ...base, relatedMaterial: related })[2])
    // The existing counts are untouched: the band reports beside them.
    expect(first.counts).toEqual(server.planTurn(server.EMPTY_MEMORY, NODES, DEPOSITS, [1, 0]).counts)

    // Next turn the card is in memory: SURFACED differs from the client's by its one bullet.
    const second = server.planTurn(first.next, NODES, DEPOSITS, [0, 1], cross)
    const bullet = '\n- [Philosophy and Art] A card saved on another board.'
    expect(second.volatile.split(bullet)).toHaveLength(2)
    expect(second.volatile.replace(bullet, '')).toBe(server.planTurn(server.planTurn(server.EMPTY_MEMORY, NODES, DEPOSITS, [1, 0]).next, NODES, DEPOSITS, [0, 1]).volatile)
  })

  it('lays the system blocks out like toSystemParam', () => {
    const blocks = buildSystemBlocks({ role: 'ROLE', cadence: 'FOLLOWUP', connectionContext: CONTEXT.connectionContext, nodeContent: CONTEXT.nodeContent })
    const ours = buildSystem(PROMPTS, { opening: false, context: CONTEXT, volatile: '\n\nV' })
    expect(ours).toEqual(toSystemParam([blocks[0], blocks[1], '\n\nV']))
  })
})

describe('planTurn', () => {
  it('drops the oldest bullets past the working-memory cap', () => {
    const prior = { ...server.EMPTY_MEMORY, bullets: Array.from({ length: 14 }, (_, i) => `- ${String(i).padStart(2, '0')}${'x'.repeat(596)}`) }
    const plan = server.planTurn(prior, [], [{ id: 'new', body: 'fresh deposit', embedding: [1] }], [1])
    const total = plan.next.bullets.reduce((n, b) => n + b.length, 0)
    expect(total).toBeLessThanOrEqual(server.WORKING_MEMORY_MAX_CHARS)
    expect(plan.next.bullets.at(-1)).toBe('- fresh deposit')
    expect(plan.next.bullets[0]).not.toBe(prior.bullets[0])
  })

  it('counts only new nodes against the cap, so surfaced ones cannot crowd them out', () => {
    const row = (i: number): server.NodeRow => ({ ref_id: `n${String(i)}`, content: `Card number ${String(i)}.`, similarity: 0.9 - i * 0.01 })
    // The six best rows surfaced on an earlier turn; three more clear the floor behind them.
    const seen = Array.from({ length: server.NODE_K }, (_, i) => row(i))
    const prior = { ...server.EMPTY_MEMORY, seenNodes: seen.map((r) => r.ref_id) }
    const plan = server.planTurn(prior, [...seen, row(6), row(7), row(8)], [], [1])
    expect(plan.volatile).toContain('RELATED MATERIAL')
    for (const i of [6, 7, 8]) expect(plan.volatile).toContain(`Card number ${String(i)}.`)
    expect(plan.next.seenNodes).toHaveLength(server.NODE_K + 3)
    expect(plan.counts).toMatchObject({ relatedNodes: 3, nodesReturned: 9, nodesAboveFloor: 9, nodesAlreadySurfaced: 6 })
  })

  it('never surfaces more than NODE_K new nodes in one turn', () => {
    const rows = Array.from({ length: server.NODE_K + 2 }, (_, i): server.NodeRow => ({ ref_id: `n${String(i)}`, content: `Card number ${String(i)}.`, similarity: 0.9 - i * 0.01 }))
    const plan = server.planTurn(server.EMPTY_MEMORY, rows, [], [1])
    expect(plan.counts.relatedNodes).toBe(server.NODE_K)
    expect(plan.next.seenNodes).toEqual(rows.slice(0, server.NODE_K).map((r) => r.ref_id))
    expect(plan.volatile).not.toContain(`Card number ${String(server.NODE_K)}.`)
  })

  describe('a node whose bullet the cap dropped', () => {
    // Each bullet is 600 characters: thirteen fit under the cap and a fourteenth pushes the oldest out.
    const wide = (id: string): server.NodeRow => ({ ref_id: id, content: `${id} ${'x'.repeat(598 - id.length - 1)}`, similarity: 0.9 })
    const deposit = (id: string): server.DepositRow => ({ id, body: `${id} ${'y'.repeat(598 - id.length - 1)}`, embedding: [1] })
    const crowd = ['a', 'b', 'c', 'd', 'e', 'f'].map(wide)
    const fillers = ['f0', 'f1', 'f2', 'f3', 'f4', 'f5'].map(deposit)
    const oldBullet = server.formatBullet(wide('old').content)
    /** `old` surfaces first; six nodes and six deposits fill memory to the cap; one more deposit pushes `old` out. */
    const afterDrop = (start: (m: server.TurnMemory) => server.TurnMemory = (m) => m) => {
      const first = server.planTurn(server.EMPTY_MEMORY, [wide('old')], [], [1])
      const full = server.planTurn(start(first.next), [wide('old'), ...crowd], fillers, [1])
      return { first, full, dropped: server.planTurn(full.next, [], [deposit('last')], [1]) }
    }

    it('leaves the seen set with its bullet and is counted on the turn line', () => {
      const { first, full, dropped } = afterDrop()
      expect(first.next.seenNodes).toEqual(['old'])
      expect(full.next.bullets).toHaveLength(13)
      expect(full.next.seenNodes).toContain('old')
      expect(full.counts).toMatchObject({ relatedNodes: 6, nodesAlreadySurfaced: 1, nodesDropped: 0 })
      expect(dropped.next.bullets).toHaveLength(13)
      expect(dropped.next.bullets).not.toContain(oldBullet)
      expect(dropped.next.seenNodes).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
      expect(dropped.counts.nodesDropped).toBe(1)
      // Every bullet still in memory has its node beside it; deposits have none.
      expect(dropped.next.bulletNodes).toHaveLength(dropped.next.bullets.length)
      expect(dropped.next.bulletNodes?.filter((n) => n !== null)).toEqual(dropped.next.seenNodes)
    })

    it('surfaces again as RELATED MATERIAL on a later turn where it clears the floor', () => {
      const again = server.planTurn(afterDrop().dropped.next, [wide('old'), wide('a')], [], [1])
      expect(again.volatile.split('SURFACED THIS SESSION')[0]).toContain(oldBullet)
      expect(again.counts).toMatchObject({ relatedNodes: 1, nodesAlreadySurfaced: 1 })
      expect(again.next.seenNodes).toContain('old')
    })

    it('stays out while it is below the floor', () => {
      const again = server.planTurn(afterDrop().dropped.next, [{ ...wide('old'), similarity: server.NODE_FLOOR - 0.01 }], [], [1])
      expect(again.volatile).not.toContain('RELATED MATERIAL')
      expect(again.next.seenNodes).not.toContain('old')
    })

    it('does not release a deposit: a dropped deposit is still seen and is not admitted again', () => {
      const first = server.planTurn(server.EMPTY_MEMORY, [], [deposit('dep')], [1])
      const full = server.planTurn(first.next, crowd, fillers, [1])
      const dropped = server.planTurn(full.next, [], [deposit('last')], [1])
      expect(dropped.next.bullets).not.toContain(server.formatBullet(deposit('dep').body))
      expect(dropped.next.seenDeposits).toContain('dep')
      const again = server.planTurn(dropped.next, [], [deposit('dep')], [1])
      expect(again.counts.admittedDeposits).toBe(0)
    })

    it('leaves a memory written before bulletNodes existed as it was: its nodes stay seen', () => {
      const { dropped } = afterDrop((m) => ({ bullets: m.bullets, seenNodes: m.seenNodes, seenDeposits: m.seenDeposits, lastUserVector: m.lastUserVector }))
      expect(dropped.next.bullets).not.toContain(oldBullet)
      expect(dropped.next.seenNodes).toContain('old')
      expect(dropped.counts.nodesDropped).toBe(0)
      expect(dropped.next.bulletNodes).toHaveLength(dropped.next.bullets.length)
    })
  })
})

describe('readMessages', () => {
  it('separates system text, flattens content parts and drops empty or tool messages', () => {
    const out = readMessages([
      { role: 'system', content: 'Edge context.' },
      { role: 'assistant', content: 'Hi.' },
      { role: 'tool', content: 'ignored' },
      { role: 'user', content: [{ type: 'text', text: 'What about ' }, { type: 'text', text: 'courage?' }] },
      { role: 'assistant', content: '   ' },
    ])
    expect(out.sessionContext).toBe('Edge context.')
    expect(out.history).toEqual([
      { role: 'user', content: 'Begin.' },
      { role: 'assistant', content: 'Hi.' },
      { role: 'user', content: 'What about courage?' },
    ])
  })

  it('opens with the trigger when there is no history at all', () => {
    expect(readMessages([{ role: 'system', content: 's' }]).history).toEqual([{ role: 'user', content: 'Begin.' }])
  })
})

describe('translateStream', () => {
  const meta = { id: 'chatcmpl-1', model: CUSTOM_LLM_MODEL, created: 1 }
  const fresh = (): StreamSummary => ({ usage: {}, stopReason: null, textChars: 0 })

  it('emits a role chunk, text chunks, a finish chunk and [DONE]', async () => {
    const summary = fresh()
    const marks = { onFirstDelta: vi.fn(), onFirstText: vi.fn() }
    let out = ''
    for await (const frame of translateStream(anthropicBody(), meta, summary, marks)) out += frame
    const parsed = frames(out)
    expect(parsed.at(-1)).toBe('[DONE]')
    const chunks = parsed.slice(0, -1).map((f) => JSON.parse(f) as { object: string; id: string; model: string; choices: { index: number; delta: Record<string, unknown>; finish_reason: string | null }[] })
    expect(chunks.every((c) => c.object === 'chat.completion.chunk' && c.id === 'chatcmpl-1' && c.model === CUSTOM_LLM_MODEL)).toBe(true)
    expect(chunks.map((c) => c.choices[0]?.delta)).toEqual([{ role: 'assistant', content: '' }, { content: 'Hello' }, { content: ' there.' }, {}])
    expect(chunks.map((c) => c.choices[0]?.finish_reason)).toEqual([null, null, null, 'stop'])
    expect(summary).toEqual({ usage: { input_tokens: 12, cache_read_input_tokens: 900, output_tokens: 7 }, stopReason: 'end_turn', textChars: 12 })
    expect(marks.onFirstDelta).toHaveBeenCalledExactlyOnceWith('thinking_delta')
    expect(marks.onFirstText).toHaveBeenCalledOnce()
  })

  it('maps max_tokens and refusal to OpenAI finish reasons', async () => {
    for (const [stop, finish] of [['max_tokens', 'length'], ['refusal', 'content_filter']] as const) {
      const events = [{ type: 'message_delta', delta: { stop_reason: stop } }, { type: 'message_stop' }]
      let out = ''
      for await (const frame of translateStream(anthropicBody(events), meta, fresh())) out += frame
      expect(out).toContain(`"finish_reason":"${finish}"`)
    }
  })

  it('throws on an error event and on a stream cut before message_stop', async () => {
    const drain = async (events: Record<string, unknown>[]) => {
      for await (const _ of translateStream(anthropicBody(events), meta, fresh())) void _
    }
    await expect(drain([{ type: 'error', error: { message: 'overloaded' } }])).rejects.toThrow('overloaded')
    await expect(drain(ANTHROPIC_EVENTS.slice(0, 3))).rejects.toThrow('without message_stop')
  })
})

describe('POST /v1/chat/completions', () => {
  it('is 404 unless VOICE_PIPELINE is exactly "agents"', async () => {
    for (const pipeline of [undefined, '', 'app', '1', 'true', 'AGENTS', ' agents']) {
      const { app, deps } = build({}, { pipeline })
      expect((await post(app, [{ role: 'user', content: 'hi' }])).statusCode).toBe(404)
      expect(deps.callAnthropic).not.toHaveBeenCalled()
    }
  })

  it('is 401 without the shared secret, and accepts it as a header or a bearer token', async () => {
    const { app, deps } = build()
    const messages = [{ role: 'user', content: 'hi' }]
    expect((await post(app, messages, {})).statusCode).toBe(401)
    expect((await post(app, messages, { 'x-weave-llm-key': 'wrong' })).statusCode).toBe(401)
    expect((await post(app, messages, { authorization: 'Bearer wrong' })).statusCode).toBe(401)
    expect(deps.callAnthropic).not.toHaveBeenCalled()
    expect((await post(app, messages, { 'x-weave-llm-key': KEY })).statusCode).toBe(200)
    expect((await post(app, messages, { authorization: `Bearer ${KEY}` })).statusCode).toBe(200)
  })

  it('is 401 when no key is configured, 500 without a session secret, 503 without prompts', async () => {
    expect((await post(build({}, { key: undefined }).app, [])).statusCode).toBe(401)
    expect((await post(build({}, { sessionSecret: undefined }).app, [])).statusCode).toBe(500)
    expect((await post(build({}, { sessionSecret: 'too-short' }).app, [])).statusCode).toBe(500)
    expect((await post(build({ prompts: null }).app, [])).statusCode).toBe(503)
  })

  it('rejects a history that ends on an assistant message', async () => {
    const { app } = build()
    const res = await post(app, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }])
    expect(res.statusCode).toBe(400)
  })

  it('streams OpenAI chunks ending in [DONE] and sends the voice-path request shape', async () => {
    const { app, deps } = build()
    const res = await post(app, [
      { role: 'system', content: 'Edge: restraint as nerve.' },
      { role: 'assistant', content: 'Opening line.' },
      { role: 'user', content: 'Tell me about courage.' },
    ])
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/event-stream')
    const parsed = frames(res.body)
    expect(parsed.at(-1)).toBe('[DONE]')
    expect(parsed.slice(0, -1).map((f) => (JSON.parse(f) as { choices: { delta: { content?: string } }[] }).choices[0]?.delta.content ?? '').join('')).toBe('Hello there.')

    expect(deps.embedQuery).toHaveBeenCalledExactlyOnceWith('Tell me about courage.', expect.any(AbortSignal))
    expect(deps.matchNodes).toHaveBeenCalledExactlyOnceWith(
      { queryVector: [1, 0], boardId: BOARD, cap: server.NODE_K, excludedNodeIds: CONTEXT.excludedNodeIds, liveNodeIds: CONTEXT.liveNodeIds },
      expect.any(AbortSignal),
    )

    const sent = sentBody(deps)
    expect(sent).toMatchObject({
      model: CUSTOM_LLM_MODEL,
      max_tokens: 4096,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      stream: true,
    })
    expect(sent).not.toHaveProperty('temperature')
    // Stable blocks carry the cache breakpoints; the working-memory block is last and unmarked.
    expect(sent.system).toHaveLength(3)
    expect(sent.system[0]).toEqual({ type: 'text', text: 'ROLE\n\n---\n\n', cache_control: { type: 'ephemeral' } })
    // The edge's context comes from the session, not from the agent's system prompt.
    expect(sent.system[1]).toEqual({ type: 'text', text: stable('FOLLOWUP'), cache_control: { type: 'ephemeral' } })
    expect(JSON.stringify(sent)).not.toContain('Edge: restraint as nerve.')
    expect(sent.system[2]?.cache_control).toBeUndefined()
    expect(sent.system[2]?.text).toContain('RELATED MATERIAL')
    expect(sent.system[2]?.text).toContain('courage expanding or shrinking')
    expect(sent.system[2]?.text).not.toContain('Below the floor')
    expect(sent.messages).toEqual([
      { role: 'user', content: 'Begin.' },
      { role: 'assistant', content: 'Opening line.' },
      { role: 'user', content: 'Tell me about courage.' },
    ])
  })

  it('carries working memory from one turn to the next and keeps the stable blocks byte-identical', async () => {
    const { app, deps } = build()
    const turn1 = [{ role: 'assistant', content: 'Opening.' }, { role: 'user', content: 'First thought.' }]
    await post(app, turn1)
    deps.embedQuery.mockResolvedValueOnce([0, 1])
    await post(app, [...turn1, { role: 'assistant', content: 'Reply.' }, { role: 'user', content: 'Second thought.' }])

    const first = sentBody(deps, 0)
    const second = sentBody(deps, 1)
    expect(second.system.slice(0, 2)).toEqual(first.system.slice(0, 2))
    const volatile = second.system[2]?.text ?? ''
    expect(volatile).not.toContain('RELATED MATERIAL')
    expect(volatile).toContain('SURFACED THIS SESSION')
    expect(volatile).toContain('courage expanding or shrinking')
    expect(volatile).toContain('restraint as a form of nerve')
    // Follow-up query: this turn blended with the prior user vector.
    expect(deps.matchNodes.mock.calls[1]?.[0].queryVector).toEqual(server.blendQueryVectors([0, 1], [1, 0]))
    // Two nodes surfaced on the first turn, so the second asks for two rows more than the cap.
    expect(deps.matchNodes.mock.calls.map((c) => c[0].cap)).toEqual([server.NODE_K, server.NODE_K + 2])
    // A different call with a different first utterance starts from nothing.
    await post(app, [{ role: 'assistant', content: 'Opening.' }, { role: 'user', content: 'Unrelated call.' }])
    expect(sentBody(deps, 2).system[2]?.text).not.toContain('SURFACED THIS SESSION')
  })

  it('uses the opening cadence and skips retrieval when the user has not spoken and the edge has no embedding', async () => {
    const { app, deps } = build()
    expect((await post(app, [{ role: 'system', content: 'ctx' }])).statusCode).toBe(200)
    expect(deps.embedQuery).not.toHaveBeenCalled()
    expect(deps.matchNodes).not.toHaveBeenCalled()
    const sent = sentBody(deps)
    expect(sent.system).toHaveLength(2)
    expect(sent.system[1]?.text).toBe(stable('OPENING'))
    expect(sent.messages).toEqual([{ role: 'user', content: 'Begin.' }])
  })

  it('answers without retrieval when the embed fails, a band fails, or retrieval is slow', async () => {
    const messages = [{ role: 'user', content: 'hi' }]
    const cases: Partial<CustomLlmDeps>[] = [
      { embedQuery: vi.fn(async () => Promise.reject(new Error('gemini down'))) },
      { matchNodes: vi.fn(async () => Promise.reject(new Error('rpc down'))), loadDeposits: vi.fn(async () => Promise.reject(new Error('view down'))) },
      { embedQuery: vi.fn(() => new Promise<number[]>(() => {})), retrievalTimeoutMs: 20 },
    ]
    for (const overrides of cases) {
      const { app, deps } = build(overrides)
      const res = await post(app, messages)
      expect(res.statusCode).toBe(200)
      expect(frames(res.body).at(-1)).toBe('[DONE]')
      expect(sentBody(deps).system).toHaveLength(2)
    }
  })

  it('asks for fast mode only when the flag is set, and falls back to standard speed on a 429', async () => {
    const messages = [{ role: 'user', content: 'hi' }]
    const off = build()
    await post(off.app, messages)
    expect(sentBody(off.deps)).not.toHaveProperty('speed')

    const on = build({}, { fast: '1' })
    await post(on.app, messages)
    expect(sentBody(on.deps).speed).toBe('fast')
    expect(on.deps.callAnthropic).toHaveBeenCalledOnce()

    const limited = build({}, { fast: '1' })
    limited.deps.callAnthropic.mockResolvedValueOnce(new Response('{}', { status: 429 }))
    const res = await post(limited.app, messages)
    expect(res.statusCode).toBe(200)
    expect(frames(res.body).at(-1)).toBe('[DONE]')
    expect(sentBody(limited.deps, 0).speed).toBe('fast')
    expect(sentBody(limited.deps, 1)).not.toHaveProperty('speed')
  })

  it('is 502 when Anthropic refuses the request or cannot be reached', async () => {
    const refused = build({ callAnthropic: vi.fn(async () => new Response('{"error":"bad"}', { status: 400 })) })
    expect((await post(refused.app, [{ role: 'user', content: 'hi' }])).statusCode).toBe(502)
    const down = build({ callAnthropic: vi.fn(async () => Promise.reject(new Error('econnreset'))) })
    expect((await post(down.app, [{ role: 'user', content: 'hi' }])).statusCode).toBe(502)
  })

  it('closes the stream with a finish chunk and [DONE] when Anthropic errors mid-stream', async () => {
    const events = [...ANTHROPIC_EVENTS.slice(0, 3), { type: 'error', error: { message: 'overloaded' } }]
    const { app } = build({ callAnthropic: vi.fn(async () => new Response(anthropicBody(events))) })
    const parsed = frames((await post(app, [{ role: 'user', content: 'hi' }])).body)
    expect(parsed.at(-1)).toBe('[DONE]')
    expect(parsed.at(-2)).toContain('"finish_reason":"stop"')
    expect(parsed.join('')).toContain('Hello')
  })

  describe('with CUSTOM_LLM_PROMPT_CACHE=1', () => {
    type Block = { type: string; text: string; cache_control?: unknown }
    type CachedSent = { system: Block[]; messages: { role: string; content: Block[] }[] }
    const cached = (deps: { callAnthropic: ReturnType<typeof vi.fn> }, call = 0) => deps.callAnthropic.mock.calls[call]?.[0] as CachedSent
    const turn1 = [
      { role: 'system', content: 'Edge: restraint as nerve.' },
      { role: 'assistant', content: 'Opening line.' },
      { role: 'user', content: 'Tell me about courage.' },
    ]

    it('orders the request system → prior history → working memory → latest user message', async () => {
      const { app, deps } = build({}, { promptCache: '1' })
      await post(app, turn1)
      const sent = cached(deps)
      // The system prompt is the two stable blocks only: nothing in it changes between turns.
      expect(sent.system).toEqual([
        { type: 'text', text: 'ROLE\n\n---\n\n', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: stable('FOLLOWUP'), cache_control: { type: 'ephemeral' } },
      ])
      expect(sent.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
      expect(sent.messages[0]?.content).toEqual([{ type: 'text', text: 'Begin.' }])
      // The second breakpoint closes the prior history.
      expect(sent.messages[1]?.content).toEqual([{ type: 'text', text: 'Opening line.', cache_control: { type: 'ephemeral' } }])
      // The working-memory block sits in the latest turn, ahead of what the user said, unmarked.
      const latest = sent.messages[2]?.content ?? []
      expect(latest).toHaveLength(2)
      expect(latest[0]?.text.startsWith('---\n\nRELATED MATERIAL')).toBe(true)
      expect(latest[0]?.text).toContain('courage expanding or shrinking')
      expect(latest[1]).toEqual({ type: 'text', text: 'Tell me about courage.' })
      expect(latest.some((b) => b.cache_control)).toBe(false)
    })

    it('sends the same model, retrieval and memory as the default layout: only the position moves', async () => {
      const on = build({}, { promptCache: '1' })
      const off = build()
      await post(on.app, turn1)
      await post(off.app, turn1)
      const rest = (sent: Sent) => Object.fromEntries(Object.entries(sent).filter(([k]) => k !== 'system' && k !== 'messages'))
      expect(rest(sentBody(on.deps))).toEqual(rest(sentBody(off.deps)))
      expect(on.deps.matchNodes.mock.calls).toEqual(off.deps.matchNodes.mock.calls)
      expect(cached(on.deps).messages[2]?.content[0]?.text).toBe(sentBody(off.deps).system[2]?.text.trim())
    })

    it('re-sends everything up to the previous breakpoint byte for byte on the next turn', async () => {
      const { app, deps } = build({}, { promptCache: '1' })
      await post(app, turn1)
      deps.embedQuery.mockResolvedValueOnce([0, 1])
      await post(app, [...turn1, { role: 'assistant', content: 'Reply.' }, { role: 'user', content: 'Second thought.' }])
      const first = cached(deps, 0)
      const second = cached(deps, 1)
      // What a cache entry is keyed on: the content, with the breakpoint markers set aside.
      const bare = (messages: CachedSent['messages']) => messages.map((m) => ({ role: m.role, content: m.content.map(({ type, text }) => ({ type, text })) }))
      expect(second.system).toEqual(first.system)
      expect(bare(second.messages.slice(0, 2))).toEqual(bare(first.messages.slice(0, 2)))
      // Last turn's user message is history now: its words only, the memory block it carried is gone.
      expect(second.messages[2]?.content).toEqual([{ type: 'text', text: 'Tell me about courage.' }])
      // The breakpoint has moved to the end of the new prior history, and there is only one in the messages.
      expect(second.messages[3]?.content).toEqual([{ type: 'text', text: 'Reply.', cache_control: { type: 'ephemeral' } }])
      expect(second.messages.flatMap((m) => m.content).filter((b) => b.cache_control)).toHaveLength(1)
      expect(second.messages[4]?.content[0]?.text).toContain('SURFACED THIS SESSION')
      expect(second.messages[4]?.content[1]).toEqual({ type: 'text', text: 'Second thought.' })
    })

    it('has no history breakpoint and no memory block on the opening turn', () => {
      const { system, messages } = buildCachedPrompt(PROMPTS, { opening: true, context: CONTEXT, volatile: '', history: [{ role: 'user', content: 'Begin.' }] })
      expect(system).toHaveLength(2)
      expect(messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Begin.' }] }])
    })

    it('logs the flag on the turn line', async () => {
      const lines: Record<string, unknown>[] = []
      const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
      registerCustomLlmRoute(app, build({}, { promptCache: '1' }).deps)
      await post(app, [{ role: 'user', content: 'hi' }])
      expect(lines.find((l) => l.event === 'custom_llm.turn')).toMatchObject({ promptCache: true })
    })
  })

  it('logs one custom_llm.turn line with the four timings', async () => {
    const lines: Record<string, unknown>[] = []
    const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
    const { deps } = build()
    registerCustomLlmRoute(app, deps)
    await post(app, [{ role: 'user', content: 'hi' }])
    const turn = lines.filter((l) => l.event === 'custom_llm.turn')
    expect(turn).toHaveLength(1)
    expect(turn[0]).toMatchObject({ outcome: 'completed', turn: 1, relatedNodes: 2, admittedDeposits: 2, nodesReturned: 3, nodesAboveFloor: 2, nodesAlreadySurfaced: 0, stopReason: 'end_turn', firstDeltaType: 'thinking_delta', retrievalFailures: [] })
    for (const field of ['retrievalMs', 'firstDeltaMs', 'firstTokenMs', 'streamEndMs', 'opusFirstDeltaMs', 'opusFirstTextMs']) expect(turn[0]?.[field]).toEqual(expect.any(Number))
    // Time to first Opus token is counted from the Anthropic request, so it cannot exceed the from-received figure.
    expect(turn[0]?.opusFirstTextMs as number).toBeLessThanOrEqual(turn[0]?.firstTokenMs as number)
    // Total input = uncached 12 + cache read 900 + cache write 0.
    expect(turn[0]).toMatchObject({ inputTokens: 912, cacheReadInputTokens: 900, cacheCreationInputTokens: 0 })
    expect(turn[0]?.usage).toMatchObject({ cache_read_input_tokens: 900 })
    expect(typeof turn[0]?.reqId).toBe('string')
  })

  it('aborts the Opus stream when the client disconnects', async () => {
    let upstreamSignal: AbortSignal | undefined
    const callAnthropic = vi.fn(async (_body: Record<string, unknown>, signal: AbortSignal) => {
      upstreamSignal = signal
      const encoder = new TextEncoder()
      // Sends one text delta, then stays open until the request is aborted.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(ANTHROPIC_EVENTS.slice(0, 3).map(sseEvent).join('')))
          signal.addEventListener('abort', () => controller.error(new Error('aborted')))
        },
      })
      return new Response(body)
    })
    const { app } = build({ callAnthropic })
    await app.listen({ host: '127.0.0.1', port: 0 })
    try {
      const client = new AbortController()
      const res = await fetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-weave-llm-key': KEY, 'x-weave-session': TOKEN },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }),
        signal: client.signal,
      })
      const reader = res.body!.getReader()
      let seen = ''
      while (!seen.includes('Hello')) seen += new TextDecoder().decode((await reader.read()).value)
      expect(upstreamSignal?.aborted).toBe(false)
      client.abort()
      await vi.waitFor(() => expect(upstreamSignal?.aborted).toBe(true))
    } finally {
      await app.close()
    }
  })
})

describe('memoryKey', () => {
  it('depends on the board and on every user utterance so far', () => {
    expect(memoryKey(BOARD, ['a', 'b'])).toBe(memoryKey(BOARD, ['a', 'b']))
    expect(memoryKey(BOARD, ['a', 'b'])).not.toBe(memoryKey(BOARD, ['a']))
    expect(memoryKey(BOARD, ['a'])).not.toBe(memoryKey('other', ['a']))
  })
})

describe('the per-session deposit read', () => {
  function fakeClient(tables: Record<string, { data?: unknown; error?: { message: string } }>) {
    const calls: { table: string; filter: [string, unknown] }[] = []
    const client = {
      from(table: string) {
        const result = { data: tables[table]?.data ?? null, error: tables[table]?.error ?? null }
        const query = {
          select: () => query,
          eq: (col: string, val: unknown) => (calls.push({ table, filter: [col, val] }), query),
          in: (col: string, val: unknown) => (calls.push({ table, filter: [col, val] }), query),
          maybeSingle: async () => result,
          then: (resolve: (r: typeof result) => unknown) => resolve(result),
        }
        return query
      },
    }
    return { client: client as unknown as SupabaseClient, calls }
  }
  const DEPOSIT_TABLES = {
    voice_sessions: { data: [{ id: 's1' }, { id: 's2' }] },
    real_voice_session_deposits: {
      data: [
        { id: 'd1', body: 'kept', embedding: '[0.1,0.2]' },
        { id: 'd2', body: 'bad embedding', embedding: 'nope' },
        { id: null, body: 'no id', embedding: [1, 2] },
      ],
    },
  }

  it("reads only the token user's deposits and drops unparseable rows", async () => {
    const { client, calls } = fakeClient(DEPOSIT_TABLES)
    expect(await loadUserDeposits(client, CLAIMS.userId)).toEqual([{ id: 'd1', body: 'kept', embedding: [0.1, 0.2] }])
    // The user comes from the token. The board's owner is not looked up any more.
    expect(calls).toEqual([
      { table: 'voice_sessions', filter: ['user_id', CLAIMS.userId] },
      { table: 'real_voice_session_deposits', filter: ['session_id', ['s1', 's2']] },
    ])
  })

  it('loads once per voice session, and again for another session', async () => {
    const { client, calls } = fakeClient(DEPOSIT_TABLES)
    const { loadDeposits } = supabaseSessionReads(client)
    expect(await loadDeposits(CLAIMS)).toHaveLength(1)
    await loadDeposits(CLAIMS)
    expect(calls).toHaveLength(2)
    await loadDeposits({ ...CLAIMS, sessionId: 'dddddddd-4444-4444-8444-444444444444' })
    expect(calls).toHaveLength(4)
  })

  it('reloads once the session entry has expired', async () => {
    const { client, calls } = fakeClient(DEPOSIT_TABLES)
    const { loadDeposits } = supabaseSessionReads(client, 0)
    await loadDeposits(CLAIMS)
    await loadDeposits(CLAIMS)
    expect(calls).toHaveLength(4)
  })

  it('throws on a read error and does not cache the failure', async () => {
    const { client, calls } = fakeClient({ voice_sessions: { error: { message: 'boom' } } })
    const { loadDeposits } = supabaseSessionReads(client)
    await expect(loadDeposits(CLAIMS)).rejects.toThrow('voice_sessions: boom')
    await expect(loadDeposits(CLAIMS)).rejects.toThrow('voice_sessions: boom')
    expect(calls).toHaveLength(2)
  })
})
