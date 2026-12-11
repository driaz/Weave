import { beforeEach, describe, expect, it } from 'vitest'
import { createVoiceSessionStore, type VoiceSessionState, type VoiceSessionStore } from '../voiceSessionStore'

function reachSpeaking(store: VoiceSessionStore): void {
  store.userClickedSpeak()
  store.initComplete()
}

const error = { kind: 'unknown', message: 'dropped', recoverable: true } as const

describe('voiceSessionStore: the held turn prompt', () => {
  let store: VoiceSessionStore
  beforeEach(() => {
    store = createVoiceSessionStore()
    reachSpeaking(store)
  })

  it('playbackEndedNaturally() without the option leaves no flag (the app pipeline)', () => {
    store.playbackEndedNaturally()
    expect(store.getState().status).toBe('listening')
    expect(store.getState().turnPromptHeld).toBeUndefined()
  })

  it('playbackEndedNaturally({ holdTurnPrompt: true }) reaches listening with the prompt held', () => {
    store.playbackEndedNaturally({ holdTurnPrompt: true })
    expect(store.getState()).toMatchObject({ status: 'listening', turnId: null, turnPromptHeld: true })
  })

  it('showTurnPrompt() releases it and tells listeners once', () => {
    store.playbackEndedNaturally({ holdTurnPrompt: true })
    const seen: VoiceSessionState[] = []
    store.subscribe((state) => seen.push(state))
    store.showTurnPrompt()
    store.showTurnPrompt()
    expect(seen).toHaveLength(1)
    expect(seen[0].status).toBe('listening')
    expect(seen[0].turnPromptHeld).toBeUndefined()
  })

  it('showTurnPrompt() in listening with nothing held changes nothing', () => {
    store.playbackEndedNaturally()
    let notified = 0
    store.subscribe(() => notified++)
    store.showTurnPrompt()
    expect(notified).toBe(0)
  })

  it('showTurnPrompt() throws outside listening', () => {
    expect(() => store.showTurnPrompt()).toThrow(/Invalid/)
    expect(() => createVoiceSessionStore().showTurnPrompt()).toThrow(/Invalid/)
  })

  it.each<[string, (s: VoiceSessionStore) => void]>([
    ['the user starts speaking', (s) => s.vadSpeechStarted()],
    ['the session is closed', (s) => s.userClickedClose()],
    ['the session fails', (s) => s.fatalError(error)],
  ])('the hold does not outlive listening: %s', (_name, leave) => {
    store.playbackEndedNaturally({ holdTurnPrompt: true })
    leave(store)
    expect(store.getState().turnPromptHeld).toBeUndefined()
  })

  it('a later listening without the option is not held', () => {
    store.playbackEndedNaturally({ holdTurnPrompt: true })
    store.vadSpeechStarted()
    store.vadSpeechEnded()
    store.firstAudioChunkArrived()
    store.playbackEndedNaturally()
    expect(store.getState().status).toBe('listening')
    expect(store.getState().turnPromptHeld).toBeUndefined()
  })
})
