import type { FastifyInstance } from 'fastify'
import type { EndedBy, FinalizeResult } from './finalize.js'
import { AGENTS_PIPELINE, type AgentSession } from './store.js'

// POST /api/voice-session-end — what the client calls when an Agents call
// hangs up. It sends a session id and its own JWT, nothing else: what was
// said, when the call ended and why all come from ElevenLabs' record, read by
// the server. The answer is 202 at once; the work happens behind it.
//
// Right after a hang-up ElevenLabs is usually still closing the conversation,
// so the first attempt often finds it not ready. The route tries again on
// END_RETRY_DELAYS_MS and then leaves the session to the sweep (endSweep.ts),
// which is also what ends a session whose client never called this.

/** Waits between attempts, from the request: about 80 s in all. */
export const END_RETRY_DELAYS_MS = [0, 2_000, 5_000, 10_000, 20_000, 40_000]

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface VoiceSessionEndRouteDeps {
  verifyUserToken: (token: string) => Promise<string | null>
  getSession: (sessionId: string) => Promise<AgentSession | null>
  finalize: (sessionId: string, endedBy: EndedBy) => Promise<FinalizeResult>
  retryDelaysMs?: number[]
  /** Test seam; defaults to setTimeout. */
  schedule?: (fn: () => void, ms: number) => void
}

/**
 * Supabase-JWT gated. Body: `voice_session_id`. A session that is missing or
 * someone else's is one 404 (the service-role read bypasses RLS, so ownership
 * is checked here, as in depositsRoute.ts). 409 for a session that is not an
 * Agents one: the app's pipeline ends its own. 200 `{ ended: true }` when it
 * has already ended, else 202 `{ accepted: true }`.
 */
export function registerVoiceSessionEndRoute(app: FastifyInstance, deps: VoiceSessionEndRouteDeps): void {
  const delays = deps.retryDelaysMs ?? END_RETRY_DELAYS_MS
  const schedule = deps.schedule ?? ((fn, ms) => void setTimeout(fn, ms))

  app.post<{ Body: { voice_session_id?: unknown } }>('/api/voice-session-end', async (req, reply) => {
    const auth = req.headers.authorization
    if (!auth?.startsWith('Bearer ')) return reply.code(401).send({ error: 'missing bearer token' })
    const userId = await deps.verifyUserToken(auth.slice('Bearer '.length))
    if (!userId) return reply.code(401).send({ error: 'invalid token' })

    const sessionId = req.body?.voice_session_id
    if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) {
      return reply.code(400).send({ error: 'voice_session_id (uuid) is required' })
    }

    const session = await deps.getSession(sessionId)
    if (!session || session.userId !== userId) return reply.code(404).send({ error: 'session not found' })
    if (session.pipeline !== AGENTS_PIPELINE) return reply.code(409).send({ error: 'not an agents session' })
    if (session.endedAt) return reply.code(200).send({ ended: true })

    const log = req.log
    const attempt = (n: number): void => {
      schedule(() => {
        void deps.finalize(sessionId, 'client').then((result) => {
          const waiting = result.outcome === 'not_ready' || result.outcome === 'unavailable'
          if (waiting && n + 1 < delays.length) return attempt(n + 1)
          if (waiting) {
            log.info(
              { event: 'voice.agents.session_end_deferred', sessionId, outcome: result.outcome, detail: result.detail, attempts: n + 1 },
              'agents session end left to the sweep',
            )
          }
        })
      }, delays[n] ?? 0)
    }
    attempt(0)
    return reply.code(202).send({ accepted: true })
  })
}
