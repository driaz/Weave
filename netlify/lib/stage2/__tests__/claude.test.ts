// The stage-2 Claude call: reading the event stream, and the retry and deadline
// behaviour around it. fetch is stubbed, so this runs without network.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { callClaude, readMessageStream, sumUsage } from '../claude'
import { STAGE2_MODEL } from '../models.mjs'

function sse(events: Record<string, unknown>[]): string {
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n`).join('\n')
}

const START = { type: 'message_start', message: { usage: { input_tokens: 1200, output_tokens: 1 } } }
function stop(stop_reason: string, output_tokens: number, stop_details?: Record<string, unknown>) {
  return { type: 'message_delta', delta: { stop_reason, ...(stop_details ? { stop_details } : {}) }, usage: { output_tokens } }
}
const textDelta = (text: string) => ({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } })

// What a thinking model sends: a thinking block first, then the text block.
const THINKING_REPLY = sse([
  START,
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private reasoning' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'ping' },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  textDelta('  Each piece puts '),
  textDelta('a figure outside.\n'),
  { type: 'content_block_stop', index: 1 },
  stop('end_turn', 3400),
  { type: 'message_stop' },
])

describe('readMessageStream', () => {
  it('returns the text blocks only, with usage that includes thinking tokens', () => {
    expect(readMessageStream(THINKING_REPLY)).toEqual({
      text: 'Each piece puts a figure outside.',
      error: null,
      usage: { input_tokens: 1200, output_tokens: 3400 },
    })
  })

  it('reads a reply with no thinking block (Opus 4.7, Sonnet 4.6)', () => {
    const body = sse([START, textDelta('A short title'), stop('end_turn', 6), { type: 'message_stop' }])
    expect(readMessageStream(body)).toMatchObject({ text: 'A short title', error: null })
  })

  it('reports a refusal as an error, not as content', () => {
    const body = sse([START, textDelta('I cannot'), stop('refusal', 40, { type: 'refusal', category: 'cyber' })])
    expect(readMessageStream(body)).toEqual({ text: null, error: 'Model declined the request (stop_reason refusal, cyber)', retryable: false })
  })

  it('reports max_tokens as an error rather than returning a cut-off reply', () => {
    const body = sse([START, textDelta('Half a sent'), stop('max_tokens', 32000)])
    expect(readMessageStream(body)).toEqual({ text: null, error: 'Hit max_tokens after 32000 output tokens, reply incomplete', retryable: false })
  })

  it('reports a reply that was all thinking and no text', () => {
    const body = sse([START, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'x' } }, stop('end_turn', 900)])
    expect(readMessageStream(body)).toEqual({ text: null, error: 'No text in the reply (stop_reason end_turn)', retryable: false })
  })

  it('marks an overload sent mid-stream as retryable', () => {
    const body = sse([START, textDelta('Each'), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }])
    expect(readMessageStream(body)).toEqual({ text: null, error: 'Stream error overloaded_error: Overloaded', retryable: true })
  })

  it('marks a stream that stops without a stop_reason as retryable', () => {
    expect(readMessageStream(sse([START, textDelta('Each piece')]))).toEqual({
      text: null,
      error: 'Stream ended before the reply finished',
      retryable: true,
    })
  })
})

describe('callClaude', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const ok = () => new Response(THINKING_REPLY, { status: 200 })
  const call = (signal?: AbortSignal) => callClaude('key', 'system', 'user', { maxTokens: 32000, signal })

  it('streams the request, on the stage-2 model unless told otherwise, with no thinking or sampling parameters', async () => {
    fetchMock.mockResolvedValueOnce(ok())
    const result = await call()
    expect(result).toMatchObject({ text: 'Each piece puts a figure outside.', error: null })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string)
    expect(body).toEqual({
      model: STAGE2_MODEL,
      max_tokens: 32000,
      stream: true,
      system: 'system',
      messages: [{ role: 'user', content: 'user' }],
    })
  })

  it('retries an overloaded response and returns the later success', async () => {
    fetchMock.mockResolvedValueOnce(new Response('overloaded', { status: 529 })).mockResolvedValueOnce(ok())
    const pending = call()
    await vi.runAllTimersAsync()
    expect(await pending).toMatchObject({ error: null })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('gives up after three attempts', async () => {
    fetchMock.mockImplementation(async () => new Response('overloaded', { status: 529 }))
    const pending = call()
    await vi.runAllTimersAsync()
    expect(await pending).toEqual({ text: null, error: 'HTTP 529: overloaded', retryable: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('does not retry a request the API rejects', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"type":"invalid_request_error"}}', { status: 400 }))
    const result = await call()
    expect(result).toMatchObject({ text: null, retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reports the deadline, without a retry, when the signal aborts the call', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementationOnce(async () => {
      controller.abort()
      throw new DOMException('The operation was aborted', 'AbortError')
    })
    expect(await call(controller.signal)).toEqual({ text: null, error: 'Deadline reached before the reply finished', retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('sumUsage', () => {
  it('adds the calls that returned usage and skips the ones that failed', () => {
    expect(sumUsage([{ input_tokens: 10, output_tokens: 5 }, undefined, { input_tokens: 1, output_tokens: 2 }])).toEqual({
      input_tokens: 11,
      output_tokens: 7,
    })
  })
})
