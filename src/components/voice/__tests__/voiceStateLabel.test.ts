import { describe, expect, it } from 'vitest'
import type { VoiceSessionStatus } from '../../../services/voice/voiceSessionStore'
import { isVoiceCardVisible, voiceStateLabel } from '../voiceStateLabel'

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

  it('an error shows its message, or a fallback', () => {
    const error = { kind: 'unknown', message: 'The voice call dropped: ICE failed', recoverable: true } as const
    expect(voiceStateLabel({ status: 'error', error })).toBe('The voice call dropped: ICE failed')
    expect(voiceStateLabel({ status: 'error', error: null })).toBe('Voice session error')
  })
})

describe('isVoiceCardVisible', () => {
  it('no card when there is no session', () => {
    expect(isVoiceCardVisible({ status: 'idle' })).toBe(false)
  })

  it.each<VoiceSessionStatus>([
    'initializing',
    'listening',
    'user_speaking',
    'processing_user_turn',
    'assistant_speaking',
    'error',
  ])('the card is on screen in %s', (status) => {
    expect(isVoiceCardVisible({ status })).toBe(true)
  })

  it('no card while listening with the turn prompt held: the silence is the cue', () => {
    expect(isVoiceCardVisible({ status: 'listening', turnPromptHeld: true })).toBe(false)
  })

  it('the card is back once the prompt is released', () => {
    expect(isVoiceCardVisible({ status: 'listening', turnPromptHeld: undefined })).toBe(true)
  })

  it('the held flag hides nothing outside listening', () => {
    expect(isVoiceCardVisible({ status: 'assistant_speaking', turnPromptHeld: true })).toBe(true)
    expect(isVoiceCardVisible({ status: 'error', turnPromptHeld: true })).toBe(true)
  })
})
