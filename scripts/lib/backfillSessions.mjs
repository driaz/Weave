// Session selection for the deposits backfill (summarizeVoiceSession.mjs
// --all). Pure SQL builders — no env, no DB access — so the selection is
// testable without a connection.

// Sessions the backfill iterates, oldest first.
//
//   default     every row in voice_sessions. Sessions that already hold an
//               active generation are skipped inside the loop, one RO count
//               query each, no Opus call.
//   realOnly    session_kind = 'real' (migration 036) AND no active
//               (non-superseded) generation. QA sessions never reach the
//               loop, so they cost no Opus calls; covered sessions are
//               filtered here instead of one query at a time.
export function backfillSessionsQuery({ realOnly = false } = {}) {
  if (!realOnly) return `SELECT id FROM voice_sessions ORDER BY started_at`
  return `
    SELECT s.id
    FROM voice_sessions s
    WHERE s.session_kind = 'real'
      AND NOT EXISTS (
        SELECT 1 FROM active_voice_session_deposits d WHERE d.session_id = s.id
      )
    ORDER BY s.started_at
  `
}

// "<covered> / <total>" for the end-of-run report, scoped the same way as
// the selection: all sessions by default, real sessions under realOnly.
export function backfillCoverageQuery({ realOnly = false } = {}) {
  if (!realOnly) {
    return `SELECT (SELECT count(DISTINCT session_id) FROM active_voice_session_deposits) || ' / ' || (SELECT count(*) FROM voice_sessions)`
  }
  return `SELECT (SELECT count(DISTINCT session_id) FROM real_voice_session_deposits) || ' / ' || (SELECT count(*) FROM voice_sessions WHERE session_kind = 'real')`
}
