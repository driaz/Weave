/**
 * Per-browser overrides for the voice card's timing on an Agents call, so a
 * value can be tried on a call without a deploy. Set in the browser console,
 * read at each Speak:
 *
 *   localStorage.setItem('weave.voiceCard.holdMs', '1500')
 *   localStorage.setItem('weave.voiceCard.yourTurnMs', '1000')
 *
 * Whole milliseconds only. Anything else, or a missing key, means the default.
 */

/** How long "Claude is speaking" holds through a pause in his speech. */
export const VOICE_CARD_HOLD_KEY = 'weave.voiceCard.holdMs'
/** How long after Claude's reply the card stays off screen before "Your turn". 0: no gap. */
export const VOICE_CARD_YOUR_TURN_KEY = 'weave.voiceCard.yourTurnMs'

export const MAX_HOLD_OVERRIDE_MS = 5000
export const MAX_YOUR_TURN_OVERRIDE_MS = 30_000

export interface VoiceCardTimingOverrides {
  speechPauseHoldMs?: number
  yourTurnDelayMs?: number
}

/** A whole number of milliseconds from 0 to `maxMs`, or undefined. */
export function parseTimingOverride(raw: string | null | undefined, maxMs: number): number | undefined {
  const text = raw?.trim() ?? ''
  if (!/^\d{1,6}$/.test(text)) return undefined
  const ms = Number(text)
  return ms <= maxMs ? ms : undefined
}

export function readVoiceCardTiming(): VoiceCardTimingOverrides {
  try {
    return {
      speechPauseHoldMs: parseTimingOverride(localStorage.getItem(VOICE_CARD_HOLD_KEY), MAX_HOLD_OVERRIDE_MS),
      yourTurnDelayMs: parseTimingOverride(localStorage.getItem(VOICE_CARD_YOUR_TURN_KEY), MAX_YOUR_TURN_OVERRIDE_MS),
    }
  } catch {
    return {}
  }
}
