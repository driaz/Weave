// The one switch for voice on ElevenLabs Agents: the Fly secret
// VOICE_PIPELINE, read on every request, so it flips with `fly secrets set`
// and no build.
//
//   VOICE_PIPELINE=agents   Speak runs on Agents: /api/voice-agent-token
//                           hands out credentials and /v1/chat/completions
//                           (the agent's custom LLM) answers.
//   anything else, or unset The app's own pipeline: the token route answers
//                           "app" and /v1/chat/completions answers 404.
//
// Ending a call is not behind it (/api/voice-session-end and the sweep): a
// call that started is closed even if the switch has been turned off since.

/** Only exactly 'agents' is on: unset or a mistyped value is the app's pipeline. */
export function pipelineIsAgents(flag: string | undefined): boolean {
  return flag === 'agents'
}
