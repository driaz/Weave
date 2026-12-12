import type { VoiceSessionState, VoiceSessionStatus } from '../../services/voice/voiceSessionStore'

const STATE_LABEL: Record<VoiceSessionStatus, string> = {
  idle: '',
  initializing: 'Setting up…',
  listening: 'Your turn',
  user_speaking: 'Listening…',
  processing_user_turn: 'Thinking…',
  assistant_speaking: 'Claude is speaking…',
  error: '',
}

/**
 * Whether the voice card is on screen. On an Agents call the silence after
 * Claude's reply is the cue to speak, so the card goes away until "Your turn"
 * is due as a reminder, or the turn moves on.
 */
export function isVoiceCardVisible(state: Pick<VoiceSessionState, 'status' | 'turnPromptHeld'>): boolean {
  if (state.status === 'idle') return false
  return !(state.status === 'listening' && state.turnPromptHeld)
}

/** The line of text under the mic on the voice card. */
export function voiceStateLabel(state: Pick<VoiceSessionState, 'status' | 'error'>): string {
  if (state.status === 'error') return state.error?.message ?? 'Voice session error'
  return STATE_LABEL[state.status]
}
