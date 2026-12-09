// Keeps the path to Supabase warm while a voice call is live.
//
// A turn's first database call after a pause is slow: in the call of
// 2026-12-09, 519 to 1,250 ms after 53 s or more of silence, against 60 to
// 200 ms within a few seconds of another request. Turns are about a minute
// apart, so nearly every turn paid it. One small read every 20 s, for as long
// as this machine has served a call in the last two minutes, keeps the gap
// under the point where the penalty appears.

export const KEEP_WARM_INTERVAL_MS = 20_000
/** Longer than the gap between two turns: the longest reply so far ran 82 s. */
export const KEEP_WARM_LINGER_MS = 120_000

/** CUSTOM_LLM_KEEP_WARM_MS: unset is the default interval, 0 turns it off, anything unusable is the default. */
export function keepWarmIntervalMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return KEEP_WARM_INTERVAL_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : KEEP_WARM_INTERVAL_MS
}

/**
 * Returns `touch`: call it on each request of a call. From the first touch,
 * `ping` runs every `intervalMs` until `lingerMs` have passed without one,
 * then the timer stops until the next touch. A failed ping is ignored: it is
 * a warm-up, not a read anyone waits for. The timer never keeps the process
 * alive. An interval of 0 or less makes `touch` do nothing.
 */
export function createKeepWarm(
  ping: () => Promise<unknown>,
  intervalMs = KEEP_WARM_INTERVAL_MS,
  lingerMs = KEEP_WARM_LINGER_MS,
): () => void {
  let lastTouch = 0
  let timer: ReturnType<typeof setInterval> | null = null
  return () => {
    if (!(intervalMs > 0)) return
    lastTouch = Date.now()
    if (timer) return
    timer = setInterval(() => {
      if (Date.now() - lastTouch > lingerMs) {
        if (timer) clearInterval(timer)
        timer = null
        return
      }
      Promise.resolve()
        .then(ping)
        .catch(() => {})
    }, intervalMs)
    timer.unref?.()
  }
}
