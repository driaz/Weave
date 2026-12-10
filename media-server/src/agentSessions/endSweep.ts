import type { EndedBy, FinalizeLog, FinalizeResult } from './finalize.js'

// The fallback behind POST /api/voice-session-end. The client's call is only
// sent if the page is still there at hang-up: closing the tab ends the call
// at ElevenLabs and tells the server nothing (the same hole the deposits fire
// had on 2026-12-01). So every tick asks the database for Agents sessions
// that are still open and tries to end each one from ElevenLabs' record. A
// call that is still going on answers "not ready" and is left alone.
//
// It runs on every machine; ending a session is idempotent (finalize.ts). An
// in-process timer, as depositsSweep.ts: it only runs while a machine is up.

export const END_SWEEP_INTERVAL_MS = 2 * 60 * 1000
/** First tick shortly after boot, so a deploy in the middle of an end is picked up soon. */
export const END_SWEEP_FIRST_TICK_MS = 45 * 1000
/** A session younger than this is left to its client. */
export const END_SWEEP_MIN_AGE_MS = 2 * 60 * 1000
/** Sessions per tick: one ElevenLabs read each. */
export const END_SWEEP_BATCH = 10

export interface SessionEndSweepDeps {
  listOpenSessions: (startedBefore: string, limit: number) => Promise<string[]>
  finalize: (sessionId: string, endedBy: EndedBy) => Promise<FinalizeResult>
  log: FinalizeLog
  intervalMs?: number
  firstTickMs?: number
  minAgeMs?: number
  batchSize?: number
  /** Test seam; defaults to Date.now. */
  now?: () => number
}

export interface SessionEndSweep {
  /** Arm the timers. */
  start(): void
  /** One pass. Resolves when the pass is done; never rejects. */
  tick(): Promise<void>
  stop(): void
}

export function createSessionEndSweep(deps: SessionEndSweepDeps): SessionEndSweep {
  let running = false
  let timers: NodeJS.Timeout[] = []

  async function tick(): Promise<void> {
    if (running) return
    running = true
    try {
      const startedBefore = new Date((deps.now ?? Date.now)() - (deps.minAgeMs ?? END_SWEEP_MIN_AGE_MS)).toISOString()
      const sessionIds = await deps.listOpenSessions(startedBefore, deps.batchSize ?? END_SWEEP_BATCH)
      for (const sessionId of sessionIds) await deps.finalize(sessionId, 'sweep')
    } catch (err) {
      deps.log.error(
        { event: 'voice.agents.end_sweep_failed', error: err instanceof Error ? err.message : String(err) },
        'agents session end sweep failed',
      )
    } finally {
      running = false
    }
  }

  return {
    start() {
      const first = setTimeout(() => void tick(), deps.firstTickMs ?? END_SWEEP_FIRST_TICK_MS)
      const every = setInterval(() => void tick(), deps.intervalMs ?? END_SWEEP_INTERVAL_MS)
      // Never keep the process alive for the sweep alone.
      first.unref()
      every.unref()
      timers = [first, every]
    },
    tick,
    stop() {
      for (const t of timers) clearTimeout(t)
      timers = []
    },
  }
}
