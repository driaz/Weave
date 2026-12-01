import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestVoiceDeposits } from '../depositsTrigger'

const SESSION = '11111111-2222-4333-8444-555555555555'

function okFetch(status = 202) {
  return vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status })) as unknown as typeof fetch
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('requestVoiceDeposits', () => {
  it('POSTs the session id with the user token and keepalive', async () => {
    const fetchImpl = okFetch()
    await requestVoiceDeposits(SESSION, {
      mediaUrl: 'https://media.example/',
      getAccessToken: async () => 'jwt-abc',
      fetchImpl,
    })

    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!
    expect(url).toBe('https://media.example/api/voice-deposits')
    expect(init).toMatchObject({
      method: 'POST',
      keepalive: true,
      headers: { Authorization: 'Bearer jwt-abc', 'Content-Type': 'application/json' },
    })
    // The session id and nothing else: no transcript, no credential beyond the JWT.
    expect(JSON.parse(init!.body as string)).toEqual({ session_id: SESSION })
  })

  it('does not call the server without a media URL or without a session token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = okFetch()
    await requestVoiceDeposits(SESSION, { mediaUrl: undefined, getAccessToken: async () => 'jwt', fetchImpl })
    await requestVoiceDeposits(SESSION, { mediaUrl: 'https://media.example', getAccessToken: async () => null, fetchImpl })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('never throws: a network error and a refusal are warnings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failing = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    await expect(
      requestVoiceDeposits(SESSION, { mediaUrl: 'https://media.example', getAccessToken: async () => 'jwt', fetchImpl: failing }),
    ).resolves.toBeUndefined()
    await expect(
      requestVoiceDeposits(SESSION, { mediaUrl: 'https://media.example', getAccessToken: async () => 'jwt', fetchImpl: okFetch(401) }),
    ).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(2)
  })
})
