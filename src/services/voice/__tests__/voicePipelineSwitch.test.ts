import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_TOKEN_TIMEOUT_MS,
  VOICE_PIPELINE_FLAG,
  parseVoicePipelineFlag,
  readVoicePipelineFlag,
  requestAgentCredential,
  requestVoiceSessionEnd,
} from '../voicePipelineSwitch'

const SESSION = '11111111-2222-4333-8444-555555555555'
const BOARD = '22222222-3333-4444-8555-666666666666'
const EDGE = '33333333-4444-4555-8666-777777777777'
const INPUT = { sessionId: SESSION, boardId: BOARD, anchorEdgeId: EDGE }

function jsonFetch(body: unknown, status = 200) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
}
const deps = (fetchImpl: typeof fetch) => ({ getAccessToken: async () => 'jwt-abc', fetchImpl })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the weave.voicePipeline flag', () => {
  it('opts in only on exactly "agents"', () => {
    expect(parseVoicePipelineFlag('agents')).toBe('agents')
    expect(parseVoicePipelineFlag(' Agents ')).toBe('agents')
    expect(parseVoicePipelineFlag('app')).toBe('app')
    expect(parseVoicePipelineFlag(null)).toBe('app')
    expect(parseVoicePipelineFlag('')).toBe('app')
    expect(parseVoicePipelineFlag('1')).toBe('app')
    expect(parseVoicePipelineFlag('true')).toBe('app')
  })

  it('reads localStorage, and is the app pipeline when there is no flag or no storage', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null })
    expect(readVoicePipelineFlag()).toBe('app')
    values.set(VOICE_PIPELINE_FLAG, 'agents')
    expect(readVoicePipelineFlag()).toBe('agents')
    values.set(VOICE_PIPELINE_FLAG, 'app')
    expect(readVoicePipelineFlag()).toBe('app')

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('storage is blocked')
      },
    })
    expect(readVoicePipelineFlag()).toBe('app')
  })
})

describe('requestAgentCredential', () => {
  it('POSTs the session, board and anchor edge with the user token', async () => {
    const fetchImpl = jsonFetch({ pipeline: 'app', reason: 'switch_off' })
    await requestAgentCredential(INPUT, deps(fetchImpl))

    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!
    expect(url).toBe('https://weave-media.fly.dev/api/voice-agent-token')
    expect(init).toMatchObject({
      method: 'POST',
      headers: { Authorization: 'Bearer jwt-abc', 'Content-Type': 'application/json' },
    })
    expect(JSON.parse(init!.body as string)).toEqual({
      voice_session_id: SESSION,
      board_id: BOARD,
      anchor_edge_id: EDGE,
    })
    expect(init!.signal).toBeInstanceOf(AbortSignal)
  })

  it('leaves the anchor edge out when the client holds none', async () => {
    const fetchImpl = jsonFetch({ pipeline: 'app', reason: 'switch_off' })
    await requestAgentCredential({ ...INPUT, anchorEdgeId: null }, deps(fetchImpl))
    const [, init] = vi.mocked(fetchImpl).mock.calls[0]!
    expect(JSON.parse(init!.body as string)).toEqual({ voice_session_id: SESSION, board_id: BOARD })
  })

  it('returns the WebRTC credential and the session token on "agents"', async () => {
    const fetchImpl = jsonFetch({
      pipeline: 'agents',
      connection: 'webrtc',
      conversation_token: 'el-token',
      conversation_id: 'conv_1',
      session_token: 'weave-token',
    })
    expect(await requestAgentCredential(INPUT, deps(fetchImpl))).toEqual({
      pipeline: 'agents',
      connection: {
        credential: { connectionType: 'webrtc', conversationToken: 'el-token' },
        sessionToken: 'weave-token',
      },
    })
  })

  it('returns the signed URL on the WebSocket fallback', async () => {
    const fetchImpl = jsonFetch({
      pipeline: 'agents',
      connection: 'websocket',
      signed_url: 'wss://el.example/signed',
      conversation_id: null,
      session_token: 'weave-token',
    })
    expect(await requestAgentCredential(INPUT, deps(fetchImpl))).toEqual({
      pipeline: 'agents',
      connection: {
        credential: { connectionType: 'websocket', signedUrl: 'wss://el.example/signed' },
        sessionToken: 'weave-token',
      },
    })
  })

  it('passes the server\'s "app" answer through with its reason', async () => {
    expect(await requestAgentCredential(INPUT, deps(jsonFetch({ pipeline: 'app', reason: 'mint_failed' })))).toEqual({
      pipeline: 'app',
      reason: 'mint_failed',
    })
    expect(await requestAgentCredential(INPUT, deps(jsonFetch({})))).toEqual({ pipeline: 'app', reason: 'server_app' })
  })

  it('answers "app" on an HTTP error, a network error and an unreadable body', async () => {
    expect(await requestAgentCredential(INPUT, deps(jsonFetch({ error: 'invalid token' }, 401)))).toEqual({
      pipeline: 'app',
      reason: 'http_401',
    })
    // A 5xx whose body claims "agents" is still an error: the status decides.
    expect(await requestAgentCredential(INPUT, deps(jsonFetch({ pipeline: 'agents' }, 502)))).toEqual({
      pipeline: 'app',
      reason: 'http_502',
    })
    const offline = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    expect(await requestAgentCredential(INPUT, deps(offline))).toEqual({ pipeline: 'app', reason: 'request_failed' })
    const notJson = vi.fn(async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch
    expect(await requestAgentCredential(INPUT, deps(notJson))).toEqual({ pipeline: 'app', reason: 'request_failed' })
  })

  it('answers "app" with reason timeout when the server does not answer in time', async () => {
    const never = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
        }),
    ) as unknown as typeof fetch
    const startedAt = Date.now()
    expect(await requestAgentCredential(INPUT, { ...deps(never), timeoutMs: 30 })).toEqual({
      pipeline: 'app',
      reason: 'timeout',
    })
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(AGENT_TOKEN_TIMEOUT_MS).toBe(6000)
  })

  it('does not call the server without a Supabase session', async () => {
    const fetchImpl = jsonFetch({ pipeline: 'agents' })
    expect(await requestAgentCredential(INPUT, { getAccessToken: async () => null, fetchImpl })).toEqual({
      pipeline: 'app',
      reason: 'no_session',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('stays on "agents" with no connection when the answer cannot be used', async () => {
    // The server labelled the row before it answered, so this must not become "app".
    const noCredential = await requestAgentCredential(
      INPUT,
      deps(jsonFetch({ pipeline: 'agents', connection: 'webrtc', session_token: 'weave-token' })),
    )
    expect(noCredential).toMatchObject({ pipeline: 'agents', connection: null })
    const noSessionToken = await requestAgentCredential(
      INPUT,
      deps(jsonFetch({ pipeline: 'agents', connection: 'webrtc', conversation_token: 'el-token' })),
    )
    expect(noSessionToken).toMatchObject({ pipeline: 'agents', connection: null })
  })
})

describe('requestVoiceSessionEnd', () => {
  it('POSTs the session id with the user token and keepalive', async () => {
    const fetchImpl = jsonFetch({ accepted: true }, 202)
    await requestVoiceSessionEnd(SESSION, deps(fetchImpl))

    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!
    expect(url).toBe('https://weave-media.fly.dev/api/voice-session-end')
    expect(init).toMatchObject({
      method: 'POST',
      keepalive: true,
      headers: { Authorization: 'Bearer jwt-abc', 'Content-Type': 'application/json' },
    })
    // The session id and nothing else: what was said comes from ElevenLabs' record.
    expect(JSON.parse(init!.body as string)).toEqual({ voice_session_id: SESSION })
  })

  it('never throws: no session, a refusal and a network error are warnings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = jsonFetch({ accepted: true }, 202)
    await requestVoiceSessionEnd(SESSION, { getAccessToken: async () => null, fetchImpl })
    expect(fetchImpl).not.toHaveBeenCalled()

    await requestVoiceSessionEnd(SESSION, deps(jsonFetch({ error: 'not an agents session' }, 409)))
    const offline = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    await expect(requestVoiceSessionEnd(SESSION, deps(offline))).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(3)
  })
})
