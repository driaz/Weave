import Fastify from 'fastify'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { EMBEDDING_DIMS, SUMMARY_MODEL } from '../deposits/core.mjs'
import {
  createDepositGenerator,
  type DepositDeps,
  type DepositRun,
  type DepositSession,
} from '../deposits/generateDeposits'
import {
  DEPOSITS_SETTLE_MS,
  depositsEnabled,
  registerVoiceDepositsRoute,
  type VoiceDepositsRouteDeps,
} from '../deposits/depositsRoute'
import {
  createDepositSweep,
  SWEEP_BATCH,
  SWEEP_FIRST_TICK_MS,
  SWEEP_INTERVAL_MS,
} from '../deposits/depositsSweep'
import {
  supabaseDepositStore,
  SWEEP_ENDED_BEFORE,
  SWEEP_MAX_FAILURES,
  SWEEP_STALE_AFTER,
} from '../deposits/depositStore'
import { loadSummaryPrompt } from '../deposits/prompt'

const SESSION = '11111111-2222-4333-8444-555555555555'
const USER = 'aaaaaaaa-2222-4333-8444-555555555555'
const PROMPT = { text: 'system prompt', version: '0123456789abcdef' }
const SUMMARY = 'First deposit.\n---\nSecond deposit.\n---\nOPEN EDGE: what is still open.'
const VECTOR = Array.from({ length: EMBEDDING_DIMS }, () => 0.1)

const realSession: DepositSession = {
  id: SESSION,
  userId: USER,
  sessionKind: 'real',
  endedAt: '2026-12-01T10:00:00.000Z',
}
const UTTERANCES = [
  { speaker: 'user', text: 'hello', utterance_index: 0 },
  { speaker: 'assistant', text: 'hi there', utterance_index: 1 },
]

function silentLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

/** A generator over fakes; `order` records the side-effecting calls in sequence. */
function buildGenerator(overrides: Partial<DepositDeps> = {}) {
  const order: string[] = []
  const runs: DepositRun[] = []
  const log = silentLog()
  const deps: DepositDeps = {
    prompt: PROMPT,
    getSession: vi.fn(async () => realSession),
    fetchUtterances: vi.fn(async () => UTTERANCES),
    hasActiveGeneration: vi.fn(async () => false),
    isPromptRegistered: vi.fn(async () => true),
    summarize: vi.fn(async () => {
      order.push('summarize')
      return { summary: SUMMARY, usage: { input_tokens: 100, output_tokens: 50 } }
    }),
    embed: vi.fn(async () => {
      order.push('embed')
      return VECTOR
    }),
    insertGeneration: vi.fn(async () => {
      order.push('insert')
      return 1
    }),
    recordRun: vi.fn(async (run: DepositRun) => {
      runs.push(run)
    }),
    log,
    ...overrides,
  }
  return { deps, order, runs, log, generator: createDepositGenerator(deps) }
}

describe('deposit generation: the written path', () => {
  it('generates, embeds every row, then inserts once — and records what it wrote', async () => {
    const { generator, deps, order, runs, log } = buildGenerator()
    const result = await generator.run(SESSION, 'session_end')

    expect(result).toEqual({ outcome: 'written', generation: 1, rowCount: 3 })
    // Ordering contract: generate → embed (all rows) → insert.
    expect(order).toEqual(['summarize', 'embed', 'embed', 'embed', 'insert'])
    expect(deps.summarize).toHaveBeenCalledWith(PROMPT.text, 'USER: hello\nASSISTANT: hi there')

    const insertArgs = vi.mocked(deps.insertGeneration).mock.calls[0]![0]
    expect(insertArgs.sessionId).toBe(SESSION)
    expect(insertArgs.model).toBe(SUMMARY_MODEL)
    expect(insertArgs.promptVersion).toBe(PROMPT.version)
    expect(insertArgs.rows.map((r) => [r.ordinal, r.type, r.embedding.length])).toEqual([
      [1, 'deposit', EMBEDDING_DIMS],
      [2, 'deposit', EMBEDDING_DIMS],
      [3, 'open_edge', EMBEDDING_DIMS],
    ])

    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      sessionId: SESSION,
      firedBy: 'session_end',
      outcome: 'written',
      generation: 1,
      rowCount: 3,
      model: SUMMARY_MODEL,
      promptVersion: PROMPT.version,
      detail: { utterances: 2, tokensIn: 100, tokensOut: 50, deposits: 2, openEdges: 1 },
    })
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'deposits.written', sessionId: SESSION, generation: 1, rowCount: 3 }),
      expect.any(String),
    )
    expect(log.error).not.toHaveBeenCalled()
  })

  it('uses the one shared model constant', () => {
    expect(SUMMARY_MODEL).toBe('claude-opus-4-6')
  })
})

describe('deposit generation: skips are not failures and spend no model call', () => {
  it('skips a QA session', async () => {
    const { generator, deps, runs, log } = buildGenerator({
      getSession: vi.fn(async () => ({ ...realSession, sessionKind: 'qa' })),
    })
    expect((await generator.run(SESSION, 'session_end')).outcome).toBe('skipped_qa')
    expect(deps.summarize).not.toHaveBeenCalled()
    expect(deps.insertGeneration).not.toHaveBeenCalled()
    expect(runs.map((r) => r.outcome)).toEqual(['skipped_qa'])
    expect(log.error).not.toHaveBeenCalled()
  })

  it('skips a session with zero utterances', async () => {
    const { generator, deps, runs, log } = buildGenerator({ fetchUtterances: vi.fn(async () => []) })
    expect((await generator.run(SESSION, 'sweep')).outcome).toBe('skipped_no_utterances')
    expect(deps.summarize).not.toHaveBeenCalled()
    expect(runs.map((r) => [r.outcome, r.firedBy])).toEqual([['skipped_no_utterances', 'sweep']])
    expect(log.error).not.toHaveBeenCalled()
  })

  it('skips when an active generation already exists (retry or double fire)', async () => {
    const { generator, deps, runs } = buildGenerator({ hasActiveGeneration: vi.fn(async () => true) })
    expect((await generator.run(SESSION, 'session_end')).outcome).toBe('skipped_active_generation')
    expect(deps.fetchUtterances).not.toHaveBeenCalled()
    expect(deps.summarize).not.toHaveBeenCalled()
    expect(runs.map((r) => r.outcome)).toEqual(['skipped_active_generation'])
  })

  it('treats losing the insert race as a skip — the database wrote nothing', async () => {
    const { generator, runs, log } = buildGenerator({ insertGeneration: vi.fn(async () => null) })
    const result = await generator.run(SESSION, 'session_end')
    expect(result.outcome).toBe('skipped_active_generation')
    expect(runs[0]).toMatchObject({ outcome: 'skipped_active_generation', generation: null, detail: { lostRace: true } })
    expect(log.error).not.toHaveBeenCalled()
  })

  it('logs an unknown session without recording a run', async () => {
    const { generator, deps, runs } = buildGenerator({ getSession: vi.fn(async () => null) })
    expect((await generator.run(SESSION, 'session_end')).outcome).toBe('session_not_found')
    expect(runs).toEqual([])
    expect(deps.summarize).not.toHaveBeenCalled()
  })
})

describe('deposit generation: fail loud', () => {
  it('refuses to spend on an unregistered prompt version, at error level', async () => {
    const { generator, deps, runs, log } = buildGenerator({ isPromptRegistered: vi.fn(async () => false) })
    const result = await generator.run(SESSION, 'session_end')

    expect(result.outcome).toBe('blocked_prompt_unregistered')
    expect(result.error).toMatch(/0123456789abcdef is not registered/)
    expect(deps.summarize).not.toHaveBeenCalled()
    expect(deps.insertGeneration).not.toHaveBeenCalled()
    expect(runs.map((r) => r.outcome)).toEqual(['blocked_prompt_unregistered'])
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'deposits.blocked_prompt_unregistered' }),
      expect.any(String),
    )
  })

  it('an embed failure abandons the generation with nothing inserted', async () => {
    let calls = 0
    const { generator, deps, runs } = buildGenerator({
      embed: vi.fn(async () => {
        calls += 1
        if (calls === 2) throw new Error('gemini 503')
        return VECTOR
      }),
    })
    const result = await generator.run(SESSION, 'session_end')
    expect(result).toMatchObject({ outcome: 'failed', error: 'gemini 503' })
    expect(deps.insertGeneration).not.toHaveBeenCalled()
    expect(runs[0]).toMatchObject({ outcome: 'failed', detail: { stage: 'embed', error: 'gemini 503' } })
  })

  it('a wrong-sized embedding is a failure, never an insert', async () => {
    const { generator, deps, runs } = buildGenerator({ embed: vi.fn(async () => [0.1, 0.2]) })
    expect((await generator.run(SESSION, 'session_end')).outcome).toBe('failed')
    expect(deps.insertGeneration).not.toHaveBeenCalled()
    expect(String(runs[0]!.detail.error)).toMatch(/expected 3072 dims, got 2/)
  })

  it('a parse failure keeps the raw model output for diagnosis', async () => {
    const raw = 'USER: invented dialogue\nASSISTANT: more of it'
    const { generator, deps, runs } = buildGenerator({
      summarize: vi.fn(async () => ({ summary: raw, usage: null })),
    })
    expect((await generator.run(SESSION, 'session_end')).outcome).toBe('failed')
    expect(deps.embed).not.toHaveBeenCalled()
    expect(runs[0]).toMatchObject({ outcome: 'failed', detail: { stage: 'parse', rawSummary: raw } })
  })

  it('a model failure is recorded with its stage', async () => {
    const { generator, runs, log } = buildGenerator({
      summarize: vi.fn(async () => {
        throw new Error('Anthropic API error 529: overloaded')
      }),
    })
    expect((await generator.run(SESSION, 'sweep')).outcome).toBe('failed')
    expect(runs[0]).toMatchObject({ firedBy: 'sweep', outcome: 'failed', detail: { stage: 'summarize' } })
    expect(log.error).toHaveBeenCalled()
  })

  it('a broken transcript (index gap) fails before any model spend', async () => {
    const { generator, deps, runs } = buildGenerator({
      fetchUtterances: vi.fn(async () => [
        { speaker: 'user', text: 'a', utterance_index: 0 },
        { speaker: 'user', text: 'b', utterance_index: 2 },
      ]),
    })
    expect((await generator.run(SESSION, 'session_end')).outcome).toBe('failed')
    expect(deps.summarize).not.toHaveBeenCalled()
    expect(String(runs[0]!.detail.error)).toMatch(/non-contiguous utterance_index/)
  })

  it('losing the run record does not undo or fail a written generation', async () => {
    const { generator, log } = buildGenerator({
      recordRun: vi.fn(async () => {
        throw new Error('insert refused')
      }),
    })
    await expect(generator.run(SESSION, 'session_end')).resolves.toMatchObject({ outcome: 'written', generation: 1 })
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'deposits.run_record_failed' }),
      expect.any(String),
    )
  })
})

describe('deposit generation: double fire', () => {
  it('a second fire for a session already in flight does not call the model again', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { generator, deps } = buildGenerator({
      summarize: vi.fn(async () => {
        await gate
        return { summary: SUMMARY, usage: null }
      }),
    })

    const first = generator.run(SESSION, 'session_end')
    const second = await generator.run(SESSION, 'sweep')
    expect(second.outcome).toBe('in_flight')

    release!()
    expect((await first).outcome).toBe('written')
    expect(deps.summarize).toHaveBeenCalledOnce()
    expect(deps.insertGeneration).toHaveBeenCalledOnce()

    // Once finished the session is free again (and would now skip on the DB check).
    expect((await generator.run(SESSION, 'sweep')).outcome).not.toBe('in_flight')
  })
})

describe('kill switch', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['0', false],
    ['true', false],
    ['1', true],
  ])('DEPOSITS_AUTO_ENABLED=%s → enabled %s', (flag, expected) => {
    expect(depositsEnabled(flag)).toBe(expected)
  })
})

function buildRoute(overrides: Partial<VoiceDepositsRouteDeps> = {}) {
  const scheduled: { fn: () => void; ms: number }[] = []
  const deps: VoiceDepositsRouteDeps = {
    isEnabled: () => true,
    verifyUserToken: vi.fn(async (token: string) => (token === 'good' ? USER : null)),
    getSession: vi.fn(async () => realSession),
    generate: vi.fn(async () => ({ outcome: 'written' })),
    schedule: (fn, ms) => scheduled.push({ fn, ms }),
    ...overrides,
  }
  const app = Fastify()
  registerVoiceDepositsRoute(app, deps)
  const post = (payload: unknown, headers: Record<string, string> = { authorization: 'Bearer good' }) =>
    app.inject({ method: 'POST', url: '/api/voice-deposits', headers, payload: payload as object })
  return { deps, post, scheduled }
}

describe('POST /api/voice-deposits', () => {
  it('accepts with 202 and generates in the background after the settle delay', async () => {
    const { deps, post, scheduled } = buildRoute()
    const res = await post({ session_id: SESSION })

    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ accepted: true })
    // Nothing ran inside the request.
    expect(deps.generate).not.toHaveBeenCalled()
    expect(scheduled.map((s) => s.ms)).toEqual([DEPOSITS_SETTLE_MS])

    scheduled[0]!.fn()
    expect(deps.generate).toHaveBeenCalledWith(SESSION, 'session_end')
  })

  it('a background failure never surfaces as an unhandled rejection', async () => {
    const { post, scheduled } = buildRoute({
      generate: vi.fn(async () => {
        throw new Error('boom')
      }),
    })
    await post({ session_id: SESSION })
    expect(() => scheduled[0]!.fn()).not.toThrow()
    await new Promise((resolve) => setImmediate(resolve))
  })

  it('is 401 without a bearer token or with a bad one', async () => {
    const { deps, post, scheduled } = buildRoute()
    expect((await post({ session_id: SESSION }, {})).statusCode).toBe(401)
    expect((await post({ session_id: SESSION }, { authorization: 'Bearer bad' })).statusCode).toBe(401)
    expect(deps.getSession).not.toHaveBeenCalled()
    expect(scheduled).toEqual([])
  })

  it('is 400 without a uuid session_id', async () => {
    const { post, scheduled } = buildRoute()
    expect((await post({})).statusCode).toBe(400)
    expect((await post({ session_id: 'not-a-uuid' })).statusCode).toBe(400)
    expect(scheduled).toEqual([])
  })

  it('does nothing when the kill switch is off', async () => {
    const { deps, post, scheduled } = buildRoute({ isEnabled: () => false })
    const res = await post({ session_id: SESSION })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ accepted: false, reason: 'disabled' })
    expect(deps.getSession).not.toHaveBeenCalled()
    expect(scheduled).toEqual([])
  })

  it('still requires auth when the kill switch is off', async () => {
    const { post } = buildRoute({ isEnabled: () => false })
    expect((await post({ session_id: SESSION }, {})).statusCode).toBe(401)
  })

  it("is 404 for another user's session and for a missing one", async () => {
    const other = buildRoute({ getSession: vi.fn(async () => ({ ...realSession, userId: 'someone-else' })) })
    expect((await other.post({ session_id: SESSION })).statusCode).toBe(404)
    expect(other.scheduled).toEqual([])

    const missing = buildRoute({ getSession: vi.fn(async () => null) })
    expect((await missing.post({ session_id: SESSION })).statusCode).toBe(404)
    expect(missing.scheduled).toEqual([])
  })

  it('refuses a session that has not ended', async () => {
    const { post, scheduled } = buildRoute({ getSession: vi.fn(async () => ({ ...realSession, endedAt: null })) })
    const res = await post({ session_id: SESSION })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ accepted: false, reason: 'not_ended' })
    expect(scheduled).toEqual([])
  })
})

function buildSweep(overrides: Partial<Parameters<typeof createDepositSweep>[0]> = {}) {
  const log = silentLog()
  const deps = {
    isEnabled: () => true,
    promptVersion: PROMPT.version,
    isPromptRegistered: vi.fn(async () => true),
    listCandidates: vi.fn(async () => ['s1', 's2', 's3']),
    generate: vi.fn(async () => ({ outcome: 'written' })),
    log,
    ...overrides,
  }
  return { deps, log, sweep: createDepositSweep(deps) }
}

describe('deposits sweep', () => {
  it('attempts every candidate, in order, marked as fired by the sweep', async () => {
    const { deps, sweep } = buildSweep()
    await sweep.tick()
    expect(deps.listCandidates).toHaveBeenCalledWith(SWEEP_BATCH)
    expect(vi.mocked(deps.generate).mock.calls).toEqual([
      ['s1', 'sweep'],
      ['s2', 'sweep'],
      ['s3', 'sweep'],
    ])
  })

  it('runs one session at a time', async () => {
    let active = 0
    let peak = 0
    const { sweep } = buildSweep({
      generate: vi.fn(async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setImmediate(resolve))
        active -= 1
      }),
    })
    await sweep.tick()
    expect(peak).toBe(1)
  })

  it('does nothing when the kill switch is off', async () => {
    const { deps, sweep } = buildSweep({ isEnabled: () => false })
    await sweep.tick()
    expect(deps.listCandidates).not.toHaveBeenCalled()
    expect(deps.generate).not.toHaveBeenCalled()
  })

  it('attempts nothing and says so once when the prompt is unregistered', async () => {
    const { deps, log, sweep } = buildSweep({ isPromptRegistered: vi.fn(async () => false) })
    await sweep.tick()
    expect(deps.generate).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledOnce()
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'deposits.sweep_blocked', candidates: 3 }),
      expect.any(String),
    )
  })

  it('is quiet when there is nothing to do', async () => {
    const { deps, log, sweep } = buildSweep({ listCandidates: vi.fn(async () => []) })
    await sweep.tick()
    expect(deps.isPromptRegistered).not.toHaveBeenCalled()
    expect(log.info).not.toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()
  })

  it('never overlaps a pass that is still running', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { deps, sweep } = buildSweep({
      listCandidates: vi.fn(async () => ['s1']),
      generate: vi.fn(async () => {
        await gate
      }),
    })
    const first = sweep.tick()
    await sweep.tick()
    expect(deps.listCandidates).toHaveBeenCalledOnce()
    release!()
    await first
    await sweep.tick()
    expect(deps.listCandidates).toHaveBeenCalledTimes(2)
  })

  it('survives a failing candidate query', async () => {
    const { log, sweep } = buildSweep({
      listCandidates: vi.fn(async () => {
        throw new Error('rpc down')
      }),
    })
    await expect(sweep.tick()).resolves.toBeUndefined()
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'deposits.sweep_failed', error: 'rpc down' }),
      expect.any(String),
    )
  })
})

describe('deposits sweep cadence', () => {
  it('picks a session up within a few minutes of it ending', () => {
    // The sweep is the path the feature depends on; these two bound how long
    // a session can wait: margin + one interval.
    expect(SWEEP_ENDED_BEFORE).toBe('2 minutes')
    expect(SWEEP_INTERVAL_MS).toBe(2 * 60 * 1000)
    // The margin still clears a session-end fire: 20 s settle + ~45 s of work.
    expect(2 * 60 * 1000).toBeGreaterThan(DEPOSITS_SETTLE_MS + 60_000)
  })

  it('start() runs a first pass soon after boot, then one per interval, until stopped', async () => {
    vi.useFakeTimers()
    try {
      const { deps, sweep } = buildSweep({ listCandidates: vi.fn(async () => []) })
      sweep.start()
      expect(deps.listCandidates).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(SWEEP_FIRST_TICK_MS)
      expect(deps.listCandidates).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS - SWEEP_FIRST_TICK_MS)
      expect(deps.listCandidates).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS)
      expect(deps.listCandidates).toHaveBeenCalledTimes(3)

      sweep.stop()
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS * 3)
      expect(deps.listCandidates).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
})

/** A fake supabase-js client that records every call and answers from a script. */
function recordingClient(answers: {
  rpc?: Record<string, { data: unknown; error: { message: string } | null }>
  utterancePages?: unknown[][]
  count?: number
  session?: unknown
  insertError?: { message: string } | null
}) {
  const calls: unknown[][] = []
  let page = 0
  const client = {
    rpc(name: string, args: unknown) {
      calls.push(['rpc', name, args])
      return Promise.resolve(answers.rpc?.[name] ?? { data: null, error: null })
    },
    from(table: string) {
      return {
        select(cols: string, opts?: unknown) {
          calls.push(['select', table, cols, opts])
          const chain = {
            eq(col: string, value: unknown) {
              calls.push(['eq', table, col, value])
              return chain
            },
            order(col: string, opts2: unknown) {
              calls.push(['order', table, col, opts2])
              return chain
            },
            range(from: number, to: number) {
              calls.push(['range', table, from, to])
              return Promise.resolve({ data: answers.utterancePages?.[page++] ?? [], error: null })
            },
            maybeSingle() {
              return Promise.resolve({ data: answers.session ?? null, error: null })
            },
            then(resolve: (v: unknown) => unknown) {
              return Promise.resolve({ count: answers.count ?? 0, error: null }).then(resolve)
            },
          }
          return chain
        },
        insert(row: unknown) {
          calls.push(['insert', table, row])
          return Promise.resolve({ error: answers.insertError ?? null })
        },
      }
    },
  }
  return { client: client as unknown as SupabaseClient, calls }
}

describe('supabaseDepositStore', () => {
  it('inserts through insert_voice_session_deposits and returns the generation', async () => {
    const { client, calls } = recordingClient({
      rpc: { insert_voice_session_deposits: { data: 2, error: null } },
    })
    const rows = [{ ordinal: 1, type: 'deposit' as const, body: 'b', provenance: null, embedding: VECTOR }]
    const generation = await supabaseDepositStore(client).insertGeneration({
      sessionId: SESSION,
      rows,
      model: SUMMARY_MODEL,
      promptVersion: PROMPT.version,
    })
    expect(generation).toBe(2)
    // No p_regenerate: the server never supersedes; skip-by-default only.
    expect(calls).toEqual([
      [
        'rpc',
        'insert_voice_session_deposits',
        { p_session_id: SESSION, p_rows: rows, p_model: SUMMARY_MODEL, p_prompt_version: PROMPT.version },
      ],
    ])
  })

  it('maps a null result to "skipped" and an RPC error to a throw', async () => {
    const skipped = recordingClient({ rpc: { insert_voice_session_deposits: { data: null, error: null } } })
    await expect(
      supabaseDepositStore(skipped.client).insertGeneration({
        sessionId: SESSION,
        rows: [],
        model: SUMMARY_MODEL,
        promptVersion: PROMPT.version,
      }),
    ).resolves.toBeNull()

    const failed = recordingClient({
      rpc: { insert_voice_session_deposits: { data: null, error: { message: 'prompt version x is not registered' } } },
    })
    await expect(
      supabaseDepositStore(failed.client).insertGeneration({
        sessionId: SESSION,
        rows: [],
        model: SUMMARY_MODEL,
        promptVersion: PROMPT.version,
      }),
    ).rejects.toThrow(/not registered/)
  })

  it('asks the sweep function for candidates with the server thresholds', async () => {
    const { client, calls } = recordingClient({
      rpc: { voice_sessions_needing_deposits: { data: ['s1', 's2'], error: null } },
    })
    expect(await supabaseDepositStore(client).listCandidates(5)).toEqual(['s1', 's2'])
    expect(calls).toEqual([
      [
        'rpc',
        'voice_sessions_needing_deposits',
        {
          p_ended_before: SWEEP_ENDED_BEFORE,
          p_stale_after: SWEEP_STALE_AFTER,
          p_max_failures: SWEEP_MAX_FAILURES,
          p_limit: 5,
        },
      ],
    ])
  })

  it('pages through a transcript longer than one PostgREST response', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => ({ speaker: 'user', text: 't', utterance_index: i }))
    const tail = [{ speaker: 'user', text: 't', utterance_index: 1000 }]
    const { client, calls } = recordingClient({ utterancePages: [full, tail] })
    const rows = await supabaseDepositStore(client).fetchUtterances(SESSION)
    expect(rows).toHaveLength(1001)
    expect(calls.filter((c) => c[0] === 'range')).toEqual([
      ['range', 'voice_utterances', 0, 999],
      ['range', 'voice_utterances', 1000, 1999],
    ])
    expect(calls).toContainEqual(['order', 'voice_utterances', 'utterance_index', { ascending: true }])
  })

  it('reads the session, the active view and the prompt registry', async () => {
    const store = supabaseDepositStore(
      recordingClient({
        session: { id: SESSION, user_id: USER, session_kind: 'qa', ended_at: null },
        count: 3,
      }).client,
    )
    expect(await store.getSession(SESSION)).toEqual({ id: SESSION, userId: USER, sessionKind: 'qa', endedAt: null })
    expect(await store.hasActiveGeneration(SESSION)).toBe(true)
    expect(await store.isPromptRegistered(PROMPT.version)).toBe(true)

    const empty = supabaseDepositStore(recordingClient({ count: 0 }).client)
    expect(await empty.getSession(SESSION)).toBeNull()
    expect(await empty.hasActiveGeneration(SESSION)).toBe(false)
    expect(await empty.isPromptRegistered(PROMPT.version)).toBe(false)
  })

  it('records a run as one row in voice_session_deposit_runs', async () => {
    const { client, calls } = recordingClient({})
    await supabaseDepositStore(client).recordRun({
      sessionId: SESSION,
      firedBy: 'sweep',
      outcome: 'written',
      generation: 1,
      rowCount: 4,
      model: SUMMARY_MODEL,
      promptVersion: PROMPT.version,
      detail: { durationMs: 12 },
    })
    expect(calls).toEqual([
      [
        'insert',
        'voice_session_deposit_runs',
        {
          session_id: SESSION,
          fired_by: 'sweep',
          outcome: 'written',
          generation: 1,
          row_count: 4,
          model: SUMMARY_MODEL,
          prompt_version: PROMPT.version,
          detail: { durationMs: 12 },
        },
      ],
    ])
  })
})

describe('loadSummaryPrompt', () => {
  it('reads the prompt the image ships and hashes it to a 16-hex version', () => {
    const log = silentLog()
    const prompt = loadSummaryPrompt(log)
    expect(prompt).not.toBeNull()
    expect(prompt!.text.length).toBeGreaterThan(1000)
    expect(prompt!.version).toMatch(/^[0-9a-f]{16}$/)
    expect(log.error).not.toHaveBeenCalled()
  })

  it('returns null and logs at error level when the file is missing', () => {
    const log = silentLog()
    expect(loadSummaryPrompt(log, new URL('file:///nonexistent/prompt.txt'))).toBeNull()
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'deposits.prompt_missing' }),
      expect.any(String),
    )
  })
})
