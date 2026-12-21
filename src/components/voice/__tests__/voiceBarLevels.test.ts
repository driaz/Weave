import { describe, expect, it } from 'vitest'
import {
  BAR_COUNT,
  audioSideFor,
  barLevels,
  barPhase,
  createNoiseGate,
  frequencyLevels,
  stillLevels,
  type BarPhase,
} from '../voiceBarLevels'

const PHASES: BarPhase[] = ['listening', 'user_speaking', 'thinking', 'speaking', 'flat']
const all = (value: number) => Array.from({ length: BAR_COUNT }, () => value)
const MID = BAR_COUNT / 2

describe('which side the bars follow', () => {
  it('the microphone while listening, Claude while speaking, nobody otherwise', () => {
    expect(audioSideFor(barPhase('listening'))).toBe('input')
    expect(audioSideFor(barPhase('user_speaking'))).toBe('input')
    expect(audioSideFor(barPhase('assistant_speaking'))).toBe('output')
    expect(audioSideFor(barPhase('processing_user_turn'))).toBeNull()
    expect(audioSideFor(barPhase('initializing'))).toBeNull()
    expect(audioSideFor(barPhase('error'))).toBeNull()
  })
})

describe('frequencyLevels', () => {
  it('silence is 0 and full scale is 1 on every bar', () => {
    expect(frequencyLevels(new Uint8Array(1024))).toEqual(all(0))
    expect(frequencyLevels(new Uint8Array(1024).fill(255))).toEqual(all(1))
  })

  it('puts low frequencies in the middle and high ones at the edges', () => {
    const low = frequencyLevels(new Uint8Array(1024).fill(255, 0, 20))
    expect(low[MID]).toBe(1)
    expect(low[0]).toBe(0)
    const high = frequencyLevels(new Uint8Array(1024).fill(255, 480, 512))
    expect(high[MID]).toBe(0)
    expect(high[0]).toBeGreaterThan(0)
  })

  it('survives a short or empty buffer', () => {
    expect(frequencyLevels(new Uint8Array(0))).toEqual(all(0))
  })
})

describe('createNoiseGate', () => {
  it('a steady room reads as silence', () => {
    const gate = createNoiseGate()
    for (let t = 0; t < 5; t += 0.1) expect(gate(all(0.35), t)).toEqual(all(0))
  })

  it('a voice above the room gets through', () => {
    const gate = createNoiseGate()
    gate(all(0.3), 0)
    expect(gate(all(0.7), 0.1)[MID]).toBeGreaterThan(0.4)
  })

  it('recovers when the first reading came before the meter was live', () => {
    const gate = createNoiseGate()
    gate(all(0), 0)
    expect(gate(all(0.3), 0.1)[MID]).toBeGreaterThan(0)
    let levels: number[] = []
    for (let t = 0.2; t < 20; t += 0.1) levels = gate(all(0.3), t)
    expect(levels[MID]).toBe(0)
  })

  it('does not go deaf over the time Claude was speaking', () => {
    const gate = createNoiseGate()
    gate(all(0.3), 0)
    expect(gate(all(0.7), 30)[MID]).toBeGreaterThan(0.4)
  })
})

describe('barLevels', () => {
  it.each(PHASES)('%s stays within 0 to 1, with and without audio', (phase) => {
    for (let t = 0; t < 10; t += 0.13) {
      for (const audio of [null, all(0), all(1)]) {
        const levels = barLevels(phase, t, audio)
        expect(levels).toHaveLength(BAR_COUNT)
        for (const level of levels) {
          expect(level).toBeGreaterThanOrEqual(0)
          expect(level).toBeLessThanOrEqual(1)
        }
      }
    }
  })

  it('while listening, silence is a low breath and a voice rises above it', () => {
    expect(Math.max(...barLevels('listening', 1, all(0)))).toBeLessThanOrEqual(0.1)
    expect(barLevels('listening', 1, all(0.8))[MID]).toBeGreaterThan(0.7)
  })

  it("Claude's bars are flat through a pause in his audio", () => {
    expect(barLevels('speaking', 1, all(0))).toEqual(all(0))
  })

  it("moves without audio data, as on the app's pipeline", () => {
    for (const phase of ['speaking', 'user_speaking'] as const) {
      expect(barLevels(phase, 1, null)).not.toEqual(barLevels(phase, 1.5, null))
      expect(barLevels(phase, 1, null)[MID]).toBeGreaterThan(0.1)
    }
  })
})

describe('stillLevels', () => {
  it('raises the bars only while somebody is speaking', () => {
    expect(stillLevels('speaking')[MID]).toBeGreaterThan(0.3)
    expect(stillLevels('listening')).toEqual(all(0))
    expect(stillLevels('thinking')).toEqual(all(0))
  })
})
