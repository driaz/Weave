// The stage-2 Messages REST call, shared by both functions.
//
// The reply is streamed. A Fable 5.2 call thinks before it answers and can run
// for minutes; a non-streaming fetch gets no bytes until the whole reply is
// ready and dies at Node's 300 s header timeout.

import { STAGE2_MODEL } from './models.mjs'

export const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages'
export const ANTHROPIC_VERSION = '2023-06-01'

const RETRY_DELAYS_MS = [2_000, 8_000]
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529])
const RETRYABLE_STREAM_ERRORS = new Set(['overloaded_error', 'api_error', 'rate_limit_error'])

export type ClaudeUsage = { input_tokens: number; output_tokens: number }

export type ClaudeResult =
  | { text: string; error: null; usage?: ClaudeUsage }
  | { text: null; error: string; retryable?: boolean }

type StreamEvent = {
  type?: string
  message?: { usage?: Partial<ClaudeUsage> }
  delta?: { type?: string; text?: string; stop_reason?: string; stop_details?: { category?: string | null } }
  usage?: Partial<ClaudeUsage>
  error?: { type?: string; message?: string }
}

/**
 * Reads a Messages event stream into a result. The reply is the text blocks
 * only: on a model that thinks, the first content block is a thinking block.
 */
export function readMessageStream(body: string): ClaudeResult {
  let text = ''
  let stopReason: string | undefined
  let refusalCategory: string | null | undefined
  const usage: ClaudeUsage = { input_tokens: 0, output_tokens: 0 }

  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue
    let event: StreamEvent
    try {
      event = JSON.parse(line.slice(5)) as StreamEvent
    } catch {
      continue
    }
    if (event.type === 'message_start') {
      usage.input_tokens = event.message?.usage?.input_tokens ?? 0
      usage.output_tokens = event.message?.usage?.output_tokens ?? 0
    } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      text += event.delta.text ?? ''
    } else if (event.type === 'message_delta') {
      stopReason = event.delta?.stop_reason ?? stopReason
      refusalCategory = event.delta?.stop_details?.category
      // Cumulative, and includes the thinking tokens.
      usage.output_tokens = event.usage?.output_tokens ?? usage.output_tokens
    } else if (event.type === 'error') {
      const type = event.error?.type ?? 'error'
      return { text: null, error: `Stream error ${type}: ${event.error?.message ?? ''}`.trim(), retryable: RETRYABLE_STREAM_ERRORS.has(type) }
    }
  }

  if (!stopReason) return { text: null, error: 'Stream ended before the reply finished', retryable: true }
  if (stopReason === 'refusal') {
    return { text: null, error: `Model declined the request (stop_reason refusal${refusalCategory ? `, ${refusalCategory}` : ''})`, retryable: false }
  }
  if (stopReason === 'max_tokens') {
    return { text: null, error: `Hit max_tokens after ${usage.output_tokens} output tokens, reply incomplete`, retryable: false }
  }
  if (!text.trim()) return { text: null, error: `No text in the reply (stop_reason ${stopReason})`, retryable: false }
  return { text: text.trim(), error: null, usage }
}

type CallOptions = { model?: string; maxTokens: number; signal?: AbortSignal }

async function attempt(apiKey: string, systemPrompt: string, userPrompt: string, options: CallOptions): Promise<ClaudeResult> {
  try {
    const response = await fetch(CLAUDE_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: options.model ?? STAGE2_MODEL,
        max_tokens: options.maxTokens,
        stream: true,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
      signal: options.signal,
    })

    if (!response.ok) {
      const body = await response.text()
      return { text: null, error: `HTTP ${response.status}: ${body.slice(0, 200)}`, retryable: RETRYABLE_STATUS.has(response.status) }
    }
    return readMessageStream(await response.text())
  } catch (err) {
    if (options.signal?.aborted) return { text: null, error: 'Deadline reached before the reply finished', retryable: false }
    return { text: null, error: `Fetch error: ${err instanceof Error ? err.message : String(err)}`, retryable: true }
  }
}

/** One call, retried twice on overload, rate limit, server and network errors. Never retried past `signal`. */
export async function callClaude(apiKey: string, systemPrompt: string, userPrompt: string, options: CallOptions): Promise<ClaudeResult> {
  let result = await attempt(apiKey, systemPrompt, userPrompt, options)
  for (const delay of RETRY_DELAYS_MS) {
    if (result.text !== null || !result.retryable || options.signal?.aborted) break
    console.warn(`[Claude] ${result.error}; retrying in ${delay} ms`)
    await new Promise((resolve) => setTimeout(resolve, delay))
    result = await attempt(apiKey, systemPrompt, userPrompt, options)
  }
  return result
}

export function sumUsage(usages: (ClaudeUsage | undefined)[]): ClaudeUsage {
  const total = { input_tokens: 0, output_tokens: 0 }
  for (const u of usages) {
    total.input_tokens += u?.input_tokens ?? 0
    total.output_tokens += u?.output_tokens ?? 0
  }
  return total
}
