import { describe, expect, it } from 'vitest'
import type { VoiceSessionStatus } from '../../../services/voice/voiceSessionStore'
import { voiceStateLabel } from '../voiceStateLabel'

describe('voiceStateLabel', () => {
  it.each<[VoiceSessionStatus, string]>([
    ['idle', ''],
    ['initializing', 'Setting up…'],
    ['listening', 'Your turn'],
    ['user_speaking', 'Listening…'],
    ['processing_user_turn', 'Thinking…'],
    ['assistant_speaking', 'Claude is speaking…'],
  ])('%s reads "%s"', (status, label) => {
    expect(voiceStateLabel({ status, error: null })).toBe(label)
  })

  it('listening with the turn prompt held shows nothing', () => {
    expect(voiceStateLabel({ status: 'listening', error: null, turnPromptHeld: true })).toBe('')
  })

  it('the held flag means nothing outside listening', () => {
    expect(voiceStateLabel({ status: 'assistant_speaking', error: null, turnPromptHeld: true })).toBe(
      'Claude is speaking…',
    )
  })

  it('an error shows its message, or a fallback', () => {
    const error = { kind: 'unknown', message: 'The voice call dropped: ICE failed', recoverable: true } as const
    expect(voiceStateLabel({ status: 'error', error })).toBe('The voice call dropped: ICE failed')
    expect(voiceStateLabel({ status: 'error', error: null })).toBe('Voice session error')
  })
})
