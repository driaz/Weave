import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  assembleTranscript,
  buildInsertGenerationSql,
  computePromptVersion,
  EMBEDDING_DIMS,
  NoUtterancesError,
  parseSummary,
  parseWrittenGeneration,
  requestSummary,
  SUMMARY_MODEL,
  SUMMARY_PROMPT_URL,
} from '../depositsWritePath.mjs'
import * as core from '../../../media-server/src/deposits/core.mjs'

describe('parseSummary', () => {
  it('parses delimited deposits plus open edge', () => {
    const rows = parseSummary('Deposit one body.\n---\nDeposit two body,\nmultiline.\n---\nOPEN EDGE: the live tension.')
    expect(rows).toEqual([
      { ordinal: 1, type: 'deposit', body: 'Deposit one body.', provenance: null },
      { ordinal: 2, type: 'deposit', body: 'Deposit two body,\nmultiline.', provenance: null },
      { ordinal: 3, type: 'open_edge', body: 'the live tension.', provenance: null },
    ])
  })

  it('drops the open_edge row on "OPEN EDGE: none"', () => {
    const rows = parseSummary('Only deposit.\n---\nOPEN EDGE: none')
    expect(rows).toEqual([{ ordinal: 1, type: 'deposit', body: 'Only deposit.', provenance: null }])
  })

  // Zero-delimiter shape: single-deposit draws have nothing to separate
  // (backfill 2026-06-11 — honest thin outputs from assistant-only stubs).
  it('parses zero-delimiter output as one deposit plus open edge', () => {
    const rows = parseSummary('There is no conversation to extract deposits from.\n\nOPEN EDGE: the unanswered closing question.')
    expect(rows).toEqual([
      { ordinal: 1, type: 'deposit', body: 'There is no conversation to extract deposits from.', provenance: null },
      { ordinal: 2, type: 'open_edge', body: 'the unanswered closing question.', provenance: null },
    ])
  })

  it('honors "OPEN EDGE: none" in zero-delimiter output', () => {
    const rows = parseSummary('Single honest deposit.\n\nOPEN EDGE: none')
    expect(rows).toEqual([{ ordinal: 1, type: 'deposit', body: 'Single honest deposit.', provenance: null }])
  })

  // Tripwire for the fabricated-continuation failure mode (session 72a855bd:
  // the model invented a multi-turn dialogue and summarized it; only an
  // accidental formatting artifact kept it out of prod).
  it('fails loud on speaker-tagged dialogue lines', () => {
    expect(() =>
      parseSummary('---\n\nUSER: an invented turn.\n\nASSISTANT: an invented reply.\n\n---\nOPEN EDGE: x'),
    ).toThrow(/fabricated dialogue/)
    expect(() => parseSummary('Deposit.\nASSISTANT: echoed line.\n---\nOPEN EDGE: x')).toThrow(/fabricated dialogue/)
  })

  it('fails loud when no open-edge marker exists', () => {
    expect(() => parseSummary('just prose with no markers at all')).toThrow(/no "OPEN EDGE:" marker/)
  })

  it('fails loud on an empty deposit body', () => {
    expect(() => parseSummary('---\nOPEN EDGE: x')).toThrow(/empty deposit body at segment 1/)
    expect(() => parseSummary('d1\n---\n---\nOPEN EDGE: x')).toThrow(/empty deposit body at segment 2/)
  })

  it('fails loud when the open edge is not last', () => {
    expect(() => parseSummary('OPEN EDGE: early\n---\nreal deposit\n---\nOPEN EDGE: real')).toThrow(/final segment only/)
  })

  it('fails loud on more than one open edge in the final segment', () => {
    expect(() => parseSummary('d1\n---\nOPEN EDGE: a OPEN EDGE: b')).toThrow(/more than one/)
  })

  it('fails loud when the final delimited segment lacks the marker', () => {
    expect(() => parseSummary('d1\n---\nd2 with no marker')).toThrow(/does not start with "OPEN EDGE:"/)
  })

  it('fails loud on an empty open-edge body', () => {
    expect(() => parseSummary('d1\n---\nOPEN EDGE:')).toThrow(/body is empty/)
  })

  it('fails loud on empty input', () => {
    expect(() => parseSummary('   \n ')).toThrow(/empty summary/)
  })
})

describe('computePromptVersion', () => {
  it('returns the first 16 hex chars of sha256', () => {
    expect(computePromptVersion('test')).toBe('9f86d081884c7d65')
  })
})

describe('shared core', () => {
  it('the script re-exports the server core — one implementation, not a copy', () => {
    expect(parseSummary).toBe(core.parseSummary)
    expect(computePromptVersion).toBe(core.computePromptVersion)
    expect(assembleTranscript).toBe(core.assembleTranscript)
    expect(requestSummary).toBe(core.requestSummary)
    expect(SUMMARY_MODEL).toBe(core.SUMMARY_MODEL)
  })

  it('the prompt file lives in the media-server image path and is readable', () => {
    expect(SUMMARY_PROMPT_URL.pathname).toMatch(/media-server\/prompts\/voiceSessionSummary\.txt$/)
    const text = readFileSync(SUMMARY_PROMPT_URL, 'utf8')
    expect(computePromptVersion(text)).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('assembleTranscript', () => {
  it('joins utterances as SPEAKER: text lines', () => {
    expect(
      assembleTranscript([
        { speaker: 'user', text: 'hello', utterance_index: 0 },
        { speaker: 'assistant', text: 'hi', utterance_index: 1 },
      ]),
    ).toBe('USER: hello\nASSISTANT: hi')
  })

  it('throws NoUtterancesError on an empty session', () => {
    expect(() => assembleTranscript([])).toThrow(NoUtterancesError)
    expect(() => assembleTranscript([])).toThrow(/no utterance rows/)
  })

  it('fails loud on an index gap and on empty text', () => {
    expect(() =>
      assembleTranscript([
        { speaker: 'user', text: 'a', utterance_index: 0 },
        { speaker: 'user', text: 'b', utterance_index: 2 },
      ]),
    ).toThrow(/non-contiguous utterance_index/)
    expect(() => assembleTranscript([{ speaker: 'user', text: '  ', utterance_index: 0 }])).toThrow(
      /empty\/whitespace-only text at index\(es\): 0/,
    )
  })
})

describe('requestSummary', () => {
  const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })

  it('sends the shared model, adaptive thinking, the prompt as system and the transcript as the user turn', async () => {
    const fetchImpl = vi.fn(async () =>
      ok({ content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: 'Body.\nOPEN EDGE: none' }], usage: { input_tokens: 9, output_tokens: 4 } }),
    )
    const result = await requestSummary({ apiKey: 'k', systemPrompt: 'SYS', transcript: 'USER: hi', fetchImpl })

    expect(result).toEqual({ summary: 'Body.\nOPEN EDGE: none', usage: { input_tokens: 9, output_tokens: 4 } })
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(init.headers['x-api-key']).toBe('k')
    expect(JSON.parse(init.body)).toEqual({
      model: 'claude-opus-4-6',
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      system: 'SYS',
      messages: [{ role: 'user', content: 'USER: hi' }],
    })
  })

  it('throws on a non-2xx response and on a response with no text', async () => {
    const failing = vi.fn(async () => ({ ok: false, status: 529, text: async () => 'overloaded' }))
    await expect(requestSummary({ apiKey: 'k', systemPrompt: 's', transcript: 't', fetchImpl: failing })).rejects.toThrow(
      /Anthropic API error 529: overloaded/,
    )
    const empty = vi.fn(async () => ok({ content: [], stop_reason: 'max_tokens' }))
    await expect(requestSummary({ apiKey: 'k', systemPrompt: 's', transcript: 't', fetchImpl: empty })).rejects.toThrow(
      /no text content \(stop_reason: max_tokens\)/,
    )
  })
})

describe('buildInsertGenerationSql', () => {
  const SESSION = '11111111-2222-4333-8444-555555555555'
  const VERSION = '0123456789abcdef'
  const row = (ordinal, extra = {}) => ({
    ordinal,
    type: 'deposit',
    body: `body ${ordinal} with 'quotes' and $dollars$`,
    provenance: null,
    embedding: Array.from({ length: EMBEDDING_DIMS }, () => 0.5),
    ...extra,
  })

  it('is one call to insert_voice_session_deposits — the function is the transaction', () => {
    const sql = buildInsertGenerationSql({
      sessionId: SESSION,
      rows: [row(1), row(2, { type: 'open_edge' })],
      model: SUMMARY_MODEL,
      promptVersion: VERSION,
      regenerate: false,
    })
    expect(sql.match(/insert_voice_session_deposits\(/g)).toHaveLength(1)
    expect(sql).not.toMatch(/BEGIN|COMMIT|INSERT INTO|UPDATE /)
    expect(sql).toContain(`'${SESSION}'::uuid`)
    expect(sql).toContain(`'${VERSION}'`)
    expect(sql).toContain(`$wvdep$${SUMMARY_MODEL}$wvdep$`)
    expect(sql).toMatch(/\n {2}false\n\)::text, 'skipped'\) AS result;$/)

    const payload = JSON.parse(sql.match(/\$wvdep\$(\[.*?\])\$wvdep\$::jsonb/s)[1])
    expect(payload.map((r) => [r.ordinal, r.type, r.embedding.length])).toEqual([
      [1, 'deposit', EMBEDDING_DIMS],
      [2, 'open_edge', EMBEDDING_DIMS],
    ])
    expect(payload[0].body).toBe("body 1 with 'quotes' and $dollars$")
  })

  it('passes regenerate through', () => {
    const sql = buildInsertGenerationSql({ sessionId: SESSION, rows: [row(1)], model: 'm', promptVersion: VERSION, regenerate: true })
    expect(sql).toMatch(/\n {2}true\n\)::text/)
  })

  it('refuses a row without a full embedding (generate → embed → insert)', () => {
    expect(() =>
      buildInsertGenerationSql({ sessionId: SESSION, rows: [row(1, { embedding: [0.1] })], model: 'm', promptVersion: VERSION }),
    ).toThrow(/ordinal 1 has no 3072-dim embedding/)
    expect(() => buildInsertGenerationSql({ sessionId: SESSION, rows: [], model: 'm', promptVersion: VERSION })).toThrow(/no rows/)
  })

  it('refuses a bad session id, a bad prompt version and a dollar-quote collision', () => {
    expect(() => buildInsertGenerationSql({ sessionId: 'nope', rows: [row(1)], model: 'm', promptVersion: VERSION })).toThrow(/not a uuid/)
    expect(() => buildInsertGenerationSql({ sessionId: SESSION, rows: [row(1)], model: 'm', promptVersion: 'short' })).toThrow(/16-hex/)
    expect(() =>
      buildInsertGenerationSql({ sessionId: SESSION, rows: [row(1, { body: 'x $wvdep$ y' })], model: 'm', promptVersion: VERSION }),
    ).toThrow(/dollar-quote tag/)
  })
})

describe('parseWrittenGeneration', () => {
  it('reads the generation from psql output', () => {
    expect(parseWrittenGeneration('         result         \n------------------------\n written_generation=3\n(1 row)\n')).toBe(3)
  })

  it('returns null when the function skipped', () => {
    expect(parseWrittenGeneration(' result \n---\n written_generation=skipped\n(1 row)\n')).toBeNull()
  })

  it('fails loud when the result line is missing', () => {
    expect(() => parseWrittenGeneration('(0 rows)')).toThrow(/could not read written_generation/)
  })
})
