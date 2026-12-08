import Fastify from 'fastify'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it, vi } from 'vitest'
import { SESSION_TOKEN_TTL_SECONDS, verifySessionToken } from '../customLlm/sessionToken'
import {
  CONVERSATION_TOKEN_URL,
  SIGNED_URL_URL,
  mintAgentCredential,
  pipelineIsAgents,
  registerVoiceAgentTokenRoute,
  type VoiceAgentTokenDeps,
} from '../voiceAgentToken'
import { supabaseOwnershipReads } from '../voiceAgentTokenDeps'

const USER = 'bbbbbbbb-2222-4222-8222-222222222222'
const OTHER_USER = 'eeeeeeee-5555-4555-8555-555555555555'
const SESSION = 'aaaaaaaa-1111-4111-8111-111111111111'
const BOARD = '11111111-2222-4333-8444-555555555555'
const EDGE = 'cccccccc-3333-4333-8333-333333333333'
const OTHER_EDGE = 'dddddddd-4444-4444-8444-444444444444'
const SECRET = 'test-session-secret-0123456789abcdef'
const NOW = 1_800_000_000_000

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
/** ElevenLabs answering both mint endpoints. */
const elevenLabs = (answers: { token?: () => Response | Promise<Response>; signed?: () => Response | Promise<Response> } = {}) =>
  vi.fn(async (url: string) => {
    if (url.startsWith(CONVERSATION_TOKEN_URL)) return (answers.token ?? (() => json(200, { token: 'lk_tok', conversation_id: 'conv_1' })))()
    return (answers.signed ?? (() => json(200, { signed_url: 'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=a&conversation_signature=s' })))()
  })

describe('mintAgentCredential', () => {
  it('asks for a WebRTC conversation token with the key and the agent id', async () => {
    const fetchImpl = elevenLabs()
    const result = await mintAgentCredential('key-1', 'agent 1', fetchImpl as unknown as typeof fetch)
    expect(result).toEqual({ ok: true, connection: 'webrtc', conversationToken: 'lk_tok', conversationId: 'conv_1' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.elevenlabs.io/v1/convai/conversation/token?agent_id=agent%201')
    expect(init.method).toBeUndefined()
    expect(init.headers).toEqual({ 'xi-api-key': 'key-1' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('falls back to a signed URL when the token is refused, missing, or the call fails', async () => {
    const failures = [
      () => new Response('missing the permission convai_write', { status: 401 }),
      () => json(200, {}),
      () => Promise.reject(new Error('socket hang up')),
    ]
    for (const token of failures) {
      const fetchImpl = elevenLabs({ token })
      const result = await mintAgentCredential('key-1', 'agent_1', fetchImpl as unknown as typeof fetch)
      expect(result).toMatchObject({ ok: true, connection: 'websocket' })
      expect(fetchImpl.mock.calls[1]?.[0]).toBe(`${SIGNED_URL_URL}?agent_id=agent_1`)
    }
  })

  it('reports both failures, trimmed, and never throws', async () => {
    const fetchImpl = elevenLabs({ token: () => new Response('x'.repeat(2000), { status: 401 }), signed: () => json(200, { signed_url: '' }) })
    const result = await mintAgentCredential('key-1', 'agent_1', fetchImpl as unknown as typeof fetch)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.detail).toContain('conversation token: 401 xxx')
      expect(result.detail).toContain('signed url: response had no credential')
      expect(result.detail.length).toBeLessThan(450)
    }
  })

  it('gives up on a hung upstream after the timeout', async () => {
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
    const result = await mintAgentCredential('key-1', 'agent_1', hang as unknown as typeof fetch, 20)
    expect(result).toEqual({ ok: false, detail: 'conversation token: timed out after 20 ms; signed url: timed out after 20 ms' })
  })
})

describe('the switch', () => {
  it('is on for exactly "agents"', () => {
    expect(pipelineIsAgents('agents')).toBe(true)
    for (const flag of [undefined, '', 'app', 'Agents', '1', 'true', ' agents']) expect(pipelineIsAgents(flag)).toBe(false)
  })
})

const ENV = { pipeline: 'agents', customLlmEnabled: '1', apiKey: 'xi-key', agentId: 'agent_1', sessionSecret: SECRET }

function build(overrides: Partial<VoiceAgentTokenDeps> = {}, env: Partial<typeof ENV> | Record<string, undefined> = {}) {
  const lines: Record<string, unknown>[] = []
  const deps = {
    verifyUserToken: vi.fn(async (token: string) => (token === 'good-jwt' ? USER : null)),
    getEnv: () => ({ ...ENV, ...env }),
    getSession: vi.fn(async () => ({ userId: USER, anchorEdgeId: EDGE as string | null, endedAt: null as string | null })),
    getBoard: vi.fn(async () => ({ userId: USER })),
    getEdge: vi.fn(async () => ({ userId: USER, boardId: BOARD })),
    fetchImpl: elevenLabs() as unknown as typeof fetch,
    now: () => NOW,
    ...overrides,
  } satisfies VoiceAgentTokenDeps
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => void lines.push(JSON.parse(line) as Record<string, unknown>) } } })
  registerVoiceAgentTokenRoute(app, deps)
  return { app, deps, lines }
}
const BODY = { voice_session_id: SESSION, board_id: BOARD, anchor_edge_id: EDGE }
const post = (app: ReturnType<typeof Fastify>, payload: unknown = BODY, headers: Record<string, string> = { authorization: 'Bearer good-jwt' }) =>
  app.inject({ method: 'POST', url: '/api/voice-agent-token', headers, payload: payload as Record<string, unknown> })
const mintCalls = (deps: { fetchImpl: unknown }) => (deps.fetchImpl as ReturnType<typeof vi.fn>).mock.calls.length

describe('POST /api/voice-agent-token', () => {
  it('is 401 without a valid Supabase JWT, before anything else', async () => {
    const { app, deps } = build()
    expect((await post(app, BODY, {})).statusCode).toBe(401)
    expect((await post(app, BODY, { authorization: 'Bearer bad' })).statusCode).toBe(401)
    expect(deps.getSession).not.toHaveBeenCalled()
    expect(mintCalls(deps)).toBe(0)
  })

  it('answers agents with the ElevenLabs credential and a session token for the caller, board, edge and session', async () => {
    const { app, lines } = build()
    const res = await post(app)
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const body = res.json() as Record<string, string>
    expect(body).toMatchObject({
      pipeline: 'agents',
      connection: 'webrtc',
      conversation_token: 'lk_tok',
      conversation_id: 'conv_1',
      session_expires_at: new Date(NOW + SESSION_TOKEN_TTL_SECONDS * 1000).toISOString(),
    })
    expect(verifySessionToken(body.session_token!, SECRET, NOW)).toEqual({
      ok: true,
      claims: { sessionId: SESSION, userId: USER, boardId: BOARD, edgeId: EDGE, expiresAt: NOW / 1000 + SESSION_TOKEN_TTL_SECONDS },
    })
    // Neither token is logged.
    expect(lines.find((l) => l.event === 'voice.agent_token.minted')).toMatchObject({ sessionId: SESSION, connection: 'webrtc' })
    expect(JSON.stringify(lines)).not.toContain('lk_tok')
    expect(JSON.stringify(lines)).not.toContain(body.session_token)
  })

  it('answers agents with a signed URL when the conversation token cannot be minted', async () => {
    const { app } = build({ fetchImpl: elevenLabs({ token: () => new Response('no', { status: 500 }) }) as unknown as typeof fetch })
    const body = (await post(app)).json() as Record<string, unknown>
    expect(body).toMatchObject({ pipeline: 'agents', connection: 'websocket', conversation_id: null })
    expect(body.signed_url).toContain('conversation_signature=')
    expect(body).not.toHaveProperty('conversation_token')
    expect(verifySessionToken(body.session_token as string, SECRET, NOW).ok).toBe(true)
  })

  it('uses the session row\'s own anchor edge when the request names none', async () => {
    const { app, deps } = build()
    const body = (await post(app, { voice_session_id: SESSION, board_id: BOARD })).json() as Record<string, string>
    expect(deps.getEdge).toHaveBeenCalledExactlyOnceWith(EDGE)
    expect(verifySessionToken(body.session_token!, SECRET, NOW)).toMatchObject({ claims: { edgeId: EDGE } })
  })

  describe('answers "app"', () => {
    const expectApp = async (built: ReturnType<typeof build>, reason: string, payload: unknown = BODY) => {
      const res = await post(built.app, payload)
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ pipeline: 'app', reason })
      expect(res.headers['cache-control']).toBe('no-store')
      return built
    }

    it('when VOICE_PIPELINE is unset or anything but "agents", whatever the body, without a read or a mint', async () => {
      for (const pipeline of [undefined, '', 'app', 'AGENTS']) {
        for (const payload of [BODY, {}, { voice_session_id: 'nonsense' }]) {
          const { deps } = await expectApp(build({}, { pipeline }), 'switch_off', payload)
          expect(deps.getSession).not.toHaveBeenCalled()
          expect(mintCalls(deps)).toBe(0)
        }
      }
    })

    it('when CUSTOM_LLM_ENABLED is off', async () => {
      for (const customLlmEnabled of [undefined, '0', 'true']) {
        const { deps } = await expectApp(build({}, { customLlmEnabled }), 'endpoint_disabled')
        expect(mintCalls(deps)).toBe(0)
      }
    })

    it('when the key, the agent id or the session secret is missing', async () => {
      for (const env of [{ apiKey: undefined }, { agentId: undefined }, { sessionSecret: undefined }, { sessionSecret: 'too-short' }]) {
        const { deps } = await expectApp(build({}, env), 'not_configured')
        expect(mintCalls(deps)).toBe(0)
      }
    })

    it('when both mints fail, with the upstream detail logged and not returned', async () => {
      const refuse = () => new Response('missing the permission convai_write', { status: 401 })
      const { lines } = await expectApp(build({ fetchImpl: elevenLabs({ token: refuse, signed: refuse }) as unknown as typeof fetch }), 'mint_failed')
      expect(lines.find((l) => l.event === 'voice.agent_token.app')).toMatchObject({ reason: 'mint_failed', level: 50 })
      expect(String(lines.find((l) => l.event === 'voice.agent_token.app')?.detail)).toContain('convai_write')
    })

    it('when an ownership read throws', async () => {
      const { deps, lines } = await expectApp(build({ getBoard: vi.fn(async () => Promise.reject(new Error('boards read: boom'))) }), 'error')
      expect(mintCalls(deps)).toBe(0)
      expect(lines.find((l) => l.event === 'voice.agent_token.app')).toMatchObject({ reason: 'error', detail: 'boards read: boom' })
    })

    it('when the session has no anchor edge and the request names none', async () => {
      const getSession = vi.fn(async () => ({ userId: USER, anchorEdgeId: null, endedAt: null }))
      const { deps } = await expectApp(build({ getSession }), 'no_anchor_edge', { voice_session_id: SESSION, board_id: BOARD })
      expect(mintCalls(deps)).toBe(0)
    })
  })

  it('is 400 for a body without the two uuids, or with a malformed edge id', async () => {
    const { app, deps } = build()
    for (const payload of [{}, { voice_session_id: SESSION }, { ...BODY, board_id: 'x' }, { ...BODY, anchor_edge_id: 'x' }, { ...BODY, anchor_edge_id: 7 }]) {
      expect((await post(app, payload)).statusCode).toBe(400)
    }
    expect(deps.getSession).not.toHaveBeenCalled()
  })

  it('is one 404 for a session, board or edge that is missing, someone else\'s, or on another board, and mints nothing', async () => {
    const cases: Partial<VoiceAgentTokenDeps>[] = [
      { getSession: vi.fn(async () => null) },
      { getSession: vi.fn(async () => ({ userId: OTHER_USER, anchorEdgeId: EDGE, endedAt: null })) },
      { getBoard: vi.fn(async () => null) },
      { getBoard: vi.fn(async () => ({ userId: OTHER_USER })) },
      { getEdge: vi.fn(async () => null) },
      { getEdge: vi.fn(async () => ({ userId: OTHER_USER, boardId: BOARD })) },
      { getEdge: vi.fn(async () => ({ userId: USER, boardId: '99999999-9999-4999-8999-999999999999' })) },
    ]
    for (const overrides of cases) {
      const { app, deps } = build(overrides)
      const res = await post(app)
      expect(res.statusCode).toBe(404)
      expect(res.json()).toEqual({ error: 'not found' })
      expect(mintCalls(deps)).toBe(0)
    }
  })

  it('is 409 for a session that has ended, or an edge other than the one the session was launched from', async () => {
    const ended = build({ getSession: vi.fn(async () => ({ userId: USER, anchorEdgeId: EDGE, endedAt: '2026-12-08T00:00:00Z' })) })
    expect((await post(ended.app)).statusCode).toBe(409)
    const moved = build()
    expect((await post(moved.app, { ...BODY, anchor_edge_id: OTHER_EDGE })).statusCode).toBe(409)
    expect(mintCalls(ended.deps) + mintCalls(moved.deps)).toBe(0)
  })
})

describe('supabaseOwnershipReads', () => {
  function fakeClient(rows: Record<string, { data?: unknown; error?: { message: string } }>) {
    const calls: [string, string, string, unknown][] = []
    const client = {
      from: (table: string) => {
        let columns = ''
        const query = {
          select: (c: string) => ((columns = c), query),
          eq: (col: string, val: unknown) => (calls.push([table, columns, col, val]), query),
          maybeSingle: async () => ({ data: rows[table]?.data ?? null, error: rows[table]?.error ?? null }),
        }
        return query
      },
    }
    return { reads: supabaseOwnershipReads(client as unknown as SupabaseClient), calls }
  }

  it('reads each owner by id', async () => {
    const { reads, calls } = fakeClient({
      voice_sessions: { data: { user_id: USER, anchor_edge_id: EDGE, ended_at: null } },
      boards: { data: { user_id: USER } },
      edges: { data: { user_id: USER, board_id: BOARD } },
    })
    expect(await reads.getSession(SESSION)).toEqual({ userId: USER, anchorEdgeId: EDGE, endedAt: null })
    expect(await reads.getBoard(BOARD)).toEqual({ userId: USER })
    expect(await reads.getEdge(EDGE)).toEqual({ userId: USER, boardId: BOARD })
    expect(calls).toEqual([
      ['voice_sessions', 'user_id, anchor_edge_id, ended_at', 'id', SESSION],
      ['boards', 'user_id', 'id', BOARD],
      ['edges', 'user_id, board_id', 'id', EDGE],
    ])
  })

  it('answers null for a missing row and throws on a read error', async () => {
    const { reads } = fakeClient({ boards: { error: { message: 'boom' } } })
    expect(await reads.getSession(SESSION)).toBeNull()
    await expect(reads.getBoard(BOARD)).rejects.toThrow('boards read: boom')
  })
})
