/**
 * "Your turn" as a reminder on an Agents call.
 *
 * Only used when a delay before "Your turn" is set (agentsCall's
 * YOUR_TURN_DELAY_MS, or the browser's override); with no delay the card
 * reads "Your turn" as soon as Claude's reply is over and this is not created.
 *
 * With a delay, the card is off screen after Claude's reply and "Your turn"
 * is due once nobody has spoken for that long. The microphone has to be quiet
 * for that time too, so the reminder does not appear while the user is
 * mid-answer.
 *
 * Nothing says what the meter reads in a quiet room (noise suppression,
 * hardware), so speech is judged against the quietest level seen on the
 * call, sampled from the moment the call connects.
 */

/** How long Claude and the microphone must both be quiet before "Your turn" shows. */
export const TURN_NUDGE_MS = 4000
export const TURN_NUDGE_POLL_MS = 250
/** A microphone level this far above the call's quietest counts as the user speaking (the meter runs 0 to 1). */
export const MIC_SPEECH_MARGIN = 0.1

export interface TurnNudgeOptions {
  /** The microphone level now, 0 to 1. May throw; that reads as silence. */
  readMicLevel: () => number
  /** Called once per arm(), when the silence has lasted. */
  onDue: () => void
  nudgeMs?: number
  pollMs?: number
  speechMargin?: number
}

export interface TurnNudge {
  /** Claude's reply is over: start counting the silence. */
  arm(): void
  /** Somebody's turn began: stop counting. */
  disarm(): void
  /** The call is over. */
  stop(): void
}

export function createTurnNudge(opts: TurnNudgeOptions): TurnNudge {
  const nudgeMs = opts.nudgeMs ?? TURN_NUDGE_MS
  const pollMs = opts.pollMs ?? TURN_NUDGE_POLL_MS
  const speechMargin = opts.speechMargin ?? MIC_SPEECH_MARGIN

  let quietest = Infinity
  let armed = false
  let quietMs = 0

  function tick(): void {
    let level = 0
    try {
      level = opts.readMicLevel()
    } catch {
      // No meter: only Claude's silence counts.
    }
    if (!Number.isFinite(level)) level = 0
    quietest = Math.min(quietest, level)
    if (!armed) return

    quietMs = level - quietest > speechMargin ? 0 : quietMs + pollMs
    if (quietMs < nudgeMs) return
    armed = false
    opts.onDue()
  }

  let timer: ReturnType<typeof setInterval> | null = setInterval(tick, pollMs)

  return {
    arm() {
      armed = true
      quietMs = 0
    },
    disarm() {
      armed = false
    },
    stop() {
      armed = false
      if (timer !== null) clearInterval(timer)
      timer = null
    },
  }
}
