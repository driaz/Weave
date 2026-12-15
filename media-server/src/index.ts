// Side-effect import — must come before any module that reads process.env at
// load time (auth.ts, supabase.ts, analyze.ts, embed.ts all throw on missing
// vars). On Fly the env comes from `fly secrets`, so .env is absent and
// dotenv silently no-ops; locally it loads media-server/.env from cwd.
import 'dotenv/config'

import Fastify from 'fastify'
import sensible from '@fastify/sensible'
import cors from '@fastify/cors'
import multipart from '@fastify/multipart'
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { verifyUserToken } from './auth.js'
import { processMedia } from './process.js'
import { buildTtsStreamUpstreamBody, resolveTtsStreamModel, TTS_STREAM_MODELS } from './ttsStreamModel.js'
import { buildCorsOptions } from './corsOptions.js'
import { isUploadTooLarge, STT_BODY_LIMIT, sttMultipartOptions } from './sttLimits.js'
import { registerSttTokenRoute } from './sttToken.js'
import { registerAgentRecallRoute } from './agentRecall.js'
import { supabaseRecallReads } from './agentRecallDeps.js'
import { embedQueryText } from './embed.js'
import { admin } from './supabase.js'
import { loadSummaryPrompt } from './deposits/prompt.js'
import { requestSummary, SUMMARY_MODEL } from './deposits/core.mjs'
import { supabaseDepositStore } from './deposits/depositStore.js'
import { createDepositGenerator } from './deposits/generateDeposits.js'
import { depositsEnabled, registerVoiceDepositsRoute } from './deposits/depositsRoute.js'
import { createDepositSweep } from './deposits/depositsSweep.js'
import { registerCustomLlmRoute } from './customLlm/route.js'
import { WORKING_MEMORY_TABLE, createMemoryStore, loadVoicePrompts, supabaseMemoryStore, supabaseSessionReads } from './customLlm/deps.js'
import { createKeepWarm, keepWarmIntervalMs } from './customLlm/keepWarm.js'
import { crossBoardK } from './customLlm/retrieval.js'
import { sessionSecretUsable } from './customLlm/sessionToken.js'
import { registerVoiceAgentTokenRoute } from './voiceAgentToken.js'
import { pipelineIsAgents } from './voicePipeline.js'
import { supabaseOwnershipReads } from './voiceAgentTokenDeps.js'
import { fetchConversation, supabaseAgentSessionStore } from './agentSessions/store.js'
import { createSessionRecorder } from './agentSessions/sessionLog.js'
import { createSessionFinalizer } from './agentSessions/finalize.js'
import { registerVoiceSessionEndRoute } from './agentSessions/endRoute.js'
import { createSessionEndSweep } from './agentSessions/endSweep.js'

const PORT = Number(process.env.PORT ?? 3000)

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY
if (!ANTHROPIC_API_KEY) {
  throw new Error('ANTHROPIC_API_KEY is required')
}

// Browsers send a CORS preflight (OPTIONS) for cross-origin POSTs that
// carry Authorization + Content-Type: application/json — which every
// /process call does. Without an allow-list registered, Fastify 404s the
// preflight and the browser logs it as a failed POST. Allowed origins
// come from env (comma-separated); local dev defaults to Vite's port.
const allowedOrigins = (process.env.WEAVE_ALLOWED_ORIGINS ?? 'http://localhost:5173')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const app = Fastify({ logger: true, bodyLimit: 10 * 1024 * 1024 })
await app.register(sensible)
await app.register(cors, buildCorsOptions(allowedOrigins))
await app.register(multipart, sttMultipartOptions)

app.get('/health', async () => ({ status: 'ok' }))

interface ProcessBody {
  node_id: string
  board_id: string
  url: string
  node_type: 'youtube' | 'twitter' | 'image'
}

app.post<{ Body: ProcessBody }>('/process', async (req, reply) => {
  const auth = req.headers.authorization
  if (!auth?.startsWith('Bearer ')) {
    return reply.unauthorized('missing bearer token')
  }
  const userId = await verifyUserToken(auth.slice('Bearer '.length))
  if (!userId) return reply.unauthorized('invalid token')

  const { node_id, board_id, url, node_type } = req.body ?? ({} as ProcessBody)
  if (node_type !== 'youtube' && node_type !== 'twitter' && node_type !== 'image') {
    return reply.badRequest('node_type must be youtube, twitter or image')
  }
  // Image cards have no URL — the server reads their bytes from Storage.
  if (!node_id || !board_id || !node_type || (node_type !== 'image' && !url)) {
    return reply.badRequest('node_id, board_id, node_type required (and url unless image)')
  }

  // Fire-and-forget. Errors are logged inside processMedia; the client
  // doesn't wait — the embedding + media_analysis land async via Supabase.
  processMedia({ nodeId: node_id, boardId: board_id, url: url ?? '', nodeType: node_type, userId })
    .catch((err) => app.log.error({ err, nodeId: node_id }, 'processMedia failed'))

  return reply.code(202).send({ accepted: true })
})

interface TtsStreamBody {
  text: string
  model_id?: unknown
}

const TTS_MAX_TEXT_LENGTH = 5000

app.post<{ Body: TtsStreamBody }>('/api/tts-stream', async (req, reply) => {
  // Client mints a playbackId per listen-button click and sends it in
  // X-Playback-Id so the full turn (client logs + Fly logs) can be joined.
  // Missing header → 'unattributed' placeholder so the field is always
  // present in logs. Don't fail the request — voice-v2 is rolling out
  // behind a flag and old clients won't send it.
  const headerVal = req.headers['x-playback-id']
  const rawPlaybackId = Array.isArray(headerVal) ? headerVal[0] : headerVal
  const playbackId =
    typeof rawPlaybackId === 'string' && rawPlaybackId.length > 0
      ? rawPlaybackId
      : 'unattributed'
  const log = req.log.child({ playbackId })
  if (playbackId === 'unattributed') {
    log.warn({ phase: 'tts-stream.no-correlation' }, 'X-Playback-Id header missing')
  }

  const auth = req.headers.authorization
  if (!auth?.startsWith('Bearer ')) {
    return reply.unauthorized('missing bearer token')
  }
  const userId = await verifyUserToken(auth.slice('Bearer '.length))
  if (!userId) return reply.unauthorized('invalid token')

  const { text, model_id: requestedModel } = req.body ?? ({} as TtsStreamBody)
  if (typeof text !== 'string' || text.trim().length === 0) {
    return reply.badRequest('text is required')
  }
  if (text.length > TTS_MAX_TEXT_LENGTH) {
    return reply.badRequest(`text exceeds max length of ${TTS_MAX_TEXT_LENGTH} characters`)
  }
  const model = resolveTtsStreamModel(requestedModel)
  if (!model) {
    return reply.badRequest(`model_id must be one of: ${TTS_STREAM_MODELS.join(', ')}`)
  }

  const apiKey = process.env.ELEVENLABS_API_KEY
  if (!apiKey) {
    log.error({ phase: 'tts-stream.config' }, 'ELEVENLABS_API_KEY not configured')
    return reply.code(500).send({ error: 'ElevenLabs API key not configured' })
  }

  const voiceId = process.env.ELEVENLABS_VOICE_ID
  if (!voiceId) {
    log.error({ phase: 'tts-stream.config' }, 'ELEVENLABS_VOICE_ID not configured')
    return reply.code(500).send({ error: 'ElevenLabs voice ID not configured' })
  }

  log.info({ phase: 'tts-stream.request', textLength: text.length, model }, 'tts-stream request received')

  // output_format must be a query param, NOT a body field — ElevenLabs silently
  // ignores it in the body and falls back to mp3, which breaks the PCM pipeline.
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=pcm_24000`

  let upstream: Response
  try {
    log.info({ phase: 'tts-stream.upstream', url }, 'issuing ElevenLabs request')
    upstream = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: buildTtsStreamUpstreamBody(text, model),
    })
  } catch (err) {
    log.error({ err, phase: 'tts-stream.upstream' }, 'ElevenLabs request failed')
    return reply.code(502).send({ error: 'TTS generation failed' })
  }

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => '')
    log.error(
      { status: upstream.status, detail: detail.slice(0, 500), phase: 'tts-stream.upstream' },
      'ElevenLabs returned error',
    )
    return reply.code(502).send({ error: 'TTS generation failed' })
  }

  log.info(
    { status: upstream.status, phase: 'tts-stream.upstream' },
    'ElevenLabs stream opened',
  )

  reply
    .header('Content-Type', 'audio/pcm')
    .header('Transfer-Encoding', 'chunked')
    .header('Cache-Control', 'no-cache')
    .header('X-Accel-Buffering', 'no')

  const nodeStream = Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>)
  let bytesStreamed = 0
  nodeStream.on('data', (chunk: Buffer) => {
    bytesStreamed += chunk.length
  })
  nodeStream.on('end', () => {
    log.info({ phase: 'tts-stream.complete', bytesStreamed }, 'streaming ended')
  })
  nodeStream.on('error', (err) => {
    log.error({ err, phase: 'tts-stream.pipe' }, 'stream error during pipe')
  })

  return reply.send(nodeStream)
})

app.post('/api/claude', async (req, reply) => {
  const auth = req.headers.authorization
  if (!auth?.startsWith('Bearer ')) {
    return reply.unauthorized('missing bearer token')
  }
  const userId = await verifyUserToken(auth.slice('Bearer '.length))
  if (!userId) return reply.unauthorized('invalid token')

  const body = req.body
  if (!body || typeof body !== 'object') {
    return reply.badRequest('JSON body required')
  }

  let upstream: Response
  try {
    upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...body, stream: true }),
    })
  } catch (err) {
    req.log.error({ err, phase: 'claude.fetch' }, 'Anthropic request failed')
    return reply.code(502).send({ error: 'Claude request failed' })
  }

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => '')
    req.log.error(
      { status: upstream.status, detail: detail.slice(0, 500), phase: 'claude.upstream' },
      'Anthropic returned error',
    )
    return reply.code(upstream.status).send({ error: 'Claude request failed', detail })
  }

  reply
    .header('Content-Type', 'text/event-stream')
    .header('Cache-Control', 'no-cache')
    .header('X-Accel-Buffering', 'no')

  return reply.send(Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>))
})

app.post('/api/stt', async (req, reply) => {
  // X-Recording-Id mirrors the X-Playback-Id pattern on /api/tts-stream:
  // client mints a per-turn id so client + server logs can be joined. If
  // the header is missing, fall through with 'unattributed' rather than
  // failing — the orchestrator may evolve to call STT directly without
  // session correlation.
  const headerVal = req.headers['x-recording-id']
  const rawRecordingId = Array.isArray(headerVal) ? headerVal[0] : headerVal
  const recordingId =
    typeof rawRecordingId === 'string' && rawRecordingId.length > 0
      ? rawRecordingId
      : 'unattributed'
  const log = req.log.child({ recordingId })

  const auth = req.headers.authorization
  if (!auth?.startsWith('Bearer ')) {
    return reply.unauthorized('missing bearer token')
  }
  const userId = await verifyUserToken(auth.slice('Bearer '.length))
  if (!userId) return reply.unauthorized('invalid token')

  const openaiKey = process.env.OPENAI_API_KEY
  if (!openaiKey) {
    log.error({ phase: 'stt.config' }, 'OPENAI_API_KEY not configured')
    return reply.code(500).send({ error: 'STT not configured' })
  }

  let filePart: Awaited<ReturnType<typeof req.file>>
  try {
    filePart = await req.file()
  } catch (err) {
    log.error({ err, phase: 'stt.multipart' }, 'multipart parse failed')
    return reply.badRequest('multipart/form-data with an audio file required')
  }
  if (!filePart) {
    return reply.badRequest('missing audio file field')
  }
  if (filePart.fieldname !== 'audio') {
    return reply.badRequest(`expected file field "audio", got "${filePart.fieldname}"`)
  }

  let audioBuffer: Buffer
  try {
    audioBuffer = await filePart.toBuffer()
  } catch (err) {
    if (isUploadTooLarge(err)) {
      log.warn(
        { phase: 'stt.upload_too_large', maxBytes: STT_BODY_LIMIT, mimetype: filePart.mimetype },
        'stt upload over limit',
      )
      return reply.code(413).send({ error: 'stt_upload_too_large', maxBytes: STT_BODY_LIMIT })
    }
    throw err
  }
  const audioSizeBytes = audioBuffer.length
  if (audioSizeBytes === 0) {
    return reply.badRequest('audio file is empty')
  }

  log.info(
    {
      event: 'voice.stt.started',
      recordingId,
      audioSizeBytes,
      filename: filePart.filename,
      mimetype: filePart.mimetype,
    },
    'voice.stt.started',
  )

  const form = new FormData()
  form.append(
    'file',
    new Blob([audioBuffer], { type: filePart.mimetype || 'application/octet-stream' }),
    filePart.filename || 'audio',
  )
  form.append('model', 'whisper-1')
  form.append('response_format', 'json')
  form.append('temperature', '0')
  form.append('language', 'en')

  const startedAt = Date.now()
  let upstream: Response
  try {
    upstream = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiKey}` },
      body: form,
    })
  } catch (err) {
    const durationMs = Date.now() - startedAt
    log.error(
      { err, durationMs, phase: 'stt.upstream', event: 'voice.stt.error' },
      'voice.stt.error',
    )
    return reply.code(502).send({ error: 'STT request failed' })
  }

  const durationMs = Date.now() - startedAt

  if (!upstream.ok) {
    const errorBody = await upstream.text().catch(() => '')
    log.error(
      {
        event: 'voice.stt.error',
        recordingId,
        statusCode: upstream.status,
        errorBody: errorBody.slice(0, 500),
        durationMs,
      },
      'voice.stt.error',
    )
    return reply.code(502).send({
      error: 'Whisper request failed',
      statusCode: upstream.status,
      detail: errorBody,
    })
  }

  const json = (await upstream.json().catch(() => null)) as { text?: unknown } | null
  const transcript = typeof json?.text === 'string' ? json.text : ''

  log.info(
    {
      event: 'voice.stt.completed',
      recordingId,
      transcriptLength: transcript.length,
      durationMs,
    },
    'voice.stt.completed',
  )

  return reply.send({ transcript, durationMs })
})

registerSttTokenRoute(app, {
  verifyUserToken,
  getApiKey: () => process.env.ELEVENLABS_API_KEY,
})

registerAgentRecallRoute(app, {
  getEnv: () => ({
    enabled: process.env.AGENT_RECALL_ENABLED,
    key: process.env.AGENT_RECALL_KEY,
    boardId: process.env.AGENT_RECALL_BOARD_ID,
  }),
  embedQuery: embedQueryText,
  ...supabaseRecallReads(admin),
})

// The one switch for voice on ElevenLabs Agents (voicePipeline.ts), read on
// every request by both routes below: only 'agents' lets the token route
// hand out credentials and the custom LLM answer.
const voicePipeline = () => process.env.VOICE_PIPELINE

// ElevenLabs Agents custom LLM (404 unless VOICE_PIPELINE=agents). Its own
// route: the voice path above (/api/claude, /api/tts-stream) is untouched.
// The board, anchor edge and user of a call come from the Weave session token
// on each request, signed with VOICE_SESSION_SECRET. Working memory between
// turns is in voice_working_memory, with this process's own copy as the fallback.
const customLlmEnv = () => ({
  pipeline: voicePipeline(),
  key: process.env.CUSTOM_LLM_KEY,
  sessionSecret: process.env.VOICE_SESSION_SECRET,
  fast: process.env.CUSTOM_LLM_FAST,
  promptCache: process.env.CUSTOM_LLM_PROMPT_CACHE,
  crossBoardK: process.env.CROSS_BOARD_NODE_K,
})
const voicePrompts = loadVoicePrompts()
// An Agents call's records on its voice_sessions row (migration 047).
const agentSessions = supabaseAgentSessionStore(admin)
registerCustomLlmRoute(app, {
  getEnv: customLlmEnv,
  prompts: voicePrompts,
  embedQuery: embedQueryText,
  matchNodes: supabaseRecallReads(admin).matchNodes,
  ...supabaseSessionReads(admin),
  callAnthropic: (body, signal) =>
    fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    }),
  memory: createMemoryStore(),
  // Both machines read and write the same rows (migration 046).
  sharedMemory: supabaseMemoryStore(admin),
  // A small read every 20 s while a call is live, so a turn's first database
  // call is not a cold one. CUSTOM_LLM_KEEP_WARM_MS changes the interval; 0 turns it off.
  keepWarm: createKeepWarm(
    async () => void (await admin.from(WORKING_MEMORY_TABLE).select('session_id').limit(1)),
    keepWarmIntervalMs(process.env.CUSTOM_LLM_KEEP_WARM_MS),
  ),
  // Each turn's timings and errors go into the session's processing_log, and
  // the conversation id onto the row when the mint did not name one.
  records: createSessionRecorder({
    appendLog: agentSessions.appendLog,
    bindConversation: agentSessions.bindConversation,
    log: app.log,
    machine: process.env.FLY_MACHINE_ID,
  }),
})

// What the app asks on Speak: which voice pipeline to run, with the
// credentials for the Agents one. Anything but VOICE_PIPELINE=agents, or
// anything missing or failing behind it, answers 'app'.
const voiceAgentEnv = () => ({
  pipeline: voicePipeline(),
  apiKey: process.env.ELEVENLABS_API_KEY,
  agentId: process.env.ELEVENLABS_AGENT_ID,
  sessionSecret: process.env.VOICE_SESSION_SECRET,
})
registerVoiceAgentTokenRoute(app, {
  verifyUserToken,
  getEnv: voiceAgentEnv,
  ...supabaseOwnershipReads(admin),
  stampSession: agentSessions.stampSession,
})
app.log.info(
  {
    event: 'custom_llm.config',
    pipeline: pipelineIsAgents(voicePipeline()) ? 'agents' : 'app',
    sessionSecret: sessionSecretUsable(customLlmEnv().sessionSecret),
    fast: customLlmEnv().fast === '1',
    promptCache: customLlmEnv().promptCache === '1',
    crossBoardK: crossBoardK(customLlmEnv().crossBoardK),
    prompts: voicePrompts !== null,
    agentId: Boolean(voiceAgentEnv().agentId),
    keepWarmMs: keepWarmIntervalMs(process.env.CUSTOM_LLM_KEEP_WARM_MS),
  },
  'custom llm config',
)
// Folded into VOICE_PIPELINE: say so if the old secret is still set, so
// nobody unsets it expecting the endpoint to turn off.
if (process.env.CUSTOM_LLM_ENABLED !== undefined) {
  app.log.warn(
    { event: 'custom_llm.stale_secret' },
    'CUSTOM_LLM_ENABLED is set but no longer read: VOICE_PIPELINE is the one voice switch',
  )
}

// Voice-session deposits: generated when a session ends (POST from the
// client) with a periodic sweep as the backstop. DEPOSITS_AUTO_ENABLED is
// the kill switch — anything but '1' turns both off. A prompt file that
// cannot be read turns them off too, loudly, rather than taking the rest of
// the server (TTS, STT) down with it.
const SUMMARY_TIMEOUT_MS = 10 * 60 * 1000
const depositStore = supabaseDepositStore(admin)
const summaryPrompt = loadSummaryPrompt(app.log)
const depositsOn = () => summaryPrompt !== null && depositsEnabled(process.env.DEPOSITS_AUTO_ENABLED)

const depositGenerator = summaryPrompt
  ? createDepositGenerator({
      ...depositStore,
      prompt: summaryPrompt,
      summarize: (systemPrompt, transcript) =>
        requestSummary({
          apiKey: ANTHROPIC_API_KEY,
          systemPrompt,
          transcript,
          signal: AbortSignal.timeout(SUMMARY_TIMEOUT_MS),
        }),
      embed: (text) => embedQueryText(text),
      log: app.log,
    })
  : null

registerVoiceDepositsRoute(app, {
  isEnabled: depositsOn,
  verifyUserToken,
  getSession: depositStore.getSession,
  generate: (sessionId, firedBy) =>
    depositGenerator ? depositGenerator.run(sessionId, firedBy) : Promise.resolve(null),
})

app.log.info(
  {
    event: 'deposits.config',
    enabled: depositsOn(),
    model: SUMMARY_MODEL,
    promptVersion: summaryPrompt?.version ?? null,
  },
  'deposits config',
)

if (summaryPrompt && depositGenerator && depositsOn()) {
  createDepositSweep({
    isEnabled: depositsOn,
    promptVersion: summaryPrompt.version,
    isPromptRegistered: depositStore.isPromptRegistered,
    listCandidates: depositStore.listCandidates,
    generate: (sessionId, firedBy) => depositGenerator.run(sessionId, firedBy),
    log: app.log,
  }).start()

  // Fail loud at boot, not at the first session end.
  depositStore
    .isPromptRegistered(summaryPrompt.version)
    .then((registered) => {
      if (!registered) {
        app.log.error(
          { event: 'deposits.prompt_unregistered', promptVersion: summaryPrompt.version },
          'deposits: prompt version is not registered in summarization_prompts — nothing will be written until it is',
        )
      }
    })
    .catch((err: unknown) => app.log.error({ err, event: 'deposits.prompt_check_failed' }, 'deposits: prompt check failed'))
}

// Ending an Agents session: the transcript ElevenLabs recorded becomes
// voice_utterances, the row gets ended_at and end_reason, and deposits get
// the head start the app's session-end fire gives them (the deposits sweep
// above is still the path that has to work). The client asks for it at
// hang-up; the sweep ends the sessions whose client never did. Neither is
// behind a switch of its own: they act only on rows the token route labelled
// 'agents', which it does only while VOICE_PIPELINE says so, and a call that
// was started has to be closed even if the switch has been turned off since.
const UTTERANCE_EMBED_TIMEOUT_MS = 15_000
const sessionFinalizer = createSessionFinalizer({
  ...agentSessions,
  fetchConversation: (conversationId) => fetchConversation(conversationId, process.env.ELEVENLABS_API_KEY),
  getAgentId: () => process.env.ELEVENLABS_AGENT_ID,
  embed: (text) => embedQueryText(text, AbortSignal.timeout(UTTERANCE_EMBED_TIMEOUT_MS)),
  fireDeposits: (sessionId) => {
    if (!depositGenerator || !depositsOn()) return
    depositGenerator.run(sessionId, 'session_end').catch((err: unknown) => {
      app.log.error(
        { event: 'deposits.unhandled', sessionId, error: err instanceof Error ? err.message : String(err) },
        'deposits generation threw',
      )
    })
  },
  log: app.log,
})
registerVoiceSessionEndRoute(app, {
  verifyUserToken,
  getSession: agentSessions.getSession,
  finalize: sessionFinalizer.run,
})
createSessionEndSweep({
  listOpenSessions: agentSessions.listOpenSessions,
  finalize: sessionFinalizer.run,
  log: app.log,
}).start()

await app.listen({ host: '0.0.0.0', port: PORT })
