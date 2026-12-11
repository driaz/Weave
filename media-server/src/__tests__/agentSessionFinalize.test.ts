import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { SESSION_TOKEN_TTL_SECONDS } from '../customLlm/sessionToken'
import { END_RETRY_DELAYS_MS, registerVoiceSessionEndRoute, type VoiceSessionEndRouteDeps } from '../agentSessions/endRoute'
import { END_SWEEP_BATCH, END_SWEEP_MIN_AGE_MS, createSessionEndSweep } from '../agentSessions/endSweep'
import {
  EMBEDDED_PHASE,
  ENDED_PHASE,
  NO_CONVERSATION_GRACE_MS,
  createSessionFinalizer,
  type FinalizeDeps,
  type FinalizeResult,
} from '../agentSessions/finalize'
import type { SessionLogEntry } from '../agentSessions/sessionLog'
import type { AgentSession, ConversationRead } from '../agentSessions/store'
import type { ElevenLabsConversation, UtteranceRow } from '../agentSessions/transcript'

// Ending an Agents session from ElevenLabs' record: the finalizer, the route
// the client calls at hang-up, and the sweep behind it.

const USER = 'bbbbbbbb-2222-4222-8222-222222222222'
const OTHER_USER = 'eeeeeeee-5555-4555-8555-555555555555'
const SESSION = 'aaaaaaaa-1111-4111-8111-111111111111'
const CONV = 'conv_1401m9cm68pcexavjsbdv3b05b12'
const AGENT = 'agent_weave_test'
const START = 1_796_793_904
const iso = (secs: number) => new Date((START + secs) * 1000).toISOString()
/** The clock the finalizer sees: a few minutes after the call. */
const NOW = (START + 600) * 1000

const turn = (role: string, time: number, message: string, extra: Record<string, unknown> = {}) => ({ role, time_in_call_secs: time, message, interrupted: false, ...extra })
function conversation(overrides: Partial<ElevenLabsConversation> = {}, metadata: Record<string, unknown> = {}): ElevenLabsConversation {
  return {
    conversation_id: CONV,
    agent_id: AGENT,
    status: 'done',
    metadata: { start_time_unix_secs: START, call_duration_secs: 120, termination_reason: 'Client disconnected: 1000', error: null, ...metadata },
    transcript: [
      turn('user', 0, 'Begin.'),
      turn('agent', 4, 'An opener about the edge.'),
      turn('user', 40, 'Tell me more.'),
      turn('agent', 46, 'A reply that was cut...', { interrupted: true }),
      turn('user', 70, 'Wait, go back.'),
      turn('agent', 75, 'Going back.'),
    ],
    ...overrides,
  }
}

type StoredUtterance = Omit<UtteranceRow, 'embedding'> & { id: string; embedding: number[] | null }

/**
 * voice_sessions, voice_utterances and voice_working_memory as the finalizer
 * meets them, with the rules the database enforces: one row per
 * (session, utterance_index), a guarded append, ended_at set only once.
 */
function world(sessionOverrides: Partial<AgentSession> = {}, depOverrides: Partial<FinalizeDeps> = {}) {
  const state = {
    session: { id: SESSION, userId: USER, pipeline: 'agents', conversationId: CONV, startedAt: iso(-5), endedAt: null, ...sessionOverrides } as AgentSession,
    endReason: null as string | null,
    utterances: [] as StoredUtterance[],
    log: [] as SessionLogEntry[],
    memoryRows: 6,
    calls: [] as string[],
  }
  const lines: Record<string, unknown>[] = []
  const said = (name: string) => void state.calls.push(name)
  const deps = {
    getSession: vi.fn(async (id: string) => (id === SESSION ? { ...state.session } : null)),
    fetchConversation: vi.fn(async (): Promise<ConversationRead> => ({ kind: 'ok', conversation: conversation() })),
    getAgentId: () => AGENT as string | undefined,
    countUtterances: vi.fn(async () => state.utterances.length),
    insertUtterances: vi.fn(async (rows: UtteranceRow[]) => {
      said('insertUtterances')
      for (const row of rows) {
        if (!state.utterances.some((u) => u.utterance_index === row.utterance_index)) state.utterances.push({ ...row, id: `u${row.utterance_index}` })
      }
    }),
    appendLog: vi.fn(async (_id: string, entries: SessionLogEntry[], unlessPhase?: string) => {
      said('appendLog')
      if (unlessPhase && state.log.some((e) => e.phase === unlessPhase)) return 0
      state.log.push(...entries)
      return entries.length
    }),
    endSession: vi.fn(async (_id: string, endedAt: string, endReason: string) => {
      said('endSession')
      if (state.session.endedAt) return false
      state.session.endedAt = endedAt
      state.endReason = endReason
      return true
    }),
    deleteWorkingMemory: vi.fn(async () => {
      said('deleteWorkingMemory')
      state.memoryRows = 0
    }),
    listUnembedded: vi.fn(async () => state.utterances.filter((u) => u.embedding === null).map(({ id, text }) => ({ id, text }))),
    embed: vi.fn(async (text: string) => [text.length, 1]),
    setEmbedding: vi.fn(async (id: string, embedding: number[]) => {
      const row = state.utterances.find((u) => u.id === id)
      if (row) row.embedding = embedding
    }),
    fireDeposits: vi.fn(() => said('fireDeposits')),
    log: { info: (obj: Record<string, unknown>) => void lines.push(obj), error: (obj: Record<string, unknown>) => void lines.push({ ...obj, level: 'error' }) },
    now: () => NOW,
    ...depOverrides,
  } satisfies FinalizeDeps
  return { state, deps, lines, finalizer: createSessionFinalizer(deps) }
}
const ended = (state: { log: SessionLogEntry[] }) => state.log.filter((e) => e.phase === ENDED_PHASE)

describe('ending an Agents session', () => {
  it('leaves the records an app call leaves: utterances, the end, the log, no working memory, deposits started', async () => {
    const { state, deps, finalizer, lines } = world()
    expect(await finalizer.run(SESSION, 'client')).toEqual({ outcome: 'ended', endReason: 'user_closed', utterancesWritten: 5 })

    expect(state.utterances.map((u) => [u.utterance_index, u.speaker, u.text])).toEqual([
      [0, 'assistant', 'An opener about the edge.'],
      [1, 'user', 'Tell me more.'],
      // Cut short by the user: recorded with the part that was spoken.
      [2, 'assistant', 'A reply that was cut...'],
      [3, 'user', 'Wait, go back.'],
      [4, 'assistant', 'Going back.'],
    ])
    for (const u of state.utterances) expect(u).toMatchObject({ session_id: SESSION, user_id: USER })
    // ended_at is when the call ended, not when this ran.
    expect(state.session.endedAt).toBe(iso(120))
    expect(state.endReason).toBe('user_closed')
    expect(state.memoryRows).toBe(0)
    expect(deps.fireDeposits).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(deps.fetchConversation).toHaveBeenCalledExactlyOnceWith(CONV)
    expect(lines).toEqual([{ event: 'voice.agents.session_end', sessionId: SESSION, endedBy: 'client', outcome: 'ended', endReason: 'user_closed', utterancesWritten: 5 }])
  })

  it('writes the utterances before ended_at, so the deposits sweep can never read half a transcript', async () => {
    const { state, finalizer } = world()
    await finalizer.run(SESSION, 'client')
    expect(state.calls.slice(0, 5)).toEqual(['insertUtterances', 'appendLog', 'endSession', 'deleteWorkingMemory', 'fireDeposits'])
  })

  it('records the end in the app’s entry shape, with ElevenLabs’ reason verbatim', async () => {
    const { state, finalizer } = world({}, {
      fetchConversation: async () => ({ kind: 'ok', conversation: conversation({}, { termination_reason: 'Conversation has exceeded maximum duration', call_duration_secs: 1800 }) }),
    })
    await finalizer.run(SESSION, 'sweep')
    expect(state.endReason).toBe('idle_timeout')
    expect(state.log.map((e) => e.phase)).toEqual(['voice.sentinel.stripped', ENDED_PHASE, EMBEDDED_PHASE])
    expect(state.log[0]).toEqual({ ts: new Date(NOW).toISOString(), phase: 'voice.sentinel.stripped', outcome: 'success', detail: { text: 'Begin.' }, correlationId: CONV })
    expect(state.log[1]).toEqual({
      ts: new Date(NOW).toISOString(),
      phase: ENDED_PHASE,
      outcome: 'success',
      correlationId: CONV,
      detail: {
        endedBy: 'sweep',
        endReason: 'idle_timeout',
        terminationReason: 'Conversation has exceeded maximum duration',
        terminationRecognised: true,
        conversationId: CONV,
        conversationStatus: 'done',
        conversationError: null,
        callDurationSecs: 1800,
        utterances: { written: 5, alreadyPresent: 0, user: 2, assistant: 3, sentinelStripped: 1, interrupted: 1, emptySkipped: 0, interruptedIndexes: [2] },
      },
    })
  })

  it('maps a failed call to error and keeps what ElevenLabs said about it', async () => {
    const error = { code: 1011, reason: 'custom llm unreachable' }
    const { state, finalizer } = world({}, {
      fetchConversation: async () => ({ kind: 'ok', conversation: conversation({ status: 'failed' }, { termination_reason: 'LLM error', error }) }),
    })
    expect((await finalizer.run(SESSION, 'sweep')).endReason).toBe('error')
    expect(state.endReason).toBe('error')
    expect(ended(state)[0]).toMatchObject({ outcome: 'failed', detail: { terminationReason: 'LLM error', conversationError: error, conversationStatus: 'failed' } })
  })

  it('fills the embeddings afterwards, one per utterance, and says so in the log', async () => {
    const { state, deps, finalizer } = world()
    await finalizer.run(SESSION, 'client')
    expect(deps.embed.mock.calls.map((c) => c[0])).toEqual(['An opener about the edge.', 'Tell me more.', 'A reply that was cut...', 'Wait, go back.', 'Going back.'])
    expect(state.utterances.every((u) => Array.isArray(u.embedding))).toBe(true)
    expect(state.utterances[1]?.embedding).toEqual(['Tell me more.'.length, 1])
    expect(state.log.at(-1)).toMatchObject({ phase: EMBEDDED_PHASE, outcome: 'success', detail: { embedded: 5, failed: 0 } })
    // The rows were inserted without one, as the app inserts them.
    expect((deps.insertUtterances.mock.calls[0]?.[0] as UtteranceRow[]).every((r) => r.embedding === null)).toBe(true)
  })

  it('ends the session even when embedding fails, and does not retry', async () => {
    const embed = vi.fn(async (text: string) => {
      if (text !== 'Going back.') throw new Error('gemini 503')
      return [1, 2]
    })
    const { state, finalizer } = world({}, { embed })
    expect((await finalizer.run(SESSION, 'client')).outcome).toBe('ended')
    expect(state.session.endedAt).toBe(iso(120))
    expect(state.utterances.map((u) => u.embedding)).toEqual([null, null, null, null, [1, 2]])
    expect(state.log.at(-1)).toMatchObject({ phase: EMBEDDED_PHASE, outcome: 'degraded', detail: { embedded: 1, failed: 4, firstError: 'gemini 503' } })
    expect(embed).toHaveBeenCalledTimes(5)

    const none = world({}, { embed: async () => Promise.reject(new Error('down')) })
    await none.finalizer.run(SESSION, 'client')
    expect(none.state.log.at(-1)).toMatchObject({ phase: EMBEDDED_PHASE, outcome: 'failed', detail: { embedded: 0, failed: 5 } })
    // Even the embedding read failing leaves the session ended.
    const broken = world({}, { listUnembedded: async () => Promise.reject(new Error('read failed')) })
    expect((await broken.finalizer.run(SESSION, 'client')).outcome).toBe('ended')
    expect(broken.lines.some((l) => l.event === 'voice.agents.embedding_failed')).toBe(true)
  })

  it('ends a call where nothing was said without writing utterances or starting deposits', async () => {
    const { state, deps, finalizer } = world({}, {
      fetchConversation: async () => ({ kind: 'ok', conversation: conversation({ transcript: [turn('user', 0, 'Begin.'), turn('agent', 3, '  ', { interrupted: true })] }) }),
    })
    expect(await finalizer.run(SESSION, 'client')).toEqual({ outcome: 'ended', endReason: 'user_closed', utterancesWritten: 0 })
    expect(deps.insertUtterances).not.toHaveBeenCalled()
    expect(deps.fireDeposits).not.toHaveBeenCalled()
    expect(deps.embed).not.toHaveBeenCalled()
    expect(state.session.endedAt).toBe(iso(120))
    expect(state.log.map((e) => e.phase)).toEqual(['voice.sentinel.stripped', ENDED_PHASE])
  })
})

describe('ending an Agents session twice', () => {
  const snapshot = (state: ReturnType<typeof world>['state']) => JSON.stringify({ ...state, calls: undefined })

  it('writes nothing the second time', async () => {
    const { state, deps, finalizer } = world()
    await finalizer.run(SESSION, 'client')
    const after = snapshot(state)
    const writes = () => [deps.insertUtterances, deps.appendLog, deps.endSession, deps.setEmbedding, deps.fireDeposits, deps.embed].map((f) => f.mock.calls.length)
    const before = writes()

    expect(await finalizer.run(SESSION, 'sweep')).toEqual({ outcome: 'already_ended' })
    expect(await finalizer.run(SESSION, 'client')).toEqual({ outcome: 'already_ended' })
    expect(snapshot(state)).toBe(after)
    expect(writes()).toEqual(before)
    // An ended session is not even looked up at ElevenLabs.
    expect(deps.fetchConversation).toHaveBeenCalledTimes(1)
  })

  it('ends once when the client’s call and the sweep run at the same moment', async () => {
    const { state, deps, finalizer } = world()
    const results = await Promise.all([finalizer.run(SESSION, 'client'), finalizer.run(SESSION, 'sweep'), finalizer.run(SESSION, 'sweep')])
    expect(results.map((r) => r.outcome).sort()).toEqual(['already_ended', 'already_ended', 'ended'])
    expect(state.utterances.map((u) => u.utterance_index)).toEqual([0, 1, 2, 3, 4])
    expect(ended(state)).toHaveLength(1)
    expect(state.log.filter((e) => e.phase === 'voice.sentinel.stripped')).toHaveLength(1)
    expect(state.log.filter((e) => e.phase === EMBEDDED_PHASE)).toHaveLength(1)
    expect(deps.fireDeposits).toHaveBeenCalledTimes(1)
    expect(deps.embed).toHaveBeenCalledTimes(5)
  })

  it('picks up where a run that died after the insert left off, without inserting again', async () => {
    const first = world({}, { appendLog: async () => Promise.reject(new Error('connection reset')) })
    expect((await first.finalizer.run(SESSION, 'client')).outcome).toBe('unavailable')
    expect(first.state.utterances).toHaveLength(5)
    expect(first.state.session.endedAt).toBeNull()

    // The same database, a later run.
    const second = world()
    second.state.utterances = first.state.utterances
    expect(await second.finalizer.run(SESSION, 'sweep')).toEqual({ outcome: 'ended', endReason: 'user_closed', utterancesWritten: 0 })
    expect(second.deps.insertUtterances).not.toHaveBeenCalled()
    expect(second.state.utterances).toHaveLength(5)
    expect(ended(second.state)[0]?.detail.utterances).toMatchObject({ written: 0, alreadyPresent: 5 })
    // The rows the first run left without an embedding get one, and deposits still start.
    expect(second.deps.embed).toHaveBeenCalledTimes(5)
    expect(second.deps.fireDeposits).toHaveBeenCalledTimes(1)
  })

  it('does not log the end twice when a run died between the log and ended_at', async () => {
    const first = world({}, { endSession: async () => Promise.reject(new Error('connection reset')) })
    expect((await first.finalizer.run(SESSION, 'client')).outcome).toBe('unavailable')
    expect(ended(first.state)).toHaveLength(1)

    const second = world()
    second.state.utterances = first.state.utterances
    second.state.log = first.state.log
    expect((await second.finalizer.run(SESSION, 'sweep')).outcome).toBe('ended')
    expect(ended(second.state)).toHaveLength(1)
    expect(second.state.log.filter((e) => e.phase === 'voice.sentinel.stripped')).toHaveLength(1)
    // The entry that is kept is the first one written.
    expect(ended(second.state)[0]?.detail.endedBy).toBe('client')
  })

  it('never rejects, whatever fails', async () => {
    for (const name of ['getSession', 'countUtterances', 'insertUtterances', 'appendLog', 'endSession', 'deleteWorkingMemory'] as const) {
      const { finalizer, lines } = world({}, { [name]: async () => Promise.reject(new Error(`${name} failed`)) })
      expect(await finalizer.run(SESSION, 'sweep'), name).toEqual({ outcome: 'unavailable', detail: `${name} failed` })
      expect(lines.at(-1), name).toMatchObject({ event: 'voice.agents.session_end', outcome: 'unavailable', level: 'error' })
    }
  })
})

describe('sessions the finalizer leaves alone', () => {
  const untouched = ({ state, deps }: ReturnType<typeof world>) => {
    expect(state.utterances).toEqual([])
    expect(state.log).toEqual([])
    expect(state.session.endedAt).toBeNull()
    expect(state.memoryRows).toBe(6)
    for (const write of [deps.insertUtterances, deps.appendLog, deps.endSession, deps.deleteWorkingMemory, deps.fireDeposits]) expect(write).not.toHaveBeenCalled()
  }

  it('never touches a session of the app’s own pipeline', async () => {
    for (const pipeline of [null, 'app']) {
      const w = world({ pipeline })
      expect(await w.finalizer.run(SESSION, 'client')).toEqual({ outcome: 'not_agents' })
      untouched(w)
      expect(w.deps.fetchConversation).not.toHaveBeenCalled()
    }
  })

  it('answers not_found for a session that does not exist', async () => {
    const w = world()
    expect(await w.finalizer.run('99999999-9999-4999-8999-999999999999', 'client')).toEqual({ outcome: 'not_found' })
    untouched(w)
  })

  it('waits while the call is going on or ElevenLabs is still processing it', async () => {
    for (const status of ['initiated', 'in-progress', 'processing']) {
      const w = world({}, { fetchConversation: async () => ({ kind: 'ok', conversation: conversation({ status }) }) })
      expect(await w.finalizer.run(SESSION, 'client')).toEqual({ outcome: 'not_ready', detail: `conversation ${status}` })
      untouched(w)
    }
  })

  it('waits when ElevenLabs cannot be read, however old the session is', async () => {
    const w = world({ startedAt: iso(-86_400) }, { fetchConversation: async () => ({ kind: 'unavailable', detail: '503 upstream' }) })
    expect(await w.finalizer.run(SESSION, 'sweep')).toEqual({ outcome: 'unavailable', detail: '503 upstream' })
    untouched(w)
    expect(w.lines.at(-1)).toMatchObject({ outcome: 'unavailable', level: 'error' })
  })
})

describe('a session with no conversation to record', () => {
  /** Started long enough ago that no request of a call can still arrive. */
  const expired = new Date(NOW - NO_CONVERSATION_GRACE_MS - 1000).toISOString()
  const recent = new Date(NOW - NO_CONVERSATION_GRACE_MS + 1000).toISOString()
  const cases: [string, Partial<AgentSession>, ConversationRead | null, string][] = [
    ['no conversation id on the row', { conversationId: null }, null, 'no_conversation_id'],
    ['an id ElevenLabs does not know', {}, { kind: 'not_found' }, 'conversation_not_found'],
    ['a conversation of another agent', {}, { kind: 'ok', conversation: conversation({ agent_id: 'agent_other' }) }, 'conversation_refused: the conversation belongs to another agent'],
    ['a different conversation than asked for', {}, { kind: 'ok', conversation: conversation({ conversation_id: 'conv_someoneelses0000' }) }, 'conversation_refused: another conversation was returned'],
    ['a record with no start time', {}, { kind: 'ok', conversation: conversation({}, { start_time_unix_secs: null }) }, 'conversation_has_no_start_time'],
  ]

  it('waits for the length of the session token', () => {
    expect(NO_CONVERSATION_GRACE_MS).toBe(SESSION_TOKEN_TTL_SECONDS * 1000)
  })

  for (const [name, session, read, reason] of cases) {
    it(`${name}: waits inside the window, then ends as an error with the reason`, async () => {
      const fetchConversation = vi.fn(async () => read ?? { kind: 'not_found' as const })
      const waiting = world({ ...session, startedAt: recent }, { fetchConversation })
      expect(await waiting.finalizer.run(SESSION, 'client')).toEqual({ outcome: 'not_ready', detail: reason })
      expect(waiting.state.session.endedAt).toBeNull()
      expect(waiting.state.log).toEqual([])

      const w = world({ ...session, startedAt: expired }, { fetchConversation })
      expect(await w.finalizer.run(SESSION, 'sweep')).toEqual({ outcome: 'ended', detail: reason, endReason: 'error', utterancesWritten: 0 })
      expect(w.state.endReason).toBe('error')
      expect(w.state.session.endedAt).toBe(new Date(NOW).toISOString())
      expect(w.state.utterances).toEqual([])
      expect(w.state.memoryRows).toBe(0)
      expect(w.state.log).toHaveLength(1)
      expect(w.state.log[0]).toMatchObject({ phase: ENDED_PHASE, outcome: 'failed', detail: { endedBy: 'sweep', endReason: 'error', reason } })
      expect(w.deps.fireDeposits).not.toHaveBeenCalled()
      if (!read) expect(fetchConversation).not.toHaveBeenCalled()

      // And once more: nothing new.
      expect((await w.finalizer.run(SESSION, 'sweep')).outcome).toBe('already_ended')
      expect(w.state.log).toHaveLength(1)
    })
  }

  it('refuses a conversation that began before the session did', async () => {
    // The session row was created two minutes after this conversation started: it is not this session's call.
    const w = world({ startedAt: iso(120) })
    expect(await w.finalizer.run(SESSION, 'client')).toEqual({ outcome: 'not_ready', detail: 'conversation_refused: the conversation began before the session' })
    expect(w.state.utterances).toEqual([])
    // A few seconds of clock difference between the two services is not that.
    const close = world({ startedAt: iso(20) })
    expect((await close.finalizer.run(SESSION, 'client')).outcome).toBe('ended')
  })

  it('does not check the agent when none is configured', async () => {
    const w = world({}, { getAgentId: () => undefined, fetchConversation: async () => ({ kind: 'ok', conversation: conversation({ agent_id: 'agent_other' }) }) })
    expect((await w.finalizer.run(SESSION, 'client')).outcome).toBe('ended')
  })
})

// ---------------------------------------------------------------------------
// The route.

function route(overrides: Partial<VoiceSessionEndRouteDeps> = {}, session: Partial<AgentSession> | null = {}) {
  const scheduled: { fn: () => void; ms: number }[] = []
  const lines: Record<string, unknown>[] = []
  const deps = {
    verifyUserToken: vi.fn(async (token: string) => (token === 'good-jwt' ? USER : null)),
    getSession: vi.fn(async (): Promise<AgentSession | null> =>
      session ? { id: SESSION, userId: USER, pipeline: 'agents', conversationId: CONV, startedAt: iso(0), endedAt: null, ...session } : null,
    ),
    finalize: vi.fn(async (): Promise<FinalizeResult> => ({ outcome: 'ended' })),
    schedule: (fn: () => void, ms: number) => void scheduled.push({ fn, ms }),
    ...overrides,
  } satisfies VoiceSessionEndRouteDeps
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
  registerVoiceSessionEndRoute(app, deps)
  const post = (payload: unknown = { voice_session_id: SESSION }, headers: Record<string, string> = { authorization: 'Bearer good-jwt' }) =>
    app.inject({ method: 'POST', url: '/api/voice-session-end', headers, payload: payload as Record<string, unknown> })
  /** Run the attempt that is waiting, and let its result settle. */
  const runNext = async () => {
    scheduled.shift()?.fn()
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { app, deps, scheduled, lines, post, runNext }
}

describe('POST /api/voice-session-end', () => {
  it('is 401 without a valid Supabase JWT, before anything is read', async () => {
    const { deps, post } = route()
    expect((await post(undefined, {})).statusCode).toBe(401)
    expect((await post(undefined, { authorization: 'Bearer bad-jwt' })).statusCode).toBe(401)
    expect(deps.getSession).not.toHaveBeenCalled()
    expect(deps.finalize).not.toHaveBeenCalled()
  })

  it('is 400 without a session id', async () => {
    const { deps, post } = route()
    for (const body of [{}, { voice_session_id: 'nope' }, { voice_session_id: 7 }, { session_id: SESSION }]) expect((await post(body)).statusCode).toBe(400)
    expect(deps.getSession).not.toHaveBeenCalled()
  })

  it('gives one 404 for a session that is missing and one that is someone else’s', async () => {
    const missing = route({}, null)
    const theirs = route({}, { userId: OTHER_USER })
    const a = await missing.post()
    const b = await theirs.post()
    expect([a.statusCode, b.statusCode]).toEqual([404, 404])
    expect(a.body).toBe(b.body)
    expect(missing.scheduled).toEqual([])
    expect(theirs.scheduled).toEqual([])
    expect(theirs.deps.finalize).not.toHaveBeenCalled()
  })

  it('refuses a session of the app’s own pipeline', async () => {
    for (const pipeline of [null, 'app']) {
      const { deps, scheduled, post } = route({}, { pipeline })
      const res = await post()
      expect(res.statusCode).toBe(409)
      expect(res.json()).toEqual({ error: 'not an agents session' })
      expect(scheduled).toEqual([])
      expect(deps.finalize).not.toHaveBeenCalled()
    }
  })

  it('answers 200 for a session that has already ended, and does nothing', async () => {
    const { deps, scheduled, post } = route({}, { endedAt: iso(120) })
    const res = await post()
    expect([res.statusCode, res.json()]).toEqual([200, { ended: true }])
    expect(scheduled).toEqual([])
    expect(deps.finalize).not.toHaveBeenCalled()
  })

  it('answers 202 at once and ends the session behind the response', async () => {
    const { deps, scheduled, post, runNext } = route()
    const res = await post()
    expect([res.statusCode, res.json()]).toEqual([202, { accepted: true }])
    // Nothing has run yet: the client is not kept waiting on ElevenLabs.
    expect(deps.finalize).not.toHaveBeenCalled()
    expect(scheduled.map((s) => s.ms)).toEqual([0])
    await runNext()
    expect(deps.finalize).toHaveBeenCalledExactlyOnceWith(SESSION, 'client')
    expect(scheduled).toEqual([])
  })

  it('tries again while ElevenLabs is still closing the call, then stops when it has ended', async () => {
    const outcomes: FinalizeResult[] = [{ outcome: 'not_ready' }, { outcome: 'unavailable', detail: '503' }, { outcome: 'ended' }]
    const { deps, scheduled, post, runNext } = route({ finalize: vi.fn(async () => outcomes.shift() ?? { outcome: 'ended' }) })
    await post()
    const waits: number[] = []
    while (scheduled.length > 0) {
      waits.push(scheduled[0]?.ms ?? -1)
      await runNext()
    }
    expect(waits).toEqual(END_RETRY_DELAYS_MS.slice(0, 3))
    expect(deps.finalize).toHaveBeenCalledTimes(3)
  })

  it('gives up after the last wait and leaves the session to the sweep', async () => {
    const { deps, scheduled, lines, post, runNext } = route({ finalize: vi.fn(async (): Promise<FinalizeResult> => ({ outcome: 'not_ready', detail: 'conversation processing' })) })
    await post()
    const waits: number[] = []
    while (scheduled.length > 0) {
      waits.push(scheduled[0]?.ms ?? -1)
      await runNext()
    }
    expect(waits).toEqual(END_RETRY_DELAYS_MS)
    expect(deps.finalize).toHaveBeenCalledTimes(END_RETRY_DELAYS_MS.length)
    expect(lines.filter((l) => l.event === 'voice.agents.session_end_deferred')).toEqual([
      expect.objectContaining({ sessionId: SESSION, outcome: 'not_ready', detail: 'conversation processing', attempts: END_RETRY_DELAYS_MS.length }),
    ])
  })

  it('does not try again for an outcome that waiting cannot change', async () => {
    for (const outcome of ['already_ended', 'not_agents', 'not_found'] as const) {
      const { deps, scheduled, post, runNext } = route({ finalize: vi.fn(async (): Promise<FinalizeResult> => ({ outcome })) })
      await post()
      await runNext()
      expect(scheduled, outcome).toEqual([])
      expect(deps.finalize).toHaveBeenCalledTimes(1)
    }
  })

  it('keeps trying for about as long as ElevenLabs takes to close a call, and for less than a sweep interval', () => {
    const total = END_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)
    expect(END_RETRY_DELAYS_MS[0]).toBe(0)
    expect(total).toBeGreaterThanOrEqual(60_000)
    expect(total).toBeLessThan(2 * 60 * 1000)
  })
})

// ---------------------------------------------------------------------------
// The sweep.

describe('the session-end sweep', () => {
  function sweep(ids: string[] | Error, finalize = vi.fn(async (): Promise<FinalizeResult> => ({ outcome: 'ended' }))) {
    const lines: Record<string, unknown>[] = []
    const listOpenSessions = vi.fn(async () => {
      if (ids instanceof Error) throw ids
      return ids
    })
    const s = createSessionEndSweep({ listOpenSessions, finalize, log: { info: () => {}, error: (obj) => void lines.push(obj) }, now: () => NOW })
    return { sweep: s, listOpenSessions, finalize, lines }
  }

  it('asks for open Agents sessions old enough to have been left behind, and ends each', async () => {
    const { sweep: s, listOpenSessions, finalize } = sweep(['s1', 's2', 's3'])
    await s.tick()
    expect(listOpenSessions).toHaveBeenCalledExactlyOnceWith(new Date(NOW - END_SWEEP_MIN_AGE_MS).toISOString(), END_SWEEP_BATCH)
    expect(finalize.mock.calls).toEqual([
      ['s1', 'sweep'],
      ['s2', 'sweep'],
      ['s3', 'sweep'],
    ])
  })

  it('does nothing when there is nothing open', async () => {
    const { sweep: s, finalize } = sweep([])
    await s.tick()
    expect(finalize).not.toHaveBeenCalled()
  })

  it('goes on to the next session when one is not ready', async () => {
    const outcomes: FinalizeResult[] = [{ outcome: 'not_ready' }, { outcome: 'unavailable' }, { outcome: 'ended' }]
    const { sweep: s, finalize } = sweep(['live', 'unreadable', 'closed'], vi.fn(async () => outcomes.shift() ?? { outcome: 'ended' }))
    await s.tick()
    expect(finalize).toHaveBeenCalledTimes(3)
  })

  it('never overlaps itself', async () => {
    let release: (r: FinalizeResult) => void = () => {}
    // The first pass hangs on its session until released; later ones answer at once.
    const finalize = vi
      .fn(async (): Promise<FinalizeResult> => ({ outcome: 'ended' }))
      .mockImplementationOnce(() => new Promise<FinalizeResult>((resolve) => (release = resolve)))
    const { sweep: s, listOpenSessions } = sweep(['s1'], finalize)
    const first = s.tick()
    await vi.waitFor(() => expect(finalize).toHaveBeenCalledTimes(1))
    await s.tick()
    expect(listOpenSessions).toHaveBeenCalledTimes(1)
    release({ outcome: 'ended' })
    await first
    await s.tick()
    expect(listOpenSessions).toHaveBeenCalledTimes(2)
  })

  it('logs a failed pass and runs the next one', async () => {
    const { sweep: s, lines, listOpenSessions } = sweep(new Error('column voice_sessions.pipeline does not exist'))
    await expect(s.tick()).resolves.toBeUndefined()
    expect(lines).toEqual([{ event: 'voice.agents.end_sweep_failed', error: 'column voice_sessions.pipeline does not exist' }])
    await s.tick()
    expect(listOpenSessions).toHaveBeenCalledTimes(2)
  })

  it('ends a session the client never closed: the tab-closed case', async () => {
    // The whole path: no call to the route ever arrives; the sweep finds the open row and the finalizer ends it.
    const w = world()
    const s = createSessionEndSweep({ listOpenSessions: async () => [SESSION], finalize: w.finalizer.run, log: w.deps.log, now: () => NOW })
    await s.tick()
    expect(w.state.session.endedAt).toBe(iso(120))
    expect(w.state.utterances).toHaveLength(5)
    expect(ended(w.state)[0]?.detail.endedBy).toBe('sweep')
    await s.tick()
    expect(ended(w.state)).toHaveLength(1)
    expect(w.deps.fireDeposits).toHaveBeenCalledTimes(1)
  })

  it('leaves a session to its client for the first two minutes', () => {
    expect(END_SWEEP_MIN_AGE_MS).toBe(2 * 60 * 1000)
  })
})
