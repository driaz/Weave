// Deposits write path — the operator-script half: embed / insert / register
// for voice_session_deposits, over psql.
//
// The pure half (prompt version, transcript assembly, the model call, the
// parser, the model constant) lives in media-server/src/deposits/core.mjs,
// shared with the media server that generates deposits automatically at
// session end. It is re-exported here so the script has one import site.
// The epistemic properties the pipeline is built on are documented there.
//
// Responsibilities kept here:
//
//   embedBodies      — Gemini halfvec 3072 per body, same pipeline as utterances
//   insertGeneration — one call to insert_voice_session_deposits (migration
//                      045), the same SQL function the server calls. The
//                      transaction — prompt-version check, skip-by-default
//                      under a per-session lock, supersede on regenerate,
//                      generation = max + 1, insert — lives in that function,
//                      once.
//   registerPrompt   — insert-if-absent into summarization_prompts
//
// Ordering contract: generate → embed → insert. The NOT NULL embedding
// column (migration 035) enforces it — an embed failure fails the whole
// generation with zero rows written. No row-before-embed ever; the utterance
// pipeline's ordering is a documented violation, not a precedent.
//
// Database access is psql via execFileSync — the established direct-Postgres
// pattern in this repo (summarizeVoiceSession.mjs). The connection string is
// passed in by the caller; this module never reads env itself.

import { execFileSync } from 'node:child_process'
import { GoogleGenAI } from '@google/genai'
import {
  assertEmbedding,
  computePromptVersion,
  depositRowsPayload,
} from '../../media-server/src/deposits/core.mjs'
import { GEMINI_EMBEDDING_MODEL } from './embeddingModel.mjs'

export {
  assembleTranscript,
  computePromptVersion,
  EMBEDDING_DIMS,
  NoUtterancesError,
  parseSummary,
  requestSummary,
  SUMMARY_MODEL,
  SUMMARY_PROMPT_URL,
} from '../../media-server/src/deposits/core.mjs'

// Dollar-quote tag for SQL string literals. Collision is checked fail-loud
// before any SQL is assembled.
const DQ = '$wvdep$'

// ---------------------------------------------------------------------------
// embed
// ---------------------------------------------------------------------------

// Same Gemini pipeline as utterances and edges: GEMINI_EMBEDDING_MODEL,
// SEMANTIC_SIMILARITY, 3072 dims — byte-identical config to embedText()
// (src/services/embeddingService.ts) and the script-side embed() in
// backfill-edge-embeddings.mjs, so deposits live in the shared vector space.
// (The client TS module can't be imported from a node script — it pulls in
// the browser supabase client — so this mirrors it; keep in lockstep.)
//
// Sequential, no retries: any embed failure throws and the caller abandons
// the whole generation. Returns new row objects with `embedding` attached.
export async function embedBodies(rows, geminiApiKey) {
  const ai = new GoogleGenAI({ apiKey: geminiApiKey })
  const out = []
  for (const row of rows) {
    const res = await ai.models.embedContent({
      model: GEMINI_EMBEDDING_MODEL,
      contents: { parts: [{ text: row.body }] },
      config: { taskType: 'SEMANTIC_SIMILARITY' },
    })
    out.push({ ...row, embedding: assertEmbedding(res.embeddings?.[0]?.values, row.ordinal) })
  }
  return out
}

// ---------------------------------------------------------------------------
// insert
// ---------------------------------------------------------------------------

function assertUuid(value, name) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error(`${name} is not a uuid: ${value}`)
  }
}

function dollarQuote(text, what) {
  if (text.includes(DQ)) {
    throw new Error(`${what} contains the dollar-quote tag ${DQ} — cannot safely quote for SQL`)
  }
  return `${DQ}${text}${DQ}`
}

function runPsql(dbUrl, sql) {
  // -X skips psqlrc; ON_ERROR_STOP makes any statement failure abort with a
  // non-zero exit (and, inside BEGIN/COMMIT, roll the transaction back).
  return execFileSync('psql', [dbUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
    encoding: 'utf8',
    input: sql,
    maxBuffer: 64 * 1024 * 1024,
  })
}

// SQL for one session-generation: a single call to
// insert_voice_session_deposits (migration 045). The function is the
// transaction; this only assembles its arguments. The result line is tagged
// so it can be read back unambiguously: "written_generation=<n>" or
// "written_generation=skipped" (an active generation exists and regenerate
// is false — the function wrote nothing).
export function buildInsertGenerationSql({ sessionId, rows, model, promptVersion, regenerate }) {
  assertUuid(sessionId, 'sessionId')
  if (!/^[0-9a-f]{16}$/.test(promptVersion)) {
    throw new Error(`promptVersion is not a 16-hex hash: ${promptVersion}`)
  }
  const payload = JSON.stringify(depositRowsPayload(rows))
  return `SELECT 'written_generation=' || coalesce(insert_voice_session_deposits(
  '${sessionId}'::uuid,
  ${dollarQuote(payload, 'rows payload')}::jsonb,
  ${dollarQuote(model, 'model')},
  '${promptVersion}',
  ${regenerate ? 'true' : 'false'}
)::text, 'skipped') AS result;`
}

// Read the tagged result line back. Returns the generation, or null when
// the function skipped.
export function parseWrittenGeneration(output) {
  const match = output.match(/written_generation=(\d+|skipped)\b/)
  if (!match) throw new Error(`insert: could not read written_generation from psql output:\n${output}`)
  return match[1] === 'skipped' ? null : Number(match[1])
}

// Returns the generation written, or null when the function skipped because
// the session already has an active generation. Any failure inside the
// function (unregistered prompt, bad embedding, constraint) aborts psql with
// a non-zero exit and nothing written.
export function insertGeneration({ dbUrl, sessionId, rows, model, promptVersion, regenerate }) {
  const sql = buildInsertGenerationSql({ sessionId, rows, model, promptVersion, regenerate })
  return parseWrittenGeneration(runPsql(dbUrl, sql))
}

// Insert-if-absent registration of (version, body) into summarization_prompts.
// Returns { version, inserted }.
export function registerPrompt({ dbUrl, promptText }) {
  const version = computePromptVersion(promptText)
  const sql = `INSERT INTO summarization_prompts (version, body)
VALUES ('${version}', ${dollarQuote(promptText, 'prompt body')})
ON CONFLICT (version) DO NOTHING;`
  const output = runPsql(dbUrl, sql)
  return { version, inserted: output.includes('INSERT 0 1') }
}
