import { describe, expect, it } from 'vitest'
import { backfillCoverageQuery, backfillSessionsQuery, classifyBackfillError } from '../backfillSessions.mjs'
import { assembleTranscript } from '../depositsWritePath.mjs'

const squash = (sql) => sql.replace(/\s+/g, ' ').trim()

describe('backfillSessionsQuery', () => {
  it('iterates every session by default (unchanged --all behaviour)', () => {
    expect(backfillSessionsQuery()).toBe('SELECT id FROM voice_sessions ORDER BY started_at')
    expect(backfillSessionsQuery({ realOnly: false })).toBe(backfillSessionsQuery())
  })

  it('restricts to real sessions without an active generation under realOnly', () => {
    expect(squash(backfillSessionsQuery({ realOnly: true }))).toBe(
      "SELECT s.id FROM voice_sessions s WHERE s.session_kind = 'real' AND NOT EXISTS ( SELECT 1 FROM active_voice_session_deposits d WHERE d.session_id = s.id ) ORDER BY s.started_at",
    )
  })

  // Coverage is judged against the ACTIVE view, never the base table: a
  // session whose only generations are superseded is uncovered.
  it('never reads the base deposits table', () => {
    const withoutActiveView = backfillSessionsQuery({ realOnly: true }).replaceAll('active_voice_session_deposits', '')
    expect(withoutActiveView).not.toContain('voice_session_deposits')
  })
})

describe('backfillCoverageQuery', () => {
  it('reports over all sessions by default', () => {
    expect(backfillCoverageQuery()).toContain('FROM active_voice_session_deposits')
    expect(backfillCoverageQuery()).not.toContain('session_kind')
  })

  it('reports over real sessions under realOnly', () => {
    const sql = backfillCoverageQuery({ realOnly: true })
    expect(sql).toContain('FROM real_voice_session_deposits')
    expect(sql).toContain("FROM voice_sessions WHERE session_kind = 'real'")
  })
})

describe('classifyBackfillError', () => {
  const emptySession = () => {
    try {
      assembleTranscript([])
    } catch (err) {
      return err
    }
  }

  it('counts a real session with no utterances as skipped under --real-only', () => {
    expect(classifyBackfillError(emptySession(), { realOnly: true })).toBe('skipped')
  })

  it('keeps every other throw a failure under --real-only', () => {
    expect(classifyBackfillError(new Error('Anthropic API error 529'), { realOnly: true })).toBe('failed')
    expect(classifyBackfillError(new Error('non-contiguous utterance_index'), { realOnly: true })).toBe('failed')
  })

  it('leaves plain --all unchanged: an empty session is still a failure there', () => {
    expect(classifyBackfillError(emptySession())).toBe('failed')
    expect(classifyBackfillError(emptySession(), { realOnly: false })).toBe('failed')
  })
})
