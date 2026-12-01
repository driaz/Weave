// Deposits core — the pure, shared half of the voice-session deposits
// pipeline. Two runtimes import this one file:
//
//   - the media server (media-server/src/deposits/*.ts), which generates
//     deposits automatically when a voice session ends
//   - the operator script (scripts/summarizeVoiceSession.mjs, through
//     scripts/lib/depositsWritePath.mjs)
//
// It lives under media-server/ because the Fly image is built from that
// directory alone; the script reaches in from the repo root. Plain .mjs (not
// TypeScript) so the script can import it with no build step. No env reads,
// no database access, no SDK imports — callers pass everything in.
//
// Epistemic properties this pipeline is built on:
//
//   1. A generation is one draw, not the reading. Absence from a deposit
//      means unsampled, never didn't-happen.
//   2. Speaker tags are claims. Provenance pointers adjudicate; the tag is
//      never ground truth.
//   3. Summaries sample real structure. Union across draws is richer than
//      any single draw, but no draw lies.
//
// Skip-by-default is a consequence of property 1 — a second draw is not a
// better draw, so there is no correctness reason to regenerate.
//
// Ordering contract: generate → embed → insert. The NOT NULL embedding
// column (migration 035) enforces it — an embed failure fails the whole
// generation with zero rows written.

import { createHash } from 'node:crypto'

/**
 * @typedef {{ ordinal: number, type: 'deposit' | 'open_edge', body: string, provenance: unknown }} DepositRow
 * @typedef {DepositRow & { embedding: number[] }} EmbeddedDepositRow
 * @typedef {{ speaker: string, text: string, utterance_index: number }} UtteranceRow
 * @typedef {{ input_tokens?: number, output_tokens?: number }} SummaryUsage
 */

// The one place the summarization model is named. The script and the server
// both import it; the value is also what lands in voice_session_deposits.model.
export const SUMMARY_MODEL = 'claude-opus-4-6'
export const SUMMARY_MAX_TOKENS = 16000

export const EMBEDDING_DIMS = 3072

// The summarization prompt, shipped inside the media-server image. Resolves
// to media-server/prompts/ from src/deposits/ and to /app/prompts/ from
// dist/deposits/ — the same relative hop in both.
export const SUMMARY_PROMPT_URL = new URL('../../prompts/voiceSessionSummary.txt', import.meta.url)

const OPEN_EDGE_MARKER = 'OPEN EDGE:'

// ---------------------------------------------------------------------------
// prompt version
// ---------------------------------------------------------------------------

// Version = SHA-256 of the exact bytes of the prompt file, truncated to 16
// hex chars (collision-safe at this scale). Always computed at runtime from
// the file the caller actually read — never hardcoded — so a drifted prompt
// can never write rows under a stale version.
/**
 * @param {string} promptText
 * @returns {string}
 */
export function computePromptVersion(promptText) {
  return createHash('sha256').update(promptText, 'utf8').digest('hex').slice(0, 16)
}

// ---------------------------------------------------------------------------
// transcript
// ---------------------------------------------------------------------------

// A session with no utterance rows is not a failure — there is nothing to
// summarize. Callers catch this class to log a skip instead of an error.
export class NoUtterancesError extends Error {
  constructor() {
    super('no utterance rows — nothing to summarize')
    this.name = 'NoUtterancesError'
  }
}

// Utterance rows (ordered by utterance_index) → the "SPEAKER: text" transcript
// the model reads. Fail-loud on a gap in utterance_index or an empty text:
// either means the record is not what it claims to be.
/**
 * @param {UtteranceRow[]} rows
 * @returns {string}
 */
export function assembleTranscript(rows) {
  if (rows.length === 0) throw new NoUtterancesError()

  const gaps = []
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].utterance_index !== i) gaps.push(`expected index ${i}, found ${rows[i].utterance_index}`)
  }
  if (gaps.length > 0) throw new Error(`non-contiguous utterance_index:\n  ${gaps.join('\n  ')}`)

  const empty = rows.filter((r) => !r.text || r.text.trim().length === 0)
  if (empty.length > 0) {
    throw new Error(`empty/whitespace-only text at index(es): ${empty.map((r) => r.utterance_index).join(', ')}`)
  }

  return rows.map((r) => `${r.speaker.toUpperCase()}: ${r.text}`).join('\n')
}

// ---------------------------------------------------------------------------
// generate
// ---------------------------------------------------------------------------

// One Messages API call. No retries: a failure throws and the caller
// abandons the generation.
/**
 * @param {{
 *   apiKey: string,
 *   systemPrompt: string,
 *   transcript: string,
 *   signal?: AbortSignal,
 *   fetchImpl?: typeof fetch,
 * }} opts
 * @returns {Promise<{ summary: string, usage: SummaryUsage | null }>}
 */
export async function requestSummary({ apiKey, systemPrompt, transcript, signal, fetchImpl = fetch }) {
  const resp = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: SUMMARY_MODEL,
      max_tokens: SUMMARY_MAX_TOKENS,
      thinking: { type: 'adaptive' },
      system: systemPrompt,
      messages: [{ role: 'user', content: transcript }],
    }),
    signal,
  })

  if (!resp.ok) throw new Error(`Anthropic API error ${resp.status}: ${await resp.text()}`)

  const message = await resp.json()
  const summary = (message.content ?? [])
    .filter((/** @type {{ type: string }} */ b) => b.type === 'text')
    .map((/** @type {{ text: string }} */ b) => b.text)
    .join('\n')
  if (!summary.trim()) throw new Error(`API returned no text content (stop_reason: ${message.stop_reason})`)

  return { summary, usage: message.usage ?? null }
}

// ---------------------------------------------------------------------------
// parse
// ---------------------------------------------------------------------------

// Split raw model output into typed rows { ordinal, type, body, provenance }.
// Contract (mirrors the prompt's "Output format" footnote): deposits
// separated by a line of exactly "---", final segment prefixed "OPEN EDGE:".
// "OPEN EDGE: none" means no open-edge row — the absence of an edge is not a
// deposit and must not be embedded into the retrieval space.
//
// Zero-delimiter output is valid: single-deposit draws have nothing to
// separate, so honest thin output may emit no "---" at all (backfill
// 2026-06-11, 13 of 13 such failures were this shape). The whole text is one
// deposit, with the trailing OPEN EDGE section still required.
//
// Fail-loud (throws) on: speaker-tagged dialogue lines (fabricated
// continuation — see observation log entry 3), missing open-edge marker,
// empty bodies, open edge not last, more than one open edge.
/**
 * @param {string} raw
 * @returns {DepositRow[]}
 */
export function parseSummary(raw) {
  const text = raw.trim()
  if (!text) throw new Error('parse: empty summary')

  // Tripwire for the fabricated-continuation failure mode: a summary is
  // analytical prose and must never contain speaker-tagged dialogue lines.
  // One observed instance (session 72a855bd) invented a multi-turn dialogue
  // and summarized it; only an accidental formatting artifact kept it out of
  // prod. This makes that containment deliberate.
  if (/^(USER|ASSISTANT):/m.test(text)) {
    throw new Error(
      'parse: fabricated dialogue / transcript echo detected — output contains speaker-tagged lines ("USER:"/"ASSISTANT:" at line start); this is not a summary',
    )
  }

  const segments = []
  let current = []
  for (const line of text.split('\n')) {
    if (line.trim() === '---') {
      segments.push(current.join('\n').trim())
      current = []
    } else {
      current.push(line)
    }
  }
  segments.push(current.join('\n').trim())

  let deposits
  let last
  if (segments.length === 1) {
    // Zero-delimiter draw: carve the trailing OPEN EDGE section out of the
    // single block; everything before it is the one deposit.
    const marker = text.match(/^OPEN EDGE:/m)
    if (!marker || marker.index === undefined) {
      throw new Error(`parse: no "${OPEN_EDGE_MARKER}" marker found — every summary ends with an open-edge section (or "${OPEN_EDGE_MARKER} none")`)
    }
    deposits = [text.slice(0, marker.index).trim()]
    last = text.slice(marker.index).trim()
  } else {
    deposits = segments.slice(0, -1)
    last = segments[segments.length - 1]
    if (!last.startsWith(OPEN_EDGE_MARKER)) {
      throw new Error(`parse: final segment does not start with "${OPEN_EDGE_MARKER}"`)
    }
  }

  for (const [i, seg] of deposits.entries()) {
    if (!seg) throw new Error(`parse: empty deposit body at segment ${i + 1}`)
    if (seg.includes(OPEN_EDGE_MARKER)) {
      throw new Error(`parse: "${OPEN_EDGE_MARKER}" appears in segment ${i + 1} — open edge must be the final segment only`)
    }
  }

  const edgeBody = last.slice(OPEN_EDGE_MARKER.length).trim()
  if (!edgeBody) throw new Error('parse: open edge marker present but body is empty')
  if (edgeBody.includes(OPEN_EDGE_MARKER)) {
    throw new Error(`parse: more than one "${OPEN_EDGE_MARKER}" in the final segment`)
  }

  /** @type {DepositRow[]} */
  const rows = deposits.map((body, i) => ({
    ordinal: i + 1,
    type: 'deposit',
    body,
    provenance: null,
  }))

  if (!/^none\.?$/i.test(edgeBody)) {
    rows.push({ ordinal: rows.length + 1, type: 'open_edge', body: edgeBody, provenance: null })
  }

  if (rows.length === 0) {
    throw new Error('parse: zero deposits and no open edge — nothing to insert')
  }

  return rows
}

// ---------------------------------------------------------------------------
// embed + insert payload
// ---------------------------------------------------------------------------

// Each runtime embeds with its own Gemini client (the script takes a key as
// an argument, the server owns a module-level client); the model, task type
// and dims are the shared contract. This is the dims half of it.
/**
 * @param {number[] | undefined | null} values
 * @param {number} ordinal
 * @returns {number[]}
 */
export function assertEmbedding(values, ordinal) {
  if (!values) throw new Error(`embed: Gemini returned no embedding for ordinal ${ordinal}`)
  if (values.length !== EMBEDDING_DIMS) {
    throw new Error(`embed: expected ${EMBEDDING_DIMS} dims, got ${values.length} for ordinal ${ordinal}`)
  }
  return values
}

// Rows → the p_rows argument of insert_voice_session_deposits (migration
// 045). Refuses any row without a full-size embedding, so the ordering
// contract is checked before the database is asked.
/**
 * @param {EmbeddedDepositRow[]} rows
 * @returns {EmbeddedDepositRow[]}
 */
export function depositRowsPayload(rows) {
  if (rows.length === 0) throw new Error('insert: no rows')
  return rows.map((row) => {
    if (!row.embedding || row.embedding.length !== EMBEDDING_DIMS) {
      throw new Error(`insert: ordinal ${row.ordinal} has no ${EMBEDDING_DIMS}-dim embedding — generate → embed → insert ordering violated`)
    }
    return {
      ordinal: row.ordinal,
      type: row.type,
      body: row.body,
      provenance: row.provenance ?? null,
      embedding: row.embedding,
    }
  })
}
