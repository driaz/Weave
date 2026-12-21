import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceSessionState } from '../../../services/voice/voiceSessionStore'

const mocks = vi.hoisted(() => ({ state: {} as VoiceSessionState }))
vi.mock('../../../hooks/useVoiceSession', () => ({ useVoiceSession: () => mocks.state }))
vi.mock('../../../services/voice/voiceSessionManager', () => ({
  voiceUserClickedClose: vi.fn(),
  voiceUserClickedRetry: vi.fn(),
  voiceUserClickedStop: vi.fn(),
  voiceReadFrequencyData: vi.fn(() => null),
}))

import { VoiceSessionCard } from '../VoiceSessionCard'
import { formatCallTime } from '../useCallTimer'

const render = (patch: Partial<VoiceSessionState>) => {
  Object.assign(mocks.state, patch)
  return renderToStaticMarkup(createElement(VoiceSessionCard))
}

beforeEach(() => {
  mocks.state = { status: 'idle', error: null, substep: null, sessionId: 's', turnId: null }
})

describe('VoiceSessionCard', () => {
  it('says the state in a status region and hides the bars from screen readers', () => {
    const html = render({ status: 'listening' })
    expect(html).toMatch(/role="status"[^>]*>Listening</)
    expect(html).toContain('aria-hidden="true" class="flex h-12')
  })

  it('offers Stop while Claude speaks, and while the user does on the app pipeline', () => {
    expect(render({ status: 'assistant_speaking' })).toContain('Stop')
    expect(render({ status: 'user_speaking' })).toContain('Stop')
    expect(render({ status: 'listening' })).not.toContain('Stop')
    expect(render({ status: 'processing_user_turn' })).not.toContain('Stop')
  })

  it('shows an error with Retry only when it can be retried', () => {
    const error = { kind: 'unknown', message: 'The voice call dropped', recoverable: true } as const
    expect(render({ status: 'error', error })).toMatch(/The voice call dropped.*Retry/)
    expect(render({ status: 'error', error: { ...error, recoverable: false } })).not.toContain('Retry')
  })

  it('is off screen when idle or held', () => {
    expect(render({ status: 'idle' })).toBe('')
    expect(render({ status: 'listening', turnPromptHeld: true })).toBe('')
  })

  it('shows the call time from the moment the call is live', () => {
    expect(render({ status: 'initializing' })).not.toContain('role="timer"')
    expect(render({ status: 'listening' })).toContain('0:00')
    expect(formatCallTime(72)).toBe('1:12')
    expect(formatCallTime(605)).toBe('10:05')
  })
})
