import { describe, expect, it, vi } from 'vitest'
import { createVoiceSessionController } from '../voiceSessionController'

/**
 * releaseSession: how the client lets go of a row the media server has
 * labelled as an ElevenLabs Agents session. The server ends that row itself,
 * so letting go must write nothing.
 */

const SNAPSHOT = { nodes: [], edges: [], captured_at: '2026-12-11T00:00:00.000Z' }

function makeController() {
  const createSession = vi
    .fn()
    .mockResolvedValueOnce({ id: 'session-1' })
    .mockResolvedValueOnce({ id: 'session-2' })
  const endSession = vi.fn(async () => ({}) as never)
  const writeUtterance = vi.fn(async () => ({ utteranceId: 'utt-1', stripped: false, event: undefined }))
  const updateUtteranceEmbedding = vi.fn(async () => undefined)
  const embedText = vi.fn(async () => [0.1])
  const requestDeposits = vi.fn()
  const controller = createVoiceSessionController({
    createSession: createSession as never,
    endSession,
    writeUtterance,
    updateUtteranceEmbedding,
    embedText,
    requestDeposits,
  })
  return { controller, createSession, endSession, writeUtterance, requestDeposits }
}

describe('VoiceSessionController.releaseSession', () => {
  it('lets go of the session without ending it, flushing its log or firing deposits', async () => {
    const { controller, endSession, requestDeposits } = makeController()
    await controller.startSession({ anchorEdgeId: null, boardSnapshot: SNAPSHOT })
    controller.logEvent({ phase: 'voice.test', outcome: 'success', ts: new Date().toISOString() })

    expect(controller.releaseSession()).toBe('session-1')
    expect(controller.isActive()).toBe(false)
    expect(controller.getSessionId()).toBeNull()
    expect(controller.getProcessingLog()).toEqual([])
    expect(endSession).not.toHaveBeenCalled()
    expect(requestDeposits).not.toHaveBeenCalled()
  })

  it('refuses utterances and endSession for a released session', async () => {
    const { controller, writeUtterance, endSession } = makeController()
    await controller.startSession({ anchorEdgeId: null, boardSnapshot: SNAPSHOT })
    controller.releaseSession()

    const now = new Date().toISOString()
    await expect(
      controller.recordUtterance({ speaker: 'user', text: 'hello', startedAt: now, endedAt: now }),
    ).rejects.toThrow(/no active session/)
    await expect(controller.endSession({ endReason: 'user_closed' })).rejects.toThrow(/no active session/)
    expect(writeUtterance).not.toHaveBeenCalled()
    expect(endSession).not.toHaveBeenCalled()
  })

  it('leaves the controller free for the next session, and is a no-op when idle', async () => {
    const { controller } = makeController()
    expect(controller.releaseSession()).toBeNull()
    await controller.startSession({ anchorEdgeId: null, boardSnapshot: SNAPSHOT })
    controller.releaseSession()
    await expect(controller.startSession({ anchorEdgeId: null, boardSnapshot: SNAPSHOT })).resolves.toBe('session-2')
  })
})
