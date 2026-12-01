import type { FastifyInstance } from 'fastify'
import type { DepositSession, DepositTrigger } from './generateDeposits.js'

// POST /api/voice-deposits — the session-end fire. The client calls it once
// after endSession() has stamped ended_at; the server answers 202 at once and
// generates in the background. The client holds no write credential: it sends
// a session id and its own JWT, nothing else.

/**
 * Wait before reading the transcript. Teardown does not wait for a last
 * in-flight utterance insert, and skip-by-default would freeze a transcript
 * read one row short for good.
 */
export const DEPOSITS_SETTLE_MS = 20_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The kill switch. Anything but exactly '1' is off. */
export function depositsEnabled(flag: string | undefined): boolean {
  return flag === '1'
}

export interface VoiceDepositsRouteDeps {
  isEnabled: () => boolean
  verifyUserToken: (token: string) => Promise<string | null>
  getSession: (sessionId: string) => Promise<DepositSession | null>
  generate: (sessionId: string, firedBy: DepositTrigger) => Promise<unknown>
  settleMs?: number
  /** Test seam; defaults to setTimeout. */
  schedule?: (fn: () => void, ms: number) => void
}

export function registerVoiceDepositsRoute(app: FastifyInstance, deps: VoiceDepositsRouteDeps): void {
  const settleMs = deps.settleMs ?? DEPOSITS_SETTLE_MS
  const schedule = deps.schedule ?? ((fn, ms) => void setTimeout(fn, ms))

  app.post<{ Body: { session_id?: unknown } }>('/api/voice-deposits', async (req, reply) => {
    const auth = req.headers.authorization
    if (!auth?.startsWith('Bearer ')) return reply.code(401).send({ error: 'missing bearer token' })
    const userId = await deps.verifyUserToken(auth.slice('Bearer '.length))
    if (!userId) return reply.code(401).send({ error: 'invalid token' })

    const sessionId = req.body?.session_id
    if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) {
      return reply.code(400).send({ error: 'session_id (uuid) is required' })
    }

    if (!deps.isEnabled()) {
      req.log.info({ event: 'deposits.disabled', sessionId }, 'deposits fire ignored: DEPOSITS_AUTO_ENABLED is off')
      return reply.code(202).send({ accepted: false, reason: 'disabled' })
    }

    // The service-role client bypasses RLS, so ownership is checked here.
    // Someone else's session and a missing one are the same answer.
    const session = await deps.getSession(sessionId)
    if (!session || session.userId !== userId) {
      req.log.warn({ event: 'deposits.session_not_found', sessionId }, 'deposits fire: session not found for caller')
      return reply.code(404).send({ error: 'session not found' })
    }
    // A session still open must not be summarized: the draw would be partial
    // and skip-by-default would keep it. The sweep picks it up if it never ends.
    if (!session.endedAt) {
      req.log.warn({ event: 'deposits.not_ended', sessionId }, 'deposits fire: session has no ended_at')
      return reply.code(409).send({ accepted: false, reason: 'not_ended' })
    }

    req.log.info({ event: 'deposits.fire', sessionId, firedBy: 'session_end', settleMs }, 'deposits fire accepted')
    const log = req.log
    schedule(() => {
      deps.generate(sessionId, 'session_end').catch((err: unknown) => {
        log.error(
          { event: 'deposits.unhandled', sessionId, error: err instanceof Error ? err.message : String(err) },
          'deposits generation threw',
        )
      })
    }, settleMs)

    return reply.code(202).send({ accepted: true })
  })
}
