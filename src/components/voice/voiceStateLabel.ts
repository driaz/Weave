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

/** The line of text under the mic on the voice card. */
export function voiceStateLabel(state: Pick<VoiceSessionState, 'status' | 'error' | 'turnPromptHeld'>): string {
  if (state.status === 'error') return state.error?.message ?? 'Voice session error'
  // On an Agents call the silence is the cue; "Your turn" comes later, as a reminder.
  if (state.status === 'listening' && state.turnPromptHeld) return ''
  return STATE_LABEL[state.status]
}
