import { describe, expect, it } from 'vitest'
import { mapPool } from '../pool'

describe('mapPool', () => {
  it('keeps input order and never runs more than the limit at once', async () => {
    let inFlight = 0
    let peak = 0
    const results = await mapPool([30, 5, 20, 1, 10], 2, async (ms, index) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, ms))
      inFlight--
      return `${index}:${ms}`
    })
    expect(results).toEqual(['0:30', '1:5', '2:20', '3:1', '4:10'])
    expect(peak).toBe(2)
  })

  it('handles an empty list', async () => {
    expect(await mapPool([], 4, async (x) => x)).toEqual([])
  })
})
