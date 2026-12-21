import { useVoiceSession } from '../../hooks/useVoiceSession'
import {
  voiceUserClickedClose,
  voiceUserClickedRetry,
  voiceUserClickedStop,
} from '../../services/voice/voiceSessionManager'
import type { VoiceSessionStatus } from '../../services/voice/voiceSessionStore'
import { VoiceBars } from './VoiceBars'
import { useCallTimer } from './useCallTimer'
import { barPhase } from './voiceBarLevels'
import { isVoiceCardVisible, voiceStateLabel } from './voiceStateLabel'

function StopIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
    >
      <rect x="4" y="4" width="12" height="12" rx="2" fill="currentColor" />
    </svg>
  )
}

function CloseIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M 5 5 L 15 15 M 15 5 L 5 15"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  )
}

function RetryIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M 4 10 A 6 6 0 1 1 6 14.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        fill="none"
      />
      <path
        d="M 3 11 L 6 14.5 L 9 11"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  )
}

type HybridAction =
  | { kind: 'none' }
  | { kind: 'stop' }
  | { kind: 'retry' }

function resolveHybridAction(
  status: VoiceSessionStatus,
  recoverable: boolean,
): HybridAction {
  if (status === 'user_speaking' || status === 'assistant_speaking') {
    return { kind: 'stop' }
  }
  if (status === 'error' && recoverable) return { kind: 'retry' }
  return { kind: 'none' }
}

export function VoiceSessionCard() {
  const state = useVoiceSession()
  // Above the early return: the clock keeps running while the card is held off screen.
  const callTime = useCallTimer(state)
  if (!isVoiceCardVisible(state)) return null

  const isError = state.status === 'error'
  const hybrid = resolveHybridAction(state.status, state.error?.recoverable ?? false)

  const onHybridClick = () => {
    if (hybrid.kind === 'stop') voiceUserClickedStop()
    else if (hybrid.kind === 'retry') void voiceUserClickedRetry()
  }

  return (
    <div
      role="dialog"
      aria-label="Voice session"
      className="fixed right-5 bottom-20 z-[60] flex min-h-[172px] w-80 flex-col justify-between rounded-[var(--w-radius-lg)] border border-[var(--w-line)] bg-[#fffdf6] p-4 font-[family-name:var(--w-font-sans)] shadow-[var(--w-shadow-float)]"
    >
      <div className="flex items-center gap-2 font-[family-name:var(--w-font-mono)] text-[10px] text-[var(--w-ink-soft)]">
        <span className="tracking-[1px] uppercase">Voice</span>
        {callTime && (
          <span role="timer" aria-label="Call time">
            {callTime}
          </span>
        )}
        <button
          type="button"
          onClick={voiceUserClickedClose}
          aria-label="End voice session"
          className="ml-auto flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--w-radius-sm)] transition-colors duration-150 hover:bg-[var(--w-paper-dim)] hover:text-[var(--w-ink)]"
        >
          <CloseIcon size={12} />
        </button>
      </div>

      <VoiceBars phase={barPhase(state.status)} />

      <div className={`flex min-h-[30px] items-center justify-center gap-2.5 ${isError ? 'flex-col' : ''}`}>
        <span
          role="status"
          className={
            isError
              ? 'text-center text-xs text-pretty break-words text-[var(--w-tensions-ink)]'
              : 'font-[family-name:var(--w-font-display)] text-[15px] text-[var(--w-ink-soft)]'
          }
        >
          {voiceStateLabel(state)}
        </span>
        {hybrid.kind !== 'none' && (
          <button
            type="button"
            onClick={onHybridClick}
            className="flex h-7 flex-none cursor-pointer items-center gap-1.5 rounded-full border border-[var(--w-standard-accent)]/45 bg-[var(--w-standard-bg-soft)] px-3 text-xs font-semibold text-[var(--w-standard-ink)] transition-colors duration-150 hover:bg-[var(--w-standard-bg)]"
          >
            {hybrid.kind === 'stop' ? <StopIcon size={10} /> : <RetryIcon size={12} />}
            {hybrid.kind === 'stop' ? 'Stop' : 'Retry'}
          </button>
        )}
      </div>
    </div>
  )
}
