/**
 * Which voice pipeline a Speak click runs, and the two media-server calls the
 * ElevenLabs Agents pipeline needs (step 5 of the Agents plan).
 *
 * Agents runs only when BOTH hold: the media server answers pipeline "agents"
 * (VOICE_PIPELINE on Fly), and this browser has opted in. Without the opt-in
 * the token route is never called, so the app's own pipeline runs untouched.
 *
 *   localStorage.setItem('weave.voicePipeline', 'agents')  // opt in
 *   localStorage.setItem('weave.voicePipeline', 'app')     // always the app pipeline
 *   localStorage.removeItem('weave.voicePipeline')         // the app pipeline (the default)
 */
import { supabase } from '../supabaseClient'

export const VOICE_PIPELINE_FLAG = 'weave.voicePipeline'
/**
 * The media server gives ElevenLabs 5 s per mint call; allow for the hop. It
 * may make a second call when the first fails, so a late "agents" answer can
 * still label the row after this gives up: rare, and visible on the row.
 */
export const AGENT_TOKEN_TIMEOUT_MS = 6000
const MEDIA_URL = 'https://weave-media.fly.dev'
const AGENT_TOKEN_URL = `${MEDIA_URL}/api/voice-agent-token`
const SESSION_END_URL = `${MEDIA_URL}/api/voice-session-end`

export type VoicePipeline = 'app' | 'agents'

/** Anything but exactly 'agents' is the app's pipeline. */
export function parseVoicePipelineFlag(raw: string | null): VoicePipeline {
  return (raw ?? '').trim().toLowerCase() === 'agents' ? 'agents' : 'app'
}

export function readVoicePipelineFlag(): VoicePipeline {
  try {
    return parseVoicePipelineFlag(localStorage.getItem(VOICE_PIPELINE_FLAG))
  } catch {
    return 'app'
  }
}

/** What the ElevenLabs SDK starts the conversation with. */
export type AgentCredential =
  | { connectionType: 'webrtc'; conversationToken: string }
  | { connectionType: 'websocket'; signedUrl: string }

export interface AgentConnection {
  credential: AgentCredential
  /** Weave's own session token: the agent sends it back to the endpoint on every request. */
  sessionToken: string
}

export type AgentTokenAnswer =
  /** Run the app's pipeline on the same row: the server has not labelled it. */
  | { pipeline: 'app'; reason: string }
  /**
   * The server has labelled the row as an Agents one. `connection` is null
   * when the answer cannot be used; the app's pipeline must not run either way.
   */
  | { pipeline: 'agents'; connection: AgentConnection | null; reason?: string }

export interface AgentTokenInput {
  sessionId: string
  boardId: string
  anchorEdgeId: string | null
}

export interface MediaCallDeps {
  getAccessToken?: () => Promise<string | null>
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

async function sessionAccessToken(): Promise<string | null> {
  if (!supabase) return null
  const { data } = await supabase.auth.getSession()
  return data.session?.access_token ?? null
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/**
 * Ask the media server which pipeline to run for a session row that already
 * exists. Never throws: an "app" answer, an error or a timeout all come back
 * as `pipeline: 'app'`.
 */
export async function requestAgentCredential(
  input: AgentTokenInput,
  deps: MediaCallDeps = {},
): Promise<AgentTokenAnswer> {
  const app = (reason: string): AgentTokenAnswer => ({ pipeline: 'app', reason })
  let json: Record<string, unknown>
  try {
    const token = await (deps.getAccessToken ?? sessionAccessToken)()
    if (!token) return app('no_session')
    const response = await (deps.fetchImpl ?? fetch)(AGENT_TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voice_session_id: input.sessionId,
        board_id: input.boardId,
        // Left out when the client holds no edge id: the server uses the row's own.
        ...(input.anchorEdgeId ? { anchor_edge_id: input.anchorEdgeId } : {}),
      }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? AGENT_TOKEN_TIMEOUT_MS),
    })
    if (!response.ok) return app(`http_${response.status}`)
    json = ((await response.json()) ?? {}) as Record<string, unknown>
  } catch (err) {
    return app(err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'request_failed')
  }

  if (json.pipeline !== 'agents') return app(nonEmpty(json.reason) ? json.reason : 'server_app')

  const unusable = (reason: string): AgentTokenAnswer => ({ pipeline: 'agents', connection: null, reason })
  const sessionToken = json.session_token
  if (!nonEmpty(sessionToken)) return unusable('The voice server sent no session token')
  if (json.connection === 'webrtc' && nonEmpty(json.conversation_token)) {
    return {
      pipeline: 'agents',
      connection: {
        credential: { connectionType: 'webrtc', conversationToken: json.conversation_token },
        sessionToken,
      },
    }
  }
  if (json.connection === 'websocket' && nonEmpty(json.signed_url)) {
    return {
      pipeline: 'agents',
      connection: { credential: { connectionType: 'websocket', signedUrl: json.signed_url }, sessionToken },
    }
  }
  return unusable('The voice server sent no credential')
}

/**
 * Tell the media server an Agents call is over. It ends the session row from
 * ElevenLabs' record; the client sends only the session id. Best-effort, as
 * the deposits fire: never throws, and a lost call is the server sweep's job.
 * `keepalive` lets the request outlive the page.
 */
export async function requestVoiceSessionEnd(
  sessionId: string,
  deps: Omit<MediaCallDeps, 'timeoutMs'> = {},
): Promise<void> {
  try {
    const token = await (deps.getAccessToken ?? sessionAccessToken)()
    if (!token) {
      console.warn('[voiceSessionEnd] skipped: no Supabase session')
      return
    }
    const response = await (deps.fetchImpl ?? fetch)(SESSION_END_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice_session_id: sessionId }),
      keepalive: true,
    })
    if (!response.ok) {
      console.warn(`[voiceSessionEnd] ${sessionId} was not accepted (${response.status})`)
    }
  } catch (err) {
    console.warn(`[voiceSessionEnd] ${sessionId} failed:`, err)
  }
}
