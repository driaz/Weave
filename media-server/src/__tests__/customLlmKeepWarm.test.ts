import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryStore } from '../customLlm/deps'
import { KEEP_WARM_INTERVAL_MS, KEEP_WARM_LINGER_MS, createKeepWarm, keepWarmIntervalMs } from '../customLlm/keepWarm'
import { registerCustomLlmRoute, type CustomLlmDeps } from '../customLlm/route'
import type { SessionContext } from '../customLlm/sessionContext'
import { signSessionToken } from '../customLlm/sessionToken'

// A small read every 20 s while a call is live, so a turn's first database
// call does not follow a minute of silence.

describe('keepWarmIntervalMs', () => {
  it('defaults to 20 s, takes a number, and 0 means off', () => {
    expect(KEEP_WARM_INTERVAL_MS).toBe(20_000)
    expect(keepWarmIntervalMs(undefined)).toBe(20_000)
    expect(keepWarmIntervalMs('')).toBe(20_000)
    expect(keepWarmIntervalMs('  ')).toBe(20_000)
    expect(keepWarmIntervalMs('5000')).toBe(5000)
    expect(keepWarmIntervalMs('0')).toBe(0)
  })

  it('falls back to the default on anything unusable', () => {
    for (const raw of ['abc', '-1', 'NaN', 'Infinity']) expect(keepWarmIntervalMs(raw), raw).toBe(20_000)
  })
})

describe('createKeepWarm', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('does nothing until it is touched', async () => {
    const ping = vi.fn(async () => {})
    createKeepWarm(ping, 1000, 5000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ping).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pings on the interval after a touch, not at the touch itself', async () => {
    const ping = vi.fn(async () => {})
    const touch = createKeepWarm(ping, 1000, 5000)
    touch()
    expect(ping).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(999)
    expect(ping).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(ping).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(ping).toHaveBeenCalledTimes(3)
  })

  it('stops once the linger has passed without a touch', async () => {
    const ping = vi.fn(async () => {})
    const touch = createKeepWarm(ping, 1000, 5000)
    touch()
    await vi.advanceTimersByTimeAsync(60_000)
    // Pings at 1 s to 5 s; the tick at 6 s finds the call gone quiet and stops the timer.
    expect(ping).toHaveBeenCalledTimes(5)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps going while requests keep arriving, on one timer', async () => {
    const ping = vi.fn(async () => {})
    const touch = createKeepWarm(ping, 1000, 5000)
    for (let second = 0; second < 20; second++) {
      touch()
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(ping).toHaveBeenCalledTimes(20)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('starts again on a touch after it has stopped', async () => {
    const ping = vi.fn(async () => {})
    const touch = createKeepWarm(ping, 1000, 5000)
    touch()
    await vi.advanceTimersByTimeAsync(60_000)
    ping.mockClear()
    touch()
    await vi.advanceTimersByTimeAsync(2000)
    expect(ping).toHaveBeenCalledTimes(2)
  })

  it('carries on after a ping that fails or throws', async () => {
    const ping = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('down'))
      .mockImplementationOnce(() => {
        throw new Error('thrown')
      })
      .mockResolvedValue(undefined)
    const touch = createKeepWarm(ping, 1000, 5000)
    touch()
    await vi.advanceTimersByTimeAsync(3000)
    expect(ping).toHaveBeenCalledTimes(3)
  })

  it('is off at an interval of 0', async () => {
    const ping = vi.fn(async () => {})
    const touch = createKeepWarm(ping, 0)
    touch()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(ping).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never holds the process open', () => {
    const unref = vi.fn()
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>)
    try {
      createKeepWarm(async () => {})()
      expect(unref).toHaveBeenCalled()
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), KEEP_WARM_INTERVAL_MS)
    } finally {
      setIntervalSpy.mockRestore()
    }
  })

  it('covers the gap between two turns by default', () => {
    // Slow reads appeared from 53 s of silence; the longest reply so far ran 82 s.
    expect(KEEP_WARM_INTERVAL_MS).toBeLessThan(25_000)
    expect(KEEP_WARM_LINGER_MS).toBeGreaterThan(82_000)
  })
})

// ---------------------------------------------------------------------------
// The endpoint.

const SECRET = 'test-session-secret-0123456789abcdef'
const KEY = 'test-llm-key'
const TOKEN = signSessionToken(
  {
    sessionId: 'aaaaaaaa-1111-4111-8111-111111111111',
    userId: 'bbbbbbbb-2222-4222-8222-222222222222',
    boardId: '11111111-2222-4333-8444-555555555555',
    edgeId: 'cccccccc-3333-4333-8333-333333333333',
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  },
  SECRET,
)
const CONTEXT: SessionContext = {
  connectionContext: 'Restraint — Both hold back.',
  nodeContent: 'Node 1 (text): A\nA body',
  recentThinking: null,
  excludedNodeIds: [],
  liveNodeIds: null,
  edgeVector: [0.6, 0.8],
}
const sse = (events: Record<string, unknown>[]) => events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('')
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function build(overrides: Partial<CustomLlmDeps> = {}) {
  const lines: Record<string, unknown>[] = []
  const deps = {
    getEnv: () => ({ pipeline: 'agents', key: KEY, sessionSecret: SECRET }),
    prompts: { role: 'ROLE', cadenceOpening: 'OPENING', cadenceFollowup: 'FOLLOWUP' },
    embedQuery: vi.fn(async () => [1, 0]),
    matchNodes: vi.fn(async () => []),
    loadContext: vi.fn(async () => CONTEXT),
    loadDeposits: vi.fn(async () => []),
    callAnthropic: vi.fn(
      async () =>
        new Response(
          sse([
            { type: 'message_start', message: { usage: { input_tokens: 1 } } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
            { type: 'message_stop' },
          ]),
        ),
    ),
    memory: createMemoryStore(),
    keepWarm: vi.fn(),
    ...overrides,
  } satisfies CustomLlmDeps
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
  registerCustomLlmRoute(app, deps)
  const post = (messages: unknown, headers: Record<string, string> = { 'x-weave-llm-key': KEY, 'x-weave-session': TOKEN }) =>
    app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { messages, stream: true } })
  return { deps, lines, post, turnLine: () => lines.find((l) => l.event === 'custom_llm.turn') }
}
const OPENER = [{ role: 'user', content: 'Begin.' }]
const TURN1 = [...OPENER, { role: 'assistant', content: 'An opening.' }, { role: 'user', content: 'Tell me more.' }]

describe('POST /v1/chat/completions: keeping the database path warm', () => {
  it('touches the keep-warm timer on every request of a real call', async () => {
    const { deps, post } = build()
    expect((await post(OPENER)).statusCode).toBe(200)
    expect((await post(TURN1)).statusCode).toBe(200)
    expect(deps.keepWarm).toHaveBeenCalledTimes(2)
  })

  it('does not touch it for a request that is refused', async () => {
    const { deps, post } = build()
    expect((await post(OPENER, { 'x-weave-session': TOKEN })).statusCode).toBe(401)
    expect((await post(OPENER, { 'x-weave-llm-key': KEY })).statusCode).toBe(401)
    expect((await post(OPENER, { 'x-weave-llm-key': KEY, 'x-weave-session': `${TOKEN}x` })).statusCode).toBe(401)
    expect(deps.keepWarm).not.toHaveBeenCalled()

    const off = build({ getEnv: () => ({ key: KEY, sessionSecret: SECRET }) })
    expect((await off.post(OPENER)).statusCode).toBe(404)
    expect(off.deps.keepWarm).not.toHaveBeenCalled()
  })

  it('runs without one', async () => {
    const { post } = build({ keepWarm: undefined })
    expect((await post(TURN1)).statusCode).toBe(200)
  })
})

describe('POST /v1/chat/completions: where a turn’s time went', () => {
  it('logs the context load and the node search on their own', async () => {
    const { post, turnLine } = build({
      loadContext: vi.fn(async () => (await pause(30), CONTEXT)),
      matchNodes: vi.fn(async () => (await pause(40), [])),
    })
    await post(TURN1)
    const line = turnLine() as { contextMs: number; nodesMs: number; embedMs: number; retrievalMs: number }
    expect(line.contextMs).toBeGreaterThanOrEqual(25)
    expect(line.contextMs).toBeLessThan(line.retrievalMs)
    expect(line.nodesMs).toBeGreaterThanOrEqual(35)
    // The node search follows the embedding and both sit inside retrieval.
    expect(line.retrievalMs).toBeGreaterThanOrEqual(line.contextMs + line.nodesMs - 10)
  })

  it('times the opener’s node search too, and says null when there was none', async () => {
    const opener = build({ matchNodes: vi.fn(async () => (await pause(20), [])) })
    await opener.post(OPENER)
    expect((opener.turnLine() as { nodesMs: number }).nodesMs).toBeGreaterThanOrEqual(15)

    const noEmbedding = build({ embedQuery: vi.fn(async () => Promise.reject(new Error('embed down'))) })
    await noEmbedding.post(TURN1)
    expect(noEmbedding.turnLine()).toMatchObject({ nodesMs: null })
    expect(noEmbedding.deps.matchNodes).not.toHaveBeenCalled()
  })
})
