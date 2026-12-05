import { describe, expect, it } from 'vitest'
import { STAGE2_MODEL, STAGE2_MODELS, TITLE_MODEL } from '../models.mjs'

describe('stage-2 models', () => {
  it('runs themes and narrative on Fable 5.2, with Opus 4.7 one line away', () => {
    expect(STAGE2_MODEL).toBe('claude-fable-5-2')
    expect(STAGE2_MODELS.opus).toBe('claude-opus-4-7')
  })

  it('leaves the title model alone', () => {
    expect(TITLE_MODEL).toBe('claude-sonnet-4-6')
  })
})
