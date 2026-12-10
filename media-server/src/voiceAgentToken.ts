import type { FastifyInstance } from 'fastify'
import { SESSION_TOKEN_TTL_SECONDS, sessionSecretUsable, signSessionToken } from './customLlm/sessionToken.js'

// POST /api/voice-agent-token: what the app asks on Speak. The answer says
// which voice pipeline to run. "agents" comes with a short-lived ElevenLabs
// credential for the private agent (the API key stays here, as in
// sttToken.ts) and the Weave session token the agent sends back to
// /v1/chat/completions on every request. Anything short of that answers
// "app", the pipeline the app already has: the switch fails toward it.

export const CONVERSATION_TOKEN_URL = 'https://api.elevenlabs.io/v1/convai/conversation/token'
export const SIGNED_URL_URL = 'https://api.elevenlabs.io/v1/convai/conversation/get-signed-url'
/** Per upstream call, as STT_TOKEN_TIMEOUT_MS. Two calls at most: the worst case is twice this. */
export const AGENT_MINT_TIMEOUT_MS = 5000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value)

/** The switch (Fly secret VOICE_PIPELINE). Anything but exactly 'agents' is the app's pipeline. */
export function pipelineIsAgents(flag: string | undefined): boolean {
  return flag === 'agents'
}

export type AgentCredential =
  | { ok: true; connection: 'webrtc'; conversationToken: string; conversationId: string | null }
  | { ok: true; connection: 'websocket'; signedUrl: string }
  | { ok: false; detail: string }

async function getJson(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ json: Record<string, unknown> } | { error: string }> {
  try {
    const upstream = await fetchImpl(url, { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(timeoutMs) })
    if (!upstream.ok) return { error: `${upstream.status} ${(await upstream.text().catch(() => '')).slice(0, 300)}` }
    return { json: ((await upstream.json().catch(() => null)) ?? {}) as Record<string, unknown> }
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') return { error: `timed out after ${timeoutMs} ms` }
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Mint the credential the browser starts the conversation with: a WebRTC
 * conversation token (the SDK's default for voice, and it names the
 * conversation), else a signed WebSocket URL. Both need `convai_write` on the
 * key. Never throws.
 */
export async function mintAgentCredential(
  apiKey: string,
  agentId: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = AGENT_MINT_TIMEOUT_MS,
): Promise<AgentCredential> {
  const query = `?agent_id=${encodeURIComponent(agentId)}`
  const token = await getJson(`${CONVERSATION_TOKEN_URL}${query}`, apiKey, fetchImpl, timeoutMs)
  if ('json' in token && typeof token.json.token === 'string' && token.json.token) {
    const conversationId = typeof token.json.conversation_id === 'string' ? token.json.conversation_id : null
    return { ok: true, connection: 'webrtc', conversationToken: token.json.token, conversationId }
  }
  const signed = await getJson(`${SIGNED_URL_URL}${query}`, apiKey, fetchImpl, timeoutMs)
  if ('json' in signed && typeof signed.json.signed_url === 'string' && signed.json.signed_url) {
    return { ok: true, connection: 'websocket', signedUrl: signed.json.signed_url }
  }
  const why = (r: typeof token) => ('error' in r ? r.error : 'response had no credential')
  return { ok: false, detail: `conversation token: ${why(token)}; signed url: ${why(signed)}` }
}

export interface VoiceAgentTokenDeps {
  verifyUserToken: (token: string) => Promise<string | null>
  getEnv: () => { pipeline?: string; customLlmEnabled?: string; apiKey?: string; agentId?: string; sessionSecret?: string }
  /** Service-role reads: RLS is bypassed, so the route compares every owner to the caller. */
  getSession: (id: string) => Promise<{ userId: string; anchorEdgeId: string | null; endedAt: string | null } | null>
  getBoard: (id: string) => Promise<{ userId: string } | null>
  getEdge: (id: string) => Promise<{ userId: string; boardId: string } | null>
  /**
   * Label the session row as an Agents one and record the conversation the
   * mint named (null on a signed URL, which names none: the endpoint takes it
   * from the call's first request). Throws when the row could not be written.
   */
  stampSession?: (sessionId: string, conversationId: string | null) => Promise<void>
  fetchImpl?: typeof fetch
  timeoutMs?: number
  /** Test seam; defaults to Date.now. */
  now?: () => number
}

type Body = { voice_session_id?: unknown; board_id?: unknown; anchor_edge_id?: unknown }

/**
 * Supabase-JWT gated. Body: `voice_session_id`, `board_id`, and optionally
 * `anchor_edge_id` (the session row's own is used when it is left out).
 * 200 `{ pipeline: 'app', reason }` or `{ pipeline: 'agents', connection,
 * conversation_token | signed_url, conversation_id, session_token,
 * session_expires_at }`. A session, board or edge that is missing or someone
 * else's is one 404. Answering "agents" also marks the session row:
 * `pipeline = 'agents'` and the conversation id (migration 047).
 */
export function registerVoiceAgentTokenRoute(app: FastifyInstance, deps: VoiceAgentTokenDeps): void {
  app.post<{ Body: Body }>('/api/voice-agent-token', async (req, reply) => {
    const auth = req.headers.authorization
    if (!auth?.startsWith('Bearer ')) return reply.code(401).send({ error: 'missing bearer token' })
    const userId = await deps.verifyUserToken(auth.slice('Bearer '.length))
    if (!userId) return reply.code(401).send({ error: 'invalid token' })

    reply.header('Cache-Control', 'no-store')
    const useApp = (reason: string, detail?: string) => {
      const level = reason === 'switch_off' ? 'info' : 'error'
      req.log[level]({ event: 'voice.agent_token.app', reason, detail }, 'voice.agent_token.app')
      return reply.send({ pipeline: 'app', reason })
    }

    // The switch is read before the body: while it says "app", that is the answer whatever was sent.
    const env = deps.getEnv()
    if (!pipelineIsAgents(env.pipeline)) return useApp('switch_off')
    if (env.customLlmEnabled !== '1') return useApp('endpoint_disabled')
    if (!env.apiKey || !env.agentId || !sessionSecretUsable(env.sessionSecret)) return useApp('not_configured')
    const { apiKey, agentId, sessionSecret } = env

    const sessionId = req.body?.voice_session_id
    const boardId = req.body?.board_id
    const requestedEdge = req.body?.anchor_edge_id ?? null
    if (!isUuid(sessionId) || !isUuid(boardId) || (requestedEdge !== null && !isUuid(requestedEdge))) {
      return reply.code(400).send({ error: 'voice_session_id and board_id (uuid) are required; anchor_edge_id is a uuid when given' })
    }

    try {
      const notFound = () => reply.code(404).send({ error: 'not found' })
      const [session, board] = await Promise.all([deps.getSession(sessionId), deps.getBoard(boardId)])
      if (!session || session.userId !== userId || !board || board.userId !== userId) return notFound()
      if (session.endedAt) return reply.code(409).send({ error: 'session has ended' })
      // The session row records the edge it was launched from; a request cannot move it to another.
      if (requestedEdge && session.anchorEdgeId && requestedEdge !== session.anchorEdgeId) {
        return reply.code(409).send({ error: 'anchor edge does not match the session' })
      }
      const edgeId = requestedEdge ?? session.anchorEdgeId
      // The endpoint opens from an edge; a session without one stays on the app's pipeline.
      if (!edgeId) return useApp('no_anchor_edge')
      const edge = await deps.getEdge(edgeId)
      if (!edge || edge.userId !== userId || edge.boardId !== boardId) return notFound()

      const startedAt = Date.now()
      const credential = await mintAgentCredential(apiKey, agentId, deps.fetchImpl, deps.timeoutMs)
      const durationMs = Date.now() - startedAt
      if (!credential.ok) return useApp('mint_failed', credential.detail)

      // The label goes on before the credential goes out: an Agents call must
      // never run on a row that does not say so. A row that cannot be labelled
      // (047 not applied, the session ended meanwhile) stays on the app's pipeline.
      if (deps.stampSession) {
        try {
          await deps.stampSession(sessionId, credential.connection === 'webrtc' ? credential.conversationId : null)
        } catch (err) {
          return useApp('stamp_failed', err instanceof Error ? err.message : String(err))
        }
      }

      const expiresAt = Math.floor((deps.now ?? Date.now)() / 1000) + SESSION_TOKEN_TTL_SECONDS
      const sessionToken = signSessionToken({ sessionId, userId, boardId, edgeId, expiresAt }, sessionSecret)
      req.log.info(
        { event: 'voice.agent_token.minted', sessionId, connection: credential.connection, durationMs },
        'voice.agent_token.minted',
      )
      return reply.send({
        pipeline: 'agents',
        connection: credential.connection,
        ...(credential.connection === 'webrtc'
          ? { conversation_token: credential.conversationToken, conversation_id: credential.conversationId }
          : { signed_url: credential.signedUrl, conversation_id: null }),
        session_token: sessionToken,
        session_expires_at: new Date(expiresAt * 1000).toISOString(),
      })
    } catch (err) {
      return useApp('error', err instanceof Error ? err.message : String(err))
    }
  })
}
