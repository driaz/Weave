import { createHmac, timingSafeEqual } from 'node:crypto'

// The Weave session token: which user, board, anchor edge and voice session a
// call belongs to, signed by the media server (HMAC-SHA256) after it has
// checked the caller's Supabase JWT and ownership of all three. The browser
// carries it to ElevenLabs, ElevenLabs sends it back on every custom-LLM
// request, and nothing else the browser says about identity is believed.
// Stateless, so both Fly machines verify it without a shared store.
//
//   v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256(secret, "v1.<payload>"))>

/**
 * How long a token verifies. It must outlive the call, because every request
 * of the call is checked: 15 minutes to start a conversation plus the agent's
 * 30-minute cap, with margin. Raise it with the cap.
 */
export const SESSION_TOKEN_TTL_SECONDS = 60 * 60
/** A shorter secret is treated as not configured. */
export const SESSION_SECRET_MIN_LENGTH = 32

const VERSION = 'v1'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SessionClaims {
  sessionId: string
  userId: string
  boardId: string
  edgeId: string
  /** Unix seconds. */
  expiresAt: number
}

export type SessionTokenFailure = 'malformed' | 'bad_signature' | 'expired'
export type SessionTokenResult = { ok: true; claims: SessionClaims } | { ok: false; reason: SessionTokenFailure }

export function sessionSecretUsable(secret: string | undefined): secret is string {
  return typeof secret === 'string' && secret.length >= SESSION_SECRET_MIN_LENGTH
}

function mac(secret: string, body: string): Buffer {
  return createHmac('sha256', secret).update(body).digest()
}

export function signSessionToken(claims: SessionClaims, secret: string): string {
  const payload = { sid: claims.sessionId, uid: claims.userId, bid: claims.boardId, eid: claims.edgeId, exp: claims.expiresAt }
  const body = `${VERSION}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
  return `${body}.${mac(secret, body).toString('base64url')}`
}

/** Never throws. The signature is checked before the payload is parsed. */
export function verifySessionToken(token: string, secret: string, nowMs: number = Date.now()): SessionTokenResult {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== VERSION || !parts[1] || !parts[2]) return { ok: false, reason: 'malformed' }
  const expected = mac(secret, `${parts[0]}.${parts[1]}`)
  const given = Buffer.from(parts[2], 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  const { sid, uid, bid, eid, exp } = payload ?? {}
  const ids = [sid, uid, bid, eid]
  if (!ids.every((id): id is string => typeof id === 'string' && UUID_RE.test(id)) || typeof exp !== 'number') {
    return { ok: false, reason: 'malformed' }
  }
  if (exp * 1000 <= nowMs) return { ok: false, reason: 'expired' }
  return { ok: true, claims: { sessionId: ids[0]!, userId: ids[1]!, boardId: ids[2]!, edgeId: ids[3]!, expiresAt: exp } }
}

export type TokenRoute = 'header' | 'extra_body' | 'body'
export type TokenStatus = 'valid' | 'absent' | SessionTokenFailure

/** The request header the agent binds to the `secret__weave_session` dynamic variable (route C). */
export const SESSION_HEADER = 'x-weave-session'
/** The key the client puts in `customLlmExtraBody` (route B). */
export const SESSION_BODY_KEY = 'weave_session'

export interface SessionRead {
  claims: SessionClaims | null
  /** The route the accepted token arrived on. */
  route: TokenRoute | null
  /** What each route carried. Statuses only: a token is never logged. */
  status: Record<TokenRoute, TokenStatus>
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined)

/**
 * Look for the token on each route ElevenLabs may deliver it by, in order of
 * preference: the bound header, the nested extra body, an extra body merged
 * into the top level (the docs describe both shapes). The first valid one wins.
 */
export function readSessionToken(
  headers: Record<string, string | string[] | undefined>,
  body: Record<string, unknown>,
  secret: string,
  nowMs: number = Date.now(),
): SessionRead {
  const header = headers[SESSION_HEADER]
  const extra = body.elevenlabs_extra_body
  const candidates: [TokenRoute, string | undefined][] = [
    ['header', str(Array.isArray(header) ? header[0] : header)],
    ['extra_body', extra && typeof extra === 'object' ? str((extra as Record<string, unknown>)[SESSION_BODY_KEY]) : undefined],
    ['body', str(body[SESSION_BODY_KEY])],
  ]
  const read: SessionRead = { claims: null, route: null, status: { header: 'absent', extra_body: 'absent', body: 'absent' } }
  for (const [route, token] of candidates) {
    if (!token) continue
    const result = verifySessionToken(token, secret, nowMs)
    read.status[route] = result.ok ? 'valid' : result.reason
    if (result.ok && !read.claims) {
      read.claims = result.claims
      read.route = route
    }
  }
  return read
}
