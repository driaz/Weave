import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_HOLD_OVERRIDE_MS,
  MAX_YOUR_TURN_OVERRIDE_MS,
  VOICE_CARD_HOLD_KEY,
  VOICE_CARD_YOUR_TURN_KEY,
  parseTimingOverride,
  readVoiceCardTiming,
} from '../voiceCardTiming'

describe('parseTimingOverride', () => {
  it.each<[string, number]>([
    ['0', 0],
    ['1', 1],
    ['1200', 1200],
    [' 1500 ', 1500],
    ['5000', 5000],
  ])('reads %j as %d ms', (raw, ms) => {
    expect(parseTimingOverride(raw, 5000)).toBe(ms)
  })

  it.each<[string | null | undefined]>([
    [null],
    [undefined],
    [''],
    ['  '],
    ['fast'],
    ['-5'],
    ['1.5'],
    ['1e3'],
    ['1200ms'],
    ['0x10'],
    ['5001'],
    ['9999999'],
  ])('ignores %j', (raw) => {
    expect(parseTimingOverride(raw, 5000)).toBeUndefined()
  })
})

describe('readVoiceCardTiming', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  const stub = (values: Record<string, string>) =>
    vi.stubGlobal('localStorage', { getItem: (key: string) => values[key] ?? null })

  it('uses these two keys', () => {
    expect(VOICE_CARD_HOLD_KEY).toBe('weave.voiceCard.holdMs')
    expect(VOICE_CARD_YOUR_TURN_KEY).toBe('weave.voiceCard.yourTurnMs')
  })

  it('is empty when neither key is set', () => {
    stub({})
    expect(readVoiceCardTiming()).toEqual({})
  })

  it('reads each key by itself', () => {
    stub({ [VOICE_CARD_HOLD_KEY]: '1500' })
    expect(readVoiceCardTiming()).toEqual({ speechPauseHoldMs: 1500 })
    stub({ [VOICE_CARD_YOUR_TURN_KEY]: '1000' })
    expect(readVoiceCardTiming()).toEqual({ yourTurnDelayMs: 1000 })
  })

  it('reads both, including 0', () => {
    stub({ [VOICE_CARD_HOLD_KEY]: '0', [VOICE_CARD_YOUR_TURN_KEY]: '0' })
    expect(readVoiceCardTiming()).toEqual({ speechPauseHoldMs: 0, yourTurnDelayMs: 0 })
  })

  it('caps the hold at 5 s and the delay at 30 s', () => {
    expect(MAX_HOLD_OVERRIDE_MS).toBe(5000)
    expect(MAX_YOUR_TURN_OVERRIDE_MS).toBe(30_000)
    stub({ [VOICE_CARD_HOLD_KEY]: '5001', [VOICE_CARD_YOUR_TURN_KEY]: '30001' })
    expect(readVoiceCardTiming()).toEqual({})
    stub({ [VOICE_CARD_HOLD_KEY]: '5000', [VOICE_CARD_YOUR_TURN_KEY]: '30000' })
    expect(readVoiceCardTiming()).toEqual({ speechPauseHoldMs: 5000, yourTurnDelayMs: 30_000 })
  })

  it('is empty when there is no localStorage, or it throws', () => {
    expect(readVoiceCardTiming()).toEqual({})
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError')
      },
    })
    expect(readVoiceCardTiming()).toEqual({})
  })
})
