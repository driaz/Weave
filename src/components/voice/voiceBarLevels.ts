import type { VoiceSessionStatus } from '../../services/voice/voiceSessionStore'

/**
 * How tall each bar on the voice card is. Pure: the time and the frequency
 * data come in, levels from 0 to 1 come out. VoiceBars draws them.
 *
 * On an Agents call the bars follow the SDK's frequency data. The app's own
 * pipeline exposes none, so there the bars move calmly by state instead.
 */

export const BAR_COUNT = 28

export type BarPhase = 'listening' | 'user_speaking' | 'thinking' | 'speaking' | 'flat'

const PHASE: Record<VoiceSessionStatus, BarPhase> = {
  idle: 'flat',
  initializing: 'thinking',
  listening: 'listening',
  user_speaking: 'user_speaking',
  processing_user_turn: 'thinking',
  assistant_speaking: 'speaking',
  error: 'flat',
}

export function barPhase(status: VoiceSessionStatus): BarPhase {
  return PHASE[status]
}

/** Whose voice the bars follow in this phase, if anyone's. */
export function audioSideFor(phase: BarPhase): 'input' | 'output' | null {
  if (phase === 'speaking') return 'output'
  return phase === 'listening' || phase === 'user_speaking' ? 'input' : null
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

/** Tallest in the middle, falling off to the sides. */
const SHAPE = Array.from({ length: BAR_COUNT }, (_, i) => {
  const x = (i - (BAR_COUNT - 1) / 2) / (BAR_COUNT / 2)
  return Math.exp(-x * x * 1.8) * 0.85 + 0.15
})

/** The part of the SDK's 100 Hz to 8 kHz range the bars cover: most of a voice is below about 4 kHz. */
const USED_RANGE = 0.5

/** Bar i's place counting outward from the middle, alternating sides: 0 is the lowest band. */
function bandOf(i: number): number {
  const right = BAR_COUNT / 2
  return i >= right ? (i - right) * 2 : (right - 1 - i) * 2 + 1
}

/** One 0 to 1 level per bar from the SDK's byte frequency data, low frequencies in the middle. */
export function frequencyLevels(data: Uint8Array): number[] {
  return Array.from({ length: BAR_COUNT }, (_, i) => {
    const band = bandOf(i)
    // Squared, so the low bands, where a voice has its detail, are narrower.
    const start = Math.floor((band / BAR_COUNT) ** 2 * USED_RANGE * data.length)
    const end = Math.max(start + 1, Math.floor(((band + 1) / BAR_COUNT) ** 2 * USED_RANGE * data.length))
    let sum = 0
    for (let bin = start; bin < end; bin++) sum += data[bin] ?? 0
    return sum / (end - start) / 255
  })
}

/** How fast the noise floor may climb, per second. It drops at once. */
const FLOOR_RISE_PER_S = 0.02
/** The longest step it climbs for: readings stop while Claude speaks, and that gap is not a louder room. */
const MAX_STEP_S = 0.1
/** Sound this little above the floor still counts as quiet. */
const FLOOR_MARGIN = 0.08

/**
 * Takes the room out of the microphone's levels, so the bars lie flat while
 * the user is quiet. The meter's reading in a quiet room depends on the
 * hardware, so the floor is each bar's own recent quietest level.
 */
export function createNoiseGate(): (levels: number[], seconds: number) => number[] {
  let floors: number[] | null = null
  let last = 0
  return (levels, seconds) => {
    const rise = Math.min(MAX_STEP_S, Math.max(0, seconds - last)) * FLOOR_RISE_PER_S
    last = seconds
    const previous = floors ?? levels
    floors = levels.map((level, i) => Math.min(level, previous[i] + rise))
    return levels.map((level, i) => {
      const cut = floors![i] + FLOOR_MARGIN
      return cut >= 1 ? 0 : clamp01((level - cut) / (1 - cut))
    })
  }
}

/** Speech reads well below full scale on the meter: this lets a normal voice use most of the height. */
const AUDIO_GAIN = 1.4

/** The bars for one frame. `audio` is null when there are no levels to follow. */
export function barLevels(phase: BarPhase, seconds: number, audio: number[] | null): number[] {
  return SHAPE.map((shape, i) => {
    const voice = clamp01((audio?.[i] ?? 0) * AUDIO_GAIN) * shape
    const breath = 0.05 * (1 + Math.sin(seconds * 2.2 + i * 0.45))
    const swell = (0.3 + 0.18 * Math.sin(seconds * 3 - i * 0.5)) * shape
    switch (phase) {
      case 'listening':
        return Math.max(breath, voice)
      case 'user_speaking':
        return audio ? Math.max(breath, voice) : swell
      case 'speaking':
        return audio ? voice : swell
      case 'thinking': {
        const wave = Math.sin(2 * Math.PI * (seconds * 1.1 - i / BAR_COUNT))
        return 0.08 + 0.3 * Math.max(0, wave) ** 4
      }
      case 'flat':
        return 0
    }
  })
}

/** Reduced motion: one still picture per phase, so a voice speaking still looks different from silence. */
export function stillLevels(phase: BarPhase): number[] {
  const height = phase === 'speaking' || phase === 'user_speaking' ? 0.45 : 0
  return SHAPE.map((shape) => height * shape)
}
