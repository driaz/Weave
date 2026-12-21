import { useEffect, useRef } from 'react'
import { voiceReadFrequencyData } from '../../services/voice/voiceSessionManager'
import {
  BAR_COUNT,
  audioSideFor,
  barLevels,
  createNoiseGate,
  frequencyLevels,
  stillLevels,
  type BarPhase,
} from './voiceBarLevels'

const BAR_WIDTH = 4
const MAX_HEIGHT = 48

/** Ink bars are the user, amber bars are Claude. */
const COLOR: Record<BarPhase, string> = {
  listening: 'bg-[var(--w-ink-soft)]',
  user_speaking: 'bg-[var(--w-ink-soft)]',
  thinking: 'bg-[var(--w-standard-accent)]/55',
  speaking: 'bg-[var(--w-standard-accent)]',
  flat: 'bg-[var(--w-ink-faint)]',
}

/**
 * The voice bars. Decorative: the card's status line says the same in words.
 * Heights go straight to the DOM on each animation frame, not through React.
 */
export function VoiceBars({ phase }: { phase: BarPhase }) {
  const barsRef = useRef<HTMLDivElement>(null)
  const gateRef = useRef<ReturnType<typeof createNoiseGate> | null>(null)

  useEffect(() => {
    const bars = barsRef.current?.children
    if (!bars) return
    const draw = (levels: number[]) => {
      levels.forEach((level, i) => {
        const bar = bars[i] as HTMLElement
        bar.style.height = `${(BAR_WIDTH + level * (MAX_HEIGHT - BAR_WIDTH)).toFixed(1)}px`
      })
    }

    const side = audioSideFor(phase)
    const gate = (gateRef.current ??= createNoiseGate())
    let frame = 0
    const tick = (now: number) => {
      const seconds = now / 1000
      const data = side && voiceReadFrequencyData(side)
      let audio = data ? frequencyLevels(data) : null
      // Claude's audio is digital: its silence is already zero.
      if (audio && side === 'input') audio = gate(audio, seconds)
      draw(barLevels(phase, seconds, audio))
      frame = requestAnimationFrame(tick)
    }

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const run = () => {
      cancelAnimationFrame(frame)
      if (reducedMotion.matches || phase === 'flat') draw(stillLevels(phase))
      else frame = requestAnimationFrame(tick)
    }
    run()
    reducedMotion.addEventListener('change', run)
    return () => {
      cancelAnimationFrame(frame)
      reducedMotion.removeEventListener('change', run)
    }
  }, [phase])

  return (
    <div ref={barsRef} aria-hidden="true" className="flex h-12 items-center justify-center gap-[3px]">
      {Array.from({ length: BAR_COUNT }, (_, i) => (
        <div
          key={i}
          className={`h-1 w-1 flex-none rounded-full transition-colors duration-[250ms] motion-reduce:transition-none ${COLOR[phase]}`}
        />
      ))}
    </div>
  )
}
