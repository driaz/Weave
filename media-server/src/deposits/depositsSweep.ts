import type { DepositLog, DepositTrigger } from './generateDeposits.js'

// The backstop for the session-end fire. A fire can be lost — the tab closed
// during teardown, the machine restarted mid-job, the model call or the
// parser failed — and a session can end without ever calling endSession().
// Every tick asks the database which real sessions still have no active
// generation and attempts them, oldest first, one at a time.
//
// It is an in-process timer, so it only runs while a machine is up:
// fly.toml keeps one running (min_machines_running = 1).

export const SWEEP_INTERVAL_MS = 10 * 60 * 1000
/** First tick shortly after boot, so a job killed by a deploy is retried soon. */
export const SWEEP_FIRST_TICK_MS = 60 * 1000
/** Sessions per tick. Bounds model spend if something goes wrong. */
export const SWEEP_BATCH = 5

export interface DepositSweepDeps {
  isEnabled: () => boolean
  promptVersion: string
  isPromptRegistered: (version: string) => Promise<boolean>
  listCandidates: (limit: number) => Promise<string[]>
  generate: (sessionId: string, firedBy: DepositTrigger) => Promise<unknown>
  log: DepositLog
  intervalMs?: number
  firstTickMs?: number
  batchSize?: number
}

export interface DepositSweep {
  /** Arm the timers. */
  start(): void
  /** One sweep pass. Resolves when the pass is done; never rejects. */
  tick(): Promise<void>
  stop(): void
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createDepositSweep(deps: DepositSweepDeps): DepositSweep {
  const batchSize = deps.batchSize ?? SWEEP_BATCH
  let running = false
  let timers: NodeJS.Timeout[] = []

  async function tick(): Promise<void> {
    // A pass can outlast the interval (five model calls); never overlap.
    if (running || !deps.isEnabled()) return
    running = true
    try {
      const sessionIds = await deps.listCandidates(batchSize)
      if (sessionIds.length === 0) return

      // An unregistered prompt blocks every session the same way. Say so
      // once per pass and attempt nothing, rather than one blocked run row
      // per session per tick.
      if (!(await deps.isPromptRegistered(deps.promptVersion))) {
        deps.log.error(
          { event: 'deposits.sweep_blocked', promptVersion: deps.promptVersion, candidates: sessionIds.length },
          'deposits sweep blocked: prompt version is not registered in summarization_prompts',
        )
        return
      }

      deps.log.info({ event: 'deposits.sweep', candidates: sessionIds.length }, 'deposits sweep')
      for (const sessionId of sessionIds) {
        await deps.generate(sessionId, 'sweep')
      }
    } catch (err) {
      deps.log.error({ event: 'deposits.sweep_failed', error: errorMessage(err) }, 'deposits sweep failed')
    } finally {
      running = false
    }
  }

  return {
    start() {
      const first = setTimeout(() => void tick(), deps.firstTickMs ?? SWEEP_FIRST_TICK_MS)
      const every = setInterval(() => void tick(), deps.intervalMs ?? SWEEP_INTERVAL_MS)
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
