import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MIC_SPEECH_MARGIN, TURN_NUDGE_MS, TURN_NUDGE_POLL_MS, createTurnNudge } from '../turnNudge'

function setup(level = 0) {
  const mic = { level }
  const onDue = vi.fn()
  const nudge = createTurnNudge({ readMicLevel: () => mic.level, onDue })
  return { mic, onDue, nudge }
}

describe('turnNudge', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is due once, after 4 s of silence from arm()', () => {
    const { nudge, onDue } = setup()
    nudge.arm()
    vi.advanceTimersByTime(TURN_NUDGE_MS - TURN_NUDGE_POLL_MS)
    expect(onDue).not.toHaveBeenCalled()
    vi.advanceTimersByTime(TURN_NUDGE_POLL_MS)
    expect(onDue).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(60_000)
    expect(onDue).toHaveBeenCalledOnce()
    nudge.stop()
  })

  it('is never due unless armed', () => {
    const { nudge, onDue } = setup()
    vi.advanceTimersByTime(60_000)
    expect(onDue).not.toHaveBeenCalled()
    nudge.stop()
  })

  it('is due again after a second arm()', () => {
    const { nudge, onDue } = setup()
    nudge.arm()
    vi.advanceTimersByTime(TURN_NUDGE_MS)
    nudge.arm()
    vi.advanceTimersByTime(TURN_NUDGE_MS)
    expect(onDue).toHaveBeenCalledTimes(2)
    nudge.stop()
  })

  it('arm() starts the count again', () => {
    const { nudge, onDue } = setup()
    nudge.arm()
    vi.advanceTimersByTime(3000)
    nudge.arm()
    vi.advanceTimersByTime(3000)
    expect(onDue).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(onDue).toHaveBeenCalledOnce()
    nudge.stop()
  })

  it('disarm() cancels it', () => {
    const { nudge, onDue } = setup()
    nudge.arm()
    vi.advanceTimersByTime(3000)
    nudge.disarm()
    vi.advanceTimersByTime(60_000)
    expect(onDue).not.toHaveBeenCalled()
    nudge.stop()
  })

  it('stop() cancels it and clears its timer', () => {
    const { nudge, onDue } = setup()
    nudge.arm()
    nudge.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(60_000)
    expect(onDue).not.toHaveBeenCalled()
    nudge.stop() // twice is fine
  })

  it('speech keeps it from coming due, and the count starts over when the speech stops', () => {
    const { nudge, onDue, mic } = setup(0.05)
    vi.advanceTimersByTime(1000) // the room, before anyone speaks
    nudge.arm()
    mic.level = 0.05 + MIC_SPEECH_MARGIN + 0.01
    vi.advanceTimersByTime(30_000)
    expect(onDue).not.toHaveBeenCalled()
    mic.level = 0.05
    vi.advanceTimersByTime(TURN_NUDGE_MS - TURN_NUDGE_POLL_MS)
    expect(onDue).not.toHaveBeenCalled()
    vi.advanceTimersByTime(TURN_NUDGE_POLL_MS)
    expect(onDue).toHaveBeenCalledOnce()
    nudge.stop()
  })

  it('a level within the margin of the quietest is silence', () => {
    const { nudge, onDue, mic } = setup(0.05)
    vi.advanceTimersByTime(1000)
    nudge.arm()
    mic.level = 0.05 + MIC_SPEECH_MARGIN - 0.01
    vi.advanceTimersByTime(TURN_NUDGE_MS)
    expect(onDue).toHaveBeenCalledOnce()
    nudge.stop()
  })

  it('judges speech against the quietest level heard, so a noisy room still gets the reminder', () => {
    const { nudge, onDue } = setup(0.45)
    nudge.arm()
    vi.advanceTimersByTime(TURN_NUDGE_MS)
    expect(onDue).toHaveBeenCalledOnce()
    nudge.stop()
  })

  it('learns the quietest level before it is armed', () => {
    const { nudge, onDue, mic } = setup(0.02)
    vi.advanceTimersByTime(1000)
    mic.level = 0.5 // the user is already speaking when Claude's reply ends
    nudge.arm()
    vi.advanceTimersByTime(30_000)
    expect(onDue).not.toHaveBeenCalled()
    nudge.stop()
  })

  it.each<[string, () => number]>([
    [
      'throws',
      () => {
        throw new Error('no analyser')
      },
    ],
    ['returns NaN', () => Number.NaN],
  ])('a meter that %s reads as silence', (_name, readMicLevel) => {
    const onDue = vi.fn()
    const nudge = createTurnNudge({ readMicLevel, onDue })
    nudge.arm()
    vi.advanceTimersByTime(TURN_NUDGE_MS)
    expect(onDue).toHaveBeenCalledOnce()
    nudge.stop()
  })
})
