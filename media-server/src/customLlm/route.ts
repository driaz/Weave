import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { keysMatch, withTimeout } from '../agentRecall.js'
import { SSE_DONE, chunk, translateStream, type StreamSummary } from './openaiStream.js'
import {
  DEPOSIT_K,
  EMPTY_MEMORY,
  NODE_K,
  blendQueryVectors,
  crossBoardK,
  maxCosine,
  planTurn,
  rankCrossBoard,
  rankDeposits,
  type CrossBoardRow,
  type DepositRow,
  type NodeRow,
  type TurnMemory,
  type UserNodeRow,
} from './retrieval.js'
import { buildStableBlock, type SessionContext } from './sessionContext.js'
import { readSessionToken, sessionSecretUsable, type SessionClaims } from './sessionToken.js'
import type { SessionRecorder } from '../agentSessions/sessionLog.js'
import { pipelineIsAgents } from '../voicePipeline.js'

// An OpenAI-compatible chat-completions endpoint for an ElevenLabs Agents
// custom LLM. ElevenLabs owns STT, turn detection, barge-in and TTS; this
// route owns the Weave turn: working-memory retrieval, the prompt, and the
// Opus stream. Which user, board and anchor edge a call is about comes from
// the Weave session token on every request (sessionToken.ts), never from the
// request's own say-so. The existing voice path does not call it.

// Mirror MODEL / MAX_TOKENS and the request shape in
// src/services/voice/conversationOrchestrator.ts (customLlm.test.ts fails if
// the model drifts).
export const CUSTOM_LLM_MODEL = 'claude-opus-5-5'
export const CUSTOM_LLM_MAX_TOKENS = 4096
export const CUSTOM_LLM_RETRIEVAL_TIMEOUT_MS = 2000
/** The edge's context is the prompt: without it the request is refused, so it gets longer than a retrieval band. */
export const CUSTOM_LLM_CONTEXT_TIMEOUT_MS = 5000
/** Test T1: the value the test call gives the `{{weave_probe}}` variable in the agent's system prompt. */
export const T1_PROBE_VALUE = 'weave-probe-ok'
/** The request header the agent binds to ElevenLabs' `system__conversation_id`. */
export const CONVERSATION_HEADER = 'x-el-conversation'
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

/**
 * Working memory that every machine reaches (migration 046). A row belongs
 * to a session and to the same key as MemoryStore; `userTurn` is how many
 * user utterances it covers. Each method rejects on a failure.
 */
export interface SharedMemoryStore {
  get: (sessionId: string, key: string, signal: AbortSignal) => Promise<TurnMemory | null>
  put: (row: { sessionId: string; key: string; userTurn: number; memory: TurnMemory }) => Promise<void>
  /** Delete the session's rows that cover fewer than `beforeTurn` user utterances. */
  prune: (sessionId: string, beforeTurn: number) => Promise<void>
}

export interface CustomLlmDeps {
  /**
   * `pipeline` is the voice switch (VOICE_PIPELINE): the route answers 404 unless it is 'agents'.
   * `fast` = '1' asks for Opus fast mode (same model, faster output, premium price).
   * `promptCache` = '1' moves the working-memory block behind the history so the history caches.
   * `crossBoardK` (CROSS_BOARD_NODE_K) is how many cards of the user's other boards a turn may surface: unset is CROSS_BOARD_K, '0' turns the band off.
   */
  getEnv: () => { pipeline?: string; key?: string; sessionSecret?: string; fast?: string; promptCache?: string; crossBoardK?: string }
  /** Null when the prompt files could not be read: the route answers 503. */
  prompts: VoicePrompts | null
  embedQuery: (text: string, signal: AbortSignal) => Promise<number[]>
  matchNodes: (
    args: { queryVector: number[]; boardId: string; cap: number; excludedNodeIds: string[]; liveNodeIds: string[] | null },
    signal: AbortSignal,
  ) => Promise<NodeRow[]>
  /** The anchor edge's context for the token's session. Expected to cache per session; throws on a read error. */
  loadContext: (claims: SessionClaims) => Promise<SessionContext>
  /** The deposit corpus of the token's user. Expected to cache per session; throws on a read error. */
  loadDeposits: (claims: SessionClaims) => Promise<DepositRow[]>
  /**
   * The embedded cards of the token's user on all of their boards, for the
   * cross-board band. Expected to cache per session; throws on a read error.
   * Without it the band is off.
   */
  loadNodes?: (claims: SessionClaims) => Promise<UserNodeRow[]>
  /** POST one Messages request (stream: true) and return the raw response. */
  callAnthropic: (body: Record<string, unknown>, signal: AbortSignal) => Promise<Response>
  /** This process's own memory: what a turn falls back to when the shared store has nothing or fails. */
  memory: MemoryStore
  /** Read first when present. Without it the route runs on `memory` alone. */
  sharedMemory?: SharedMemoryStore
  /** Called on each request of a real call, so the database path stays warm between turns (keepWarm.ts). */
  keepWarm?: () => void
  /**
   * The session row's own record of the call (migration 047): each turn's
   * timings and errors in processing_log, and the conversation id. Its
   * methods return at once and never throw; no turn waits on them.
   */
  records?: SessionRecorder
  retrievalTimeoutMs?: number
  contextTimeoutMs?: number
}

type PromptContext = Pick<SessionContext, 'connectionContext' | 'nodeContent' | 'recentThinking'>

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
 * turns before it surfaced. `scope` is the voice session id: the opener
 * writes under the empty utterance list, which two calls would otherwise share.
 * ElevenLabs restarts a turn's request as the user keeps talking; each restart
 * has its own utterance text and so its own key, and the next turn reads the
 * one whose text matches its history. A cancelled request cannot touch that.
 */
export function memoryKey(scope: string, userTexts: string[]): string {
  return createHash('sha256').update(JSON.stringify([scope, ...userTexts])).digest('hex')
}

/**
 * Stable part first (role, then cadence through NODE CONTENT), each with a
 * cache breakpoint; the per-turn working-memory block last and unmarked. Same
 * layout as toSystemParam in conversationOrchestrator.ts, and the same text
 * as the app's buildSystemBlocks: RECENT THINKING is on the opening turn only.
 */
export function buildSystem(
  prompts: VoicePrompts,
  opts: { opening: boolean; context: PromptContext; volatile: string },
): Record<string, unknown>[] {
  const stable = buildStableBlock(opts.opening ? prompts.cadenceOpening : prompts.cadenceFollowup, {
    ...opts.context,
    recentThinking: opts.opening ? opts.context.recentThinking : null,
  })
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
  opts: { opening: boolean; context: PromptContext; volatile: string; history: TurnMessage[] },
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

const roundSimilarity = (value: number): number => Number(value.toFixed(4))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * POST /v1/chat/completions. 404 unless VOICE_PIPELINE=agents (the one voice
 * switch, ../voicePipeline.ts); 401 without the shared secret in
 * X-Weave-LLM-Key or as a bearer token; 401 without a valid Weave session
 * token (the X-Weave-Session header, or `weave_session` in the extra body).
 */
export function registerCustomLlmRoute(app: FastifyInstance, deps: CustomLlmDeps): void {
  app.post('/v1/chat/completions', async (req, reply) => {
    const receivedAt = Date.now()
    const env = deps.getEnv()
    if (!pipelineIsAgents(env.pipeline)) return reply.code(404).send({ error: 'not found' })

    const headerVal = req.headers['x-weave-llm-key']
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined
    const given = (Array.isArray(headerVal) ? headerVal[0] : headerVal) ?? bearer
    if (!env.key || !given || !keysMatch(given, env.key)) {
      return reply.code(401).send({ error: 'unauthorized' })
    }

    const body = isRecord(req.body) ? req.body : {}
    // The agent's own system prompt is no longer part of the Opus prompt: the
    // edge's context is built here from the token's ids.
    const { sessionContext: agentPrompt, history } = readMessages(body.messages)
    // The synthetic opener is not something the user said: it is never a query.
    const userTexts = history.filter((m) => m.role === 'user' && m.content !== OPENING_TRIGGER).map((m) => m.content)
    const opening = !history.some((m) => m.role === 'assistant')
    const session = sessionSecretUsable(env.sessionSecret) ? readSessionToken(req.headers, body, env.sessionSecret) : null

    // Test T1 (docs/reads/elevenlabs-agents-integration.md §1.5): what each
    // request carries, on every request including the ones refused below and
    // the speculative ones ElevenLabs cancels. Names and presence only, never
    // a value.
    req.log.info(
      {
        event: 'custom_llm.request',
        turn: userTexts.length,
        opening,
        messages: history.length,
        bodyKeys: Object.keys(body).sort(),
        extraBodyKeys: isRecord(body.elevenlabs_extra_body) ? Object.keys(body.elevenlabs_extra_body).sort() : null,
        headerNames: Object.keys(req.headers).sort(),
        sessionHeader: req.headers['x-weave-session'] !== undefined,
        conversationHeader: req.headers[CONVERSATION_HEADER] !== undefined,
        probe: agentPrompt.includes(T1_PROBE_VALUE) ? 'resolved' : agentPrompt.includes('weave_probe') ? 'unresolved' : 'absent',
        token: session?.status ?? 'no_secret',
        tokenRoute: session?.route ?? null,
      },
      'custom_llm.request',
    )

    if (!session) return reply.code(500).send({ error: 'VOICE_SESSION_SECRET not configured' })
    if (!session.claims) return reply.code(401).send({ error: 'invalid session token' })
    if (!deps.prompts) return reply.code(503).send({ error: 'voice prompts unavailable' })
    const claims = session.claims
    const boardId = claims.boardId
    const prompts = deps.prompts
    deps.keepWarm?.()
    // One id per request, shared by this request's log line and its processing_log entry.
    const requestId = randomUUID()
    deps.records?.seeConversation(claims.sessionId, req.headers[CONVERSATION_HEADER])
    /** A custom_llm.error line, and the same on the session row. */
    const logError = (detail: Record<string, unknown>) => {
      req.log.error({ event: 'custom_llm.error', ...detail }, 'custom_llm.error')
      deps.records?.log(claims.sessionId, {
        phase: 'custom_llm.error',
        outcome: 'failed',
        detail: { turn: userTexts.length, ...detail },
        correlationId: requestId,
        parentCorrelationId: claims.sessionId,
      })
    }

    if (history[history.length - 1]?.role !== 'user') {
      return reply.code(400).send({ error: 'the last message must be a user message' })
    }
    const latest = history[history.length - 1]?.content === OPENING_TRIGGER ? undefined : userTexts[userTexts.length - 1]
    // The call's first request: nobody has spoken and there is nothing to embed.
    const isOpener = !latest && userTexts.length === 0

    // Abort retrieval and the Opus stream when ElevenLabs hangs up (barge-in).
    const abort = new AbortController()
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) abort.abort()
    })

    let context: SessionContext
    const contextStartedAt = Date.now()
    try {
      context = await withTimeout(deps.contextTimeoutMs ?? CUSTOM_LLM_CONTEXT_TIMEOUT_MS, () => deps.loadContext(claims))
    } catch (err) {
      logError({ phase: 'context', sessionId: claims.sessionId, err: String(err) })
      return reply.code(503).send({ error: 'session context unavailable' })
    }

    // Near zero once the session's context is cached; a machine's first request of a call pays for the load.
    const contextMs = Date.now() - contextStartedAt

    // --- retrieval ---------------------------------------------------------
    const timeoutMs = deps.retrievalTimeoutMs ?? CUSTOM_LLM_RETRIEVAL_TIMEOUT_MS
    const failures: string[] = []
    const bounded = <T>(name: string, fallback: T, fn: (signal: AbortSignal) => Promise<T>): Promise<T> =>
      withTimeout(timeoutMs, (signal) => fn(AbortSignal.any([signal, abort.signal]))).catch((err: unknown) => {
        failures.push(`${name}: ${err instanceof Error ? err.message || err.constructor.name : String(err)}`)
        return fallback
      })
    // The anchor edge's endpoints and neighbours are already on screen; deleted nodes' embeddings are dropped.
    // The RPC caps before the seen filter runs, so the cap is raised by the number
    // of nodes already surfaced: planTurn then keeps NODE_K new ones.
    let nodesMs: number | null = null
    const nodeBand = async (queryVector: number[], seenCount: number) => {
      const startedAt = Date.now()
      const rows = await bounded('nodes', [] as NodeRow[], (signal) =>
        deps.matchNodes(
          { queryVector, boardId, cap: NODE_K + seenCount, excludedNodeIds: context.excludedNodeIds, liveNodeIds: context.liveNodeIds },
          signal,
        ),
      )
      nodesMs = Date.now() - startedAt
      return rows
    }
    // What the turns before this one left. The shared store is read first, so
    // it does not matter which machine served them; this process's own copy
    // covers a miss or a failure there. The opener starts from nothing: its
    // own key is the one a restart of it would read back.
    let memorySource: 'shared' | 'local' | 'none' = 'none'
    let memoryReadMs: number | null = null
    const loadPrior = async (): Promise<TurnMemory> => {
      if (isOpener) return EMPTY_MEMORY
      const priorKey = memoryKey(claims.sessionId, userTexts.slice(0, -1))
      const shared = deps.sharedMemory
      if (shared) {
        const startedAt = Date.now()
        const row = await bounded('memory', null as TurnMemory | null, (signal) => shared.get(claims.sessionId, priorKey, signal))
        memoryReadMs = Date.now() - startedAt
        if (row) {
          memorySource = 'shared'
          return row
        }
      }
      const local = deps.memory.get(priorKey)
      if (local) memorySource = 'local'
      return local ?? EMPTY_MEMORY
    }
    // Started now, awaited beside the embedding: the read costs the turn no extra step.
    const priorLoading = loadPrior()
    let userVector: number[] | null = null
    let queryVector: number[] | null = null
    let nodeRows: NodeRow[] = []
    let deposits: DepositRow[] = []
    let embedMs: number | null = null
    // The cross-board band: cards of the user's other boards, ranked here
    // from a per-call corpus as deposits are. Off without the read or at K = 0.
    const loadNodes = deps.loadNodes
    const crossK = loadNodes ? crossBoardK(env.crossBoardK) : 0
    let crossRows: CrossBoardRow[] = []
    let crossBoardMs: number | null = null
    if (latest) {
      // Neither corpus depends on the embedding; all three start at once.
      const corpus = bounded('deposits', [] as DepositRow[], () => deps.loadDeposits(claims))
      const nodesStartedAt = Date.now()
      let nodesLoadMs = 0
      const nodeCorpus =
        loadNodes && crossK > 0
          ? bounded('crossBoard', [] as UserNodeRow[], () => loadNodes(claims)).finally(() => {
              nodesLoadMs = Date.now() - nodesStartedAt
            })
          : null
      userVector = await bounded('embed', null as number[] | null, (signal) => deps.embedQuery(latest, signal))
      embedMs = Date.now() - receivedAt
      if (userVector) {
        const before = await priorLoading
        queryVector = blendQueryVectors(userVector, before.lastUserVector)
        // seenNodes also holds the cross-board keys, so the RPC may be asked for a few rows more than it needs.
        nodeRows = await nodeBand(queryVector, before.seenNodes.length)
        deposits = rankDeposits(await corpus, queryVector)
        if (nodeCorpus) {
          // Like the deposit corpus: started with the embedding and bounded by
          // the same timeout, so by now it is cached, loaded or given up on.
          const rows = await nodeCorpus
          const rankStartedAt = Date.now()
          crossRows = rankCrossBoard(rows, queryVector, boardId)
          // The wait for the corpus (near zero once the session's is cached) plus the ranking.
          crossBoardMs = nodesLoadMs + (Date.now() - rankStartedAt)
        }
      }
    } else if (isOpener) {
      // The opener leaves the band out but starts the load, so the first turn finds the corpus cached.
      if (loadNodes && crossK > 0) loadNodes(claims).catch(() => {})
      if (context.edgeVector) {
        // The app's opener: the query is the anchor edge's stored embedding, no embed call.
        queryVector = context.edgeVector
        nodeRows = await nodeBand(queryVector, 0)
      }
    }
    const prior = await priorLoading
    const plan = planTurn(prior, nodeRows, deposits, userVector, crossRows, crossK)
    const key = memoryKey(claims.sessionId, userTexts)
    // The shared write is not awaited: the next turn is seconds away. A request
    // ElevenLabs has already cancelled leaves it out. One write at a time, so
    // the opener's second one cannot land before its first.
    let memoryWrite: 'ok' | 'failed' | 'pending' | 'skipped' | undefined
    let writing: Promise<unknown> = Promise.resolve()
    const remember = (memory: TurnMemory) => {
      deps.memory.set(key, memory)
      const shared = deps.sharedMemory
      if (!shared) return
      if (abort.signal.aborted) {
        memoryWrite ??= 'skipped'
        return
      }
      memoryWrite = 'pending'
      const userTurn = userTexts.length
      const failed = (phase: string) => (err: unknown) => logError({ phase, sessionId: claims.sessionId, turn: userTurn, err: String(err) })
      writing = writing
        .then(() => shared.put({ sessionId: claims.sessionId, key, userTurn, memory }))
        .then(
          () => {
            memoryWrite = 'ok'
            // The turn before this one stays: a restart of this turn still reads it.
            if (userTurn >= 2) return shared.prune(claims.sessionId, userTurn - 1).catch(failed('memory.prune'))
          },
          (err: unknown) => {
            memoryWrite = 'failed'
            failed('memory.write')(err)
          },
        )
    }
    if (latest) remember(plan.next)
    else if (isOpener && queryVector) {
      remember(plan.next)
      // As in the app, the opener does not wait for the deposit corpus: deposits
      // only ever surface from the next turn on, so they join its memory behind it.
      const vector = queryVector
      deps.loadDeposits(claims).then(
        (rows) => remember(planTurn(prior, nodeRows, rankDeposits(rows, vector), null).next),
        () => {},
      )
    }
    const retrievalMs = Date.now() - receivedAt
    if (abort.signal.aborted) return reply

    // --- Opus --------------------------------------------------------------
    const promptCache = env.promptCache === '1'
    const request = {
      model: CUSTOM_LLM_MODEL,
      max_tokens: CUSTOM_LLM_MAX_TOKENS,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
      ...(promptCache
        ? buildCachedPrompt(prompts, { opening, context, volatile: plan.volatile, history })
        : { system: buildSystem(prompts, { opening, context, volatile: plan.volatile }), messages: history }),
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
      logError({ phase: 'anthropic.fetch', err: String(err) })
      return reply.code(502).send({ error: 'upstream request failed' })
    }
    if (!upstream.ok || !upstream.body) {
      const detail = (await upstream.text().catch(() => '')).slice(0, 500)
      logError({ phase: 'anthropic.status', status: upstream.status, detail })
      return reply.code(502).send({ error: 'upstream request failed' })
    }

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const meta = { id: `chatcmpl-${requestId}`, model: CUSTOM_LLM_MODEL, created: Math.floor(receivedAt / 1000) }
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
    const turn = {
      outcome,
      fast,
      promptCache,
      boardId,
      sessionId: claims.sessionId,
      edgeId: claims.edgeId,
      tokenRoute: session.route,
      turn: userTexts.length,
      opening,
      openerQuery: isOpener ? queryVector !== null : undefined,
      contextMs,
      embedMs,
      nodesMs,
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
      memorySource,
      memoryReadMs,
      memoryWrite,
      ...plan.counts,
      crossBoardReturned: plan.crossBoard.returned,
      crossBoardAboveFloor: plan.crossBoard.aboveFloor,
      crossBoardSurfaced: plan.crossBoard.surfaced.length,
      // Which cards surfaced and how close each was, to see a card come back and to place the floor. Ids only, never text.
      crossBoardKeys: plan.crossBoard.surfaced.map((r) => r.key),
      crossBoardSimilarities: plan.crossBoard.surfaced.map((r) => roundSimilarity(r.similarity)),
      // The best card on any other board this turn, surfaced before or not: how far down the ranking the picks have gone.
      crossBoardTopSimilarity: crossRows[0] ? roundSimilarity(crossRows[0].similarity) : null,
      crossBoardMs,
      // How close a surfaced cross-board card sits to this turn's top deposits: a high figure is the same thought twice.
      crossBoardDepositCosine: maxCosine(plan.crossBoard.surfaced, deposits.slice(0, DEPOSIT_K)),
      textChars: summary.textChars,
      stopReason: summary.stopReason,
      usage: summary.usage,
      streamError,
    }
    req.log[outcome === 'error' ? 'error' : 'info']({ event: 'custom_llm.turn', ...turn }, 'custom_llm.turn')
    // The same numbers on the session row, where they outlast Fly's log. Not awaited: the reply has already ended.
    deps.records?.log(claims.sessionId, {
      phase: 'custom_llm.turn',
      outcome: outcome === 'completed' ? 'success' : outcome === 'error' ? 'failed' : 'skipped',
      detail: turn,
      correlationId: requestId,
      parentCorrelationId: claims.sessionId,
    })
    return reply
  })
}
