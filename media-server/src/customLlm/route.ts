import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { keysMatch, withTimeout } from '../agentRecall.js'
import { SSE_DONE, chunk, translateStream, type StreamSummary } from './openaiStream.js'
import {
  EMPTY_MEMORY,
  NODE_K,
  blendQueryVectors,
  planTurn,
  rankDeposits,
  type DepositRow,
  type NodeRow,
  type TurnMemory,
} from './retrieval.js'

// Spike: an OpenAI-compatible chat-completions endpoint for an ElevenLabs
// Agents custom LLM. ElevenLabs owns STT, turn detection, barge-in and TTS;
// this route owns the Weave turn: working-memory retrieval, the prompt, and
// the Opus stream. The existing voice path does not call it.

// Mirror MODEL / MAX_TOKENS and the request shape in
// src/services/voice/conversationOrchestrator.ts (customLlm.test.ts fails if
// the model drifts).
export const CUSTOM_LLM_MODEL = 'claude-opus-5-5'
export const CUSTOM_LLM_MAX_TOKENS = 4096
export const CUSTOM_LLM_RETRIEVAL_TIMEOUT_MS = 2000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** role.txt's convention for a conversation the assistant opens. */
const OPENING_TRIGGER = 'Begin.'

export interface VoicePrompts {
  role: string
  cadenceOpening: string
  cadenceFollowup: string
}

export interface MemoryStore {
  get: (key: string) => TurnMemory | undefined
  set: (key: string, memory: TurnMemory) => void
}

export interface CustomLlmDeps {
  /**
   * `fast` = '1' asks for Opus fast mode (same model, faster output, premium price).
   * `promptCache` = '1' moves the working-memory block behind the history so the history caches.
   */
  getEnv: () => { enabled?: string; key?: string; boardId?: string; fast?: string; promptCache?: string }
  /** Null when the prompt files could not be read: the route answers 503. */
  prompts: VoicePrompts | null
  embedQuery: (text: string, signal: AbortSignal) => Promise<number[]>
  matchNodes: (
    args: { queryVector: number[]; boardId: string; cap: number },
    signal: AbortSignal,
  ) => Promise<NodeRow[]>
  /** The board owner's deposit corpus. Expected to cache; throws on a read error. */
  loadDeposits: (boardId: string, signal: AbortSignal) => Promise<DepositRow[]>
  /** POST one Messages request (stream: true) and return the raw response. */
  callAnthropic: (body: Record<string, unknown>, signal: AbortSignal) => Promise<Response>
  memory: MemoryStore
  retrievalTimeoutMs?: number
}

interface TurnMessage {
  role: 'user' | 'assistant'
  content: string
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part: unknown) => {
      const p = part as { type?: unknown; text?: unknown }
      return p?.type === 'text' && typeof p.text === 'string' ? p.text : ''
    })
    .join('')
}

/** Split an OpenAI `messages` array into the agent's system text and the user/assistant history. */
export function readMessages(raw: unknown): { sessionContext: string; history: TurnMessage[] } {
  const system: string[] = []
  const history: TurnMessage[] = []
  for (const m of Array.isArray(raw) ? raw : []) {
    const { role, content } = (m ?? {}) as { role?: unknown; content?: unknown }
    const text = textOf(content).trim()
    if (!text) continue
    if (role === 'system' || role === 'developer') system.push(text)
    else if (role === 'user' || role === 'assistant') history.push({ role, content: text })
  }
  if (history[0]?.role !== 'user') history.unshift({ role: 'user', content: OPENING_TRIGGER })
  return { sessionContext: system.join('\n\n'), history }
}

/**
 * Memory is keyed by the user utterances so far, so a turn finds what the
 * turns before it surfaced without ElevenLabs sending a conversation id.
 */
export function memoryKey(boardId: string, userTexts: string[]): string {
  return createHash('sha256').update(JSON.stringify([boardId, ...userTexts])).digest('hex')
}

/**
 * Stable part first (role, then cadence + the agent's own system prompt),
 * each with a cache breakpoint; the per-turn working-memory block last and
 * unmarked. Same layout as toSystemParam in conversationOrchestrator.ts.
 */
export function buildSystem(
  prompts: VoicePrompts,
  opts: { opening: boolean; sessionContext: string; volatile: string },
): Record<string, unknown>[] {
  const cadence = opts.opening ? prompts.cadenceOpening : prompts.cadenceFollowup
  const stable = opts.sessionContext ? `${cadence}\n\n---\n\nSESSION CONTEXT\n\n${opts.sessionContext}` : cadence
  const system: Record<string, unknown>[] = [
    { type: 'text', text: `${prompts.role}\n\n---\n\n`, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: stable, cache_control: { type: 'ephemeral' } },
  ]
  if (opts.volatile) system.push({ type: 'text', text: opts.volatile })
  return system
}

const EPHEMERAL = { type: 'ephemeral' }

/**
 * The cache-friendly layout (CUSTOM_LLM_PROMPT_CACHE=1). A cache hit needs
 * the request to be byte-identical from its start, and in buildSystem's
 * layout the working-memory block changes every turn ahead of the history,
 * so the history never caches. Here the order is: stable system blocks →
 * history up to the previous turn (breakpoint on its last message) →
 * working-memory block → latest user message. The block rides in the latest
 * user turn because nothing but a user turn can follow an assistant message.
 * Every message is sent as a text block so a turn renders the same whether
 * or not it carries the breakpoint.
 */
export function buildCachedPrompt(
  prompts: VoicePrompts,
  opts: { opening: boolean; sessionContext: string; volatile: string; history: TurnMessage[] },
): { system: Record<string, unknown>[]; messages: Record<string, unknown>[] } {
  const system = buildSystem(prompts, { ...opts, volatile: '' })
  const lastPrior = opts.history.length - 2
  const messages = opts.history.map((m, i) => {
    const block: Record<string, unknown> = { type: 'text', text: m.content }
    if (i === lastPrior) block.cache_control = EPHEMERAL
    const memory = i === opts.history.length - 1 ? opts.volatile.trim() : ''
    return { role: m.role, content: memory ? [{ type: 'text', text: memory }, block] : [block] }
  })
  return { system, messages }
}

/**
 * POST /v1/chat/completions. 404 unless CUSTOM_LLM_ENABLED=1; 401 without the
 * shared secret in X-Weave-LLM-Key or as a bearer token.
 */
export function registerCustomLlmRoute(app: FastifyInstance, deps: CustomLlmDeps): void {
  app.post('/v1/chat/completions', async (req, reply) => {
    const receivedAt = Date.now()
    const env = deps.getEnv()
    if (env.enabled !== '1') return reply.code(404).send({ error: 'not found' })

    const headerVal = req.headers['x-weave-llm-key']
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined
    const given = (Array.isArray(headerVal) ? headerVal[0] : headerVal) ?? bearer
    if (!env.key || !given || !keysMatch(given, env.key)) {
      return reply.code(401).send({ error: 'unauthorized' })
    }
    if (!env.boardId || !UUID_RE.test(env.boardId)) {
      return reply.code(500).send({ error: 'CUSTOM_LLM_BOARD_ID not configured' })
    }
    if (!deps.prompts) return reply.code(503).send({ error: 'voice prompts unavailable' })
    const boardId = env.boardId
    const prompts = deps.prompts

    const { sessionContext, history } = readMessages((req.body as { messages?: unknown } | null)?.messages)
    if (history[history.length - 1]?.role !== 'user') {
      return reply.code(400).send({ error: 'the last message must be a user message' })
    }
    // The synthetic opener is not something the user said: it is never a query.
    const userTexts = history.filter((m) => m.role === 'user' && m.content !== OPENING_TRIGGER).map((m) => m.content)
    const latest = history[history.length - 1]?.content === OPENING_TRIGGER ? undefined : userTexts[userTexts.length - 1]

    // Abort retrieval and the Opus stream when ElevenLabs hangs up (barge-in).
    const abort = new AbortController()
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) abort.abort()
    })

    // --- retrieval ---------------------------------------------------------
    const prior = deps.memory.get(memoryKey(boardId, userTexts.slice(0, -1))) ?? EMPTY_MEMORY
    const timeoutMs = deps.retrievalTimeoutMs ?? CUSTOM_LLM_RETRIEVAL_TIMEOUT_MS
    const failures: string[] = []
    let userVector: number[] | null = null
    let nodeRows: NodeRow[] = []
    let deposits: DepositRow[] = []
    let embedMs: number | null = null
    if (latest) {
      const bounded = <T>(name: string, fallback: T, fn: (signal: AbortSignal) => Promise<T>): Promise<T> =>
        withTimeout(timeoutMs, (signal) => fn(AbortSignal.any([signal, abort.signal]))).catch((err: unknown) => {
          failures.push(`${name}: ${err instanceof Error ? err.message || err.constructor.name : String(err)}`)
          return fallback
        })
      // The deposit corpus does not depend on the embedding; start both at once.
      const corpus = bounded('deposits', [] as DepositRow[], (signal) => deps.loadDeposits(boardId, signal))
      userVector = await bounded('embed', null as number[] | null, (signal) => deps.embedQuery(latest, signal))
      embedMs = Date.now() - receivedAt
      if (userVector) {
        const queryVector = blendQueryVectors(userVector, prior.lastUserVector)
        nodeRows = await bounded('nodes', [] as NodeRow[], (signal) =>
          deps.matchNodes({ queryVector, boardId, cap: NODE_K }, signal),
        )
        deposits = rankDeposits(await corpus, queryVector)
      }
    }
    const plan = planTurn(prior, nodeRows, deposits, userVector)
    if (latest) deps.memory.set(memoryKey(boardId, userTexts), plan.next)
    const retrievalMs = Date.now() - receivedAt
    if (abort.signal.aborted) return reply

    // --- Opus --------------------------------------------------------------
    const opening = !history.some((m) => m.role === 'assistant')
    const promptCache = env.promptCache === '1'
    const request = {
      model: CUSTOM_LLM_MODEL,
      max_tokens: CUSTOM_LLM_MAX_TOKENS,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      ...(promptCache
        ? buildCachedPrompt(prompts, { opening, sessionContext, volatile: plan.volatile, history })
        : { system: buildSystem(prompts, { opening, sessionContext, volatile: plan.volatile }), messages: history }),
      stream: true,
    }
    let fast = env.fast === '1'
    let upstream: Response
    let sentAt = Date.now()
    try {
      upstream = await deps.callAnthropic(fast ? { ...request, speed: 'fast' } : request, abort.signal)
      // Fast mode has its own rate limit: on a 429, answer at standard speed.
      if (fast && upstream.status === 429) {
        fast = false
        sentAt = Date.now()
        upstream = await deps.callAnthropic(request, abort.signal)
      }
    } catch (err) {
      if (abort.signal.aborted) return reply
      req.log.error({ event: 'custom_llm.error', phase: 'anthropic.fetch', err: String(err) }, 'custom_llm.error')
      return reply.code(502).send({ error: 'upstream request failed' })
    }
    if (!upstream.ok || !upstream.body) {
      const detail = (await upstream.text().catch(() => '')).slice(0, 500)
      req.log.error({ event: 'custom_llm.error', phase: 'anthropic.status', status: upstream.status, detail }, 'custom_llm.error')
      return reply.code(502).send({ error: 'upstream request failed' })
    }

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const meta = { id: `chatcmpl-${randomUUID()}`, model: CUSTOM_LLM_MODEL, created: Math.floor(receivedAt / 1000) }
    const summary: StreamSummary = { usage: {}, stopReason: null, textChars: 0 }
    let firstDeltaMs: number | null = null
    let firstDeltaType: string | null = null
    let firstTokenMs: number | null = null
    let opusFirstDeltaMs: number | null = null
    let opusFirstTextMs: number | null = null
    let outcome: 'completed' | 'client_disconnected' | 'error' = 'completed'
    let streamError: string | undefined
    try {
      const frames = translateStream(upstream.body, meta, summary, {
        onFirstDelta: (type) => {
          firstDeltaMs = Date.now() - receivedAt
          opusFirstDeltaMs = Date.now() - sentAt
          firstDeltaType = type
        },
        onFirstText: () => {
          firstTokenMs = Date.now() - receivedAt
          opusFirstTextMs = Date.now() - sentAt
        },
      })
      for await (const frame of frames) reply.raw.write(frame)
    } catch (err) {
      outcome = abort.signal.aborted ? 'client_disconnected' : 'error'
      streamError = String(err)
      // Close the OpenAI stream cleanly so the agent does not wait on a dead turn.
      if (outcome === 'error') reply.raw.write(chunk(meta, {}, 'stop') + SSE_DONE)
    }
    reply.raw.end()

    // Milliseconds from request received. firstTokenMs is the first text
    // delta; firstDeltaMs can be earlier when thinking precedes the text.
    // The opus* pair is measured from the Anthropic request being sent, so it
    // leaves retrieval out: that is the part prompt caching can move.
    const tokens = (field: string) => (typeof summary.usage[field] === 'number' ? (summary.usage[field] as number) : 0)
    const cacheCreationInputTokens = tokens('cache_creation_input_tokens')
    const cacheReadInputTokens = tokens('cache_read_input_tokens')
    req.log[outcome === 'error' ? 'error' : 'info'](
      {
        event: 'custom_llm.turn',
        outcome,
        fast,
        promptCache,
        boardId,
        turn: userTexts.length,
        opening,
        embedMs,
        retrievalMs,
        firstDeltaMs,
        firstDeltaType,
        firstTokenMs,
        opusFirstDeltaMs,
        opusFirstTextMs,
        streamEndMs: Date.now() - receivedAt,
        // Total prompt size: Anthropic's input_tokens counts only the uncached part.
        inputTokens: tokens('input_tokens') + cacheCreationInputTokens + cacheReadInputTokens,
        cacheCreationInputTokens,
        cacheReadInputTokens,
        retrievalFailures: failures,
        ...plan.counts,
        textChars: summary.textChars,
        stopReason: summary.stopReason,
        usage: summary.usage,
        streamError,
      },
      'custom_llm.turn',
    )
    return reply
  })
}
