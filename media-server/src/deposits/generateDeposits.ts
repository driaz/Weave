import {
  assembleTranscript,
  assertEmbedding,
  depositRowsPayload,
  parseSummary,
  SUMMARY_MODEL,
  type EmbeddedDepositRow,
  type SummaryUsage,
  type UtteranceRow,
} from './core.mjs'

// One generation attempt for one voice session: read → generate → parse →
// embed → insert, the same flow as scripts/summarizeVoiceSession.mjs --write.
// Everything that touches the network or the database is injected, so the
// tests run the whole flow against fakes.

/** What started the attempt: the client's POST at session end, or the sweep. */
export type DepositTrigger = 'session_end' | 'sweep'

/** Outcomes that get a voice_session_deposit_runs row (migration 045). */
export type DepositRunOutcome =
  | 'written'
  | 'skipped_qa'
  | 'skipped_no_utterances'
  | 'skipped_active_generation'
  | 'blocked_prompt_unregistered'
  | 'failed'

export interface DepositSession {
  id: string
  userId: string
  sessionKind: string
  endedAt: string | null
}

export interface DepositRun {
  sessionId: string
  firedBy: DepositTrigger
  outcome: DepositRunOutcome
  generation: number | null
  rowCount: number | null
  model: string
  promptVersion: string
  detail: Record<string, unknown>
}

export interface DepositResult {
  /** `session_not_found` and `in_flight` are logged only; no run row. */
  outcome: DepositRunOutcome | 'session_not_found' | 'in_flight'
  generation?: number
  rowCount?: number
  error?: string
}

/** The subset of a pino logger the pipeline uses. */
export interface DepositLog {
  info(obj: Record<string, unknown>, msg: string): void
  warn(obj: Record<string, unknown>, msg: string): void
  error(obj: Record<string, unknown>, msg: string): void
}

export interface DepositDeps {
  /** The prompt text the image ships and its hash-is-version. */
  prompt: { text: string; version: string }
  getSession(sessionId: string): Promise<DepositSession | null>
  /** Every utterance of the session, ordered by utterance_index. */
  fetchUtterances(sessionId: string): Promise<UtteranceRow[]>
  hasActiveGeneration(sessionId: string): Promise<boolean>
  isPromptRegistered(version: string): Promise<boolean>
  summarize(systemPrompt: string, transcript: string): Promise<{ summary: string; usage: SummaryUsage | null }>
  /** Same model, task type and dims as every other corpus. No retries. */
  embed(text: string): Promise<number[]>
  /** insert_voice_session_deposits. Null = skipped, an active generation exists. */
  insertGeneration(args: {
    sessionId: string
    rows: EmbeddedDepositRow[]
    model: string
    promptVersion: string
  }): Promise<number | null>
  recordRun(run: DepositRun): Promise<void>
  log: DepositLog
}

export interface DepositGenerator {
  run(sessionId: string, firedBy: DepositTrigger): Promise<DepositResult>
}

/** Cap on the raw model output kept in a failed run's detail. */
const RAW_SUMMARY_MAX_CHARS = 20000

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createDepositGenerator(deps: DepositDeps): DepositGenerator {
  // Sessions this process is already working on. A double fire (POST twice,
  // or POST and sweep overlapping) must not pay for the model twice; the
  // database skip is what guarantees a single generation either way.
  const inFlight = new Set<string>()

  async function finish(
    sessionId: string,
    firedBy: DepositTrigger,
    outcome: DepositRunOutcome,
    startedAt: number,
    extra: { generation?: number; rowCount?: number; detail?: Record<string, unknown> } = {},
  ): Promise<DepositResult> {
    const durationMs = Date.now() - startedAt
    const detail: Record<string, unknown> = { durationMs, ...(extra.detail ?? {}) }
    const fields = {
      event: `deposits.${outcome}`,
      sessionId,
      firedBy,
      outcome,
      generation: extra.generation ?? null,
      rowCount: extra.rowCount ?? null,
      model: SUMMARY_MODEL,
      promptVersion: deps.prompt.version,
      ...detail,
    }
    if (outcome === 'failed' || outcome === 'blocked_prompt_unregistered') {
      deps.log.error(fields, `deposits ${outcome}`)
    } else {
      deps.log.info(fields, `deposits ${outcome}`)
    }

    try {
      await deps.recordRun({
        sessionId,
        firedBy,
        outcome,
        generation: extra.generation ?? null,
        rowCount: extra.rowCount ?? null,
        model: SUMMARY_MODEL,
        promptVersion: deps.prompt.version,
        detail,
      })
    } catch (err) {
      // The run row is a record, not a gate: losing it must not turn a
      // written generation into a thrown error.
      deps.log.error(
        { event: 'deposits.run_record_failed', sessionId, outcome, error: errorMessage(err) },
        'could not record deposit run',
      )
    }

    return {
      outcome,
      ...(extra.generation !== undefined ? { generation: extra.generation } : {}),
      ...(extra.rowCount !== undefined ? { rowCount: extra.rowCount } : {}),
      ...(typeof detail.error === 'string' ? { error: detail.error } : {}),
    }
  }

  async function generate(sessionId: string, firedBy: DepositTrigger): Promise<DepositResult> {
    const startedAt = Date.now()
    let stage = 'read'
    let rawSummary: string | null = null

    try {
      const session = await deps.getSession(sessionId)
      if (!session) {
        deps.log.warn({ event: 'deposits.session_not_found', sessionId, firedBy }, 'deposits: session not found')
        return { outcome: 'session_not_found' }
      }

      // Skips, cheapest first. None spends a model call; none is a failure.
      if (session.sessionKind !== 'real') {
        return await finish(sessionId, firedBy, 'skipped_qa', startedAt, {
          detail: { sessionKind: session.sessionKind },
        })
      }
      if (await deps.hasActiveGeneration(sessionId)) {
        return await finish(sessionId, firedBy, 'skipped_active_generation', startedAt)
      }
      const utterances = await deps.fetchUtterances(sessionId)
      if (utterances.length === 0) {
        return await finish(sessionId, firedBy, 'skipped_no_utterances', startedAt)
      }

      // Checked before any model spend; the insert function re-checks
      // authoritatively inside its transaction.
      if (!(await deps.isPromptRegistered(deps.prompt.version))) {
        return await finish(sessionId, firedBy, 'blocked_prompt_unregistered', startedAt, {
          detail: {
            error: `prompt version ${deps.prompt.version} is not registered in summarization_prompts — run summarizeVoiceSession.mjs --register-prompt`,
          },
        })
      }

      const transcript = assembleTranscript(utterances)

      stage = 'summarize'
      const { summary, usage } = await deps.summarize(deps.prompt.text, transcript)
      rawSummary = summary

      stage = 'parse'
      const rows = parseSummary(summary)

      // Sequential, no retries: any embed failure abandons the generation
      // with zero rows written.
      stage = 'embed'
      const embedded: EmbeddedDepositRow[] = []
      for (const row of rows) {
        embedded.push({ ...row, embedding: assertEmbedding(await deps.embed(row.body), row.ordinal) })
      }

      stage = 'insert'
      const generation = await deps.insertGeneration({
        sessionId,
        rows: depositRowsPayload(embedded),
        model: SUMMARY_MODEL,
        promptVersion: deps.prompt.version,
      })

      const spend = {
        utterances: utterances.length,
        transcriptChars: transcript.length,
        tokensIn: usage?.input_tokens ?? null,
        tokensOut: usage?.output_tokens ?? null,
      }
      if (generation === null) {
        // Another fire wrote first; the draw is discarded, not a failure.
        return await finish(sessionId, firedBy, 'skipped_active_generation', startedAt, {
          detail: { ...spend, lostRace: true },
        })
      }
      return await finish(sessionId, firedBy, 'written', startedAt, {
        generation,
        rowCount: rows.length,
        detail: {
          ...spend,
          deposits: rows.filter((r) => r.type === 'deposit').length,
          openEdges: rows.filter((r) => r.type === 'open_edge').length,
        },
      })
    } catch (err) {
      return await finish(sessionId, firedBy, 'failed', startedAt, {
        detail: {
          stage,
          error: errorMessage(err),
          // A parse failure is only diagnosable from what the model wrote.
          ...(stage === 'parse' && rawSummary !== null
            ? { rawSummary: rawSummary.slice(0, RAW_SUMMARY_MAX_CHARS) }
            : {}),
        },
      })
    }
  }

  return {
    async run(sessionId, firedBy) {
      if (inFlight.has(sessionId)) {
        deps.log.info({ event: 'deposits.in_flight', sessionId, firedBy }, 'deposits: already in flight')
        return { outcome: 'in_flight' }
      }
      inFlight.add(sessionId)
      try {
        return await generate(sessionId, firedBy)
      } finally {
        inFlight.delete(sessionId)
      }
    },
  }
}
