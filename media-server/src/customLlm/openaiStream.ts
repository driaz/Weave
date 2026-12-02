// Anthropic Messages SSE → OpenAI chat.completion.chunk SSE.

export interface StreamMeta {
  id: string
  model: string
  created: number
}

/** Filled in as the stream is read; the route logs it when the turn ends. */
export interface StreamSummary {
  usage: Record<string, unknown>
  stopReason: string | null
  textChars: number
}

export interface StreamMarks {
  /** First content delta of any type (thinking or text). */
  onFirstDelta?: (deltaType: string | null) => void
  /** First text delta: the first token ElevenLabs can speak. */
  onFirstText?: () => void
}

export const SSE_DONE = 'data: [DONE]\n\n'

export function chunk(meta: StreamMeta, delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
}

export function toFinishReason(stopReason: string | null): string {
  if (stopReason === 'max_tokens') return 'length'
  if (stopReason === 'refusal') return 'content_filter'
  return 'stop'
}

interface AnthropicEvent {
  type?: string
  delta?: { type?: string; text?: unknown; stop_reason?: unknown }
  message?: { usage?: Record<string, unknown> }
  usage?: Record<string, unknown>
  error?: { message?: unknown }
}

function parseEvent(raw: string): AnthropicEvent | null {
  let data = ''
  for (const line of raw.split('\n')) {
    if (line.startsWith('data:')) data = line.slice(5).trimStart()
  }
  if (!data) return null
  try {
    return JSON.parse(data) as AnthropicEvent
  } catch {
    return null
  }
}

/**
 * Yields OpenAI SSE frames for one Anthropic stream: a role chunk, one chunk
 * per text delta, a finish chunk, then [DONE]. Thinking deltas are dropped.
 * Throws on an Anthropic `error` event or a stream that ends without
 * message_stop; the caller decides how to close the response.
 */
export async function* translateStream(
  body: ReadableStream<Uint8Array>,
  meta: StreamMeta,
  summary: StreamSummary,
  marks: StreamMarks = {},
): AsyncGenerator<string, void, undefined> {
  yield chunk(meta, { role: 'assistant', content: '' })

  const decoder = new TextDecoder()
  let buffer = ''
  let sawFirstDelta = false
  let sawStop = false

  function* handle(raw: string): Generator<string> {
    const event = parseEvent(raw)
    if (!event) return
    if (event.type === 'content_block_delta') {
      if (!sawFirstDelta) {
        sawFirstDelta = true
        marks.onFirstDelta?.(event.delta?.type ?? null)
      }
      const text = event.delta?.text
      if (event.delta?.type === 'text_delta' && typeof text === 'string' && text.length > 0) {
        if (summary.textChars === 0) marks.onFirstText?.()
        summary.textChars += text.length
        yield chunk(meta, { content: text })
      }
    } else if (event.type === 'message_start') {
      summary.usage = { ...summary.usage, ...event.message?.usage }
    } else if (event.type === 'message_delta') {
      summary.usage = { ...summary.usage, ...event.usage }
      if (typeof event.delta?.stop_reason === 'string') summary.stopReason = event.delta.stop_reason
    } else if (event.type === 'message_stop') {
      sawStop = true
    } else if (event.type === 'error') {
      const detail = event.error?.message
      throw new Error(`Anthropic stream error: ${typeof detail === 'string' ? detail : 'unknown'}`)
    }
  }

  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true })
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) yield* handle(part)
  }
  if (buffer.trim()) yield* handle(buffer)
  if (!sawStop) throw new Error('Anthropic stream ended without message_stop')

  yield chunk(meta, {}, toFinishReason(summary.stopReason))
  yield SSE_DONE
}
