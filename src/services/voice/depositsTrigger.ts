import { supabase } from '../supabaseClient'

/**
 * Session-end fire for voice-session deposits.
 *
 * After a voice session's ended_at is persisted, the client tells the media
 * server which session ended. The server summarizes, embeds and inserts the
 * deposits itself — the client holds no write credential for them and sends
 * only the session id and the user's own access token.
 *
 * Best-effort by design: this never throws and nothing waits on it. A lost
 * fire (tab closed, server restarting) is picked up by the server's sweep.
 * `keepalive` lets the request outlive the page.
 */

export interface RequestVoiceDepositsDeps {
  mediaUrl?: string | undefined
  getAccessToken?: () => Promise<string | null>
  fetchImpl?: typeof fetch
}

async function sessionAccessToken(): Promise<string | null> {
  if (!supabase) return null
  const { data } = await supabase.auth.getSession()
  return data.session?.access_token ?? null
}

export async function requestVoiceDeposits(
  sessionId: string,
  deps: RequestVoiceDepositsDeps = {},
): Promise<void> {
  try {
    const mediaUrl =
      'mediaUrl' in deps
        ? deps.mediaUrl
        : (import.meta.env.VITE_WEAVE_MEDIA_URL as string | undefined)
    if (!mediaUrl) {
      console.warn('[voiceDeposits] skipped: VITE_WEAVE_MEDIA_URL is not set')
      return
    }
    const token = await (deps.getAccessToken ?? sessionAccessToken)()
    if (!token) {
      console.warn('[voiceDeposits] skipped: no Supabase session')
      return
    }

    const response = await (deps.fetchImpl ?? fetch)(
      `${mediaUrl.replace(/\/$/, '')}/api/voice-deposits`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ session_id: sessionId }),
        keepalive: true,
      },
    )
    if (!response.ok) {
      console.warn(`[voiceDeposits] fire for ${sessionId} was not accepted (${response.status})`)
    }
  } catch (err) {
    console.warn(`[voiceDeposits] fire for ${sessionId} failed:`, err)
  }
}
