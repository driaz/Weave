import { useEffect, useRef, useState } from 'react'
import type { VoiceSessionState } from '../../services/voice/voiceSessionStore'

/** Seconds as m:ss. */
export function formatCallTime(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * How long the call has been live, as m:ss, or null before it first connects.
 * Stops on an error. A Retry that keeps the session keeps its clock.
 */
export function useCallTimer({ status, sessionId }: Pick<VoiceSessionState, 'status' | 'sessionId'>): string | null {
  const startRef = useRef<{ sessionId: string; at: number } | null>(null)
  const [elapsed, setElapsed] = useState<{ sessionId: string; seconds: number } | null>(null)
  const running = status !== 'idle' && status !== 'initializing' && status !== 'error'

  useEffect(() => {
    if (!running || !sessionId) return
    if (startRef.current?.sessionId !== sessionId) startRef.current = { sessionId, at: Date.now() }
    const { at } = startRef.current
    const tick = () => {
      const seconds = Math.floor((Date.now() - at) / 1000)
      setElapsed((prev) =>
        prev?.sessionId === sessionId && prev.seconds === seconds ? prev : { sessionId, seconds },
      )
    }
    // Several looks a second, so the display does not skip one.
    const interval = setInterval(tick, 250)
    return () => clearInterval(interval)
  }, [running, sessionId])

  if (elapsed && elapsed.sessionId === sessionId) return formatCallTime(elapsed.seconds)
  return running ? formatCallTime(0) : null
}
