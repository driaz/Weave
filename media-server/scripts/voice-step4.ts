/**
 * Step 4's test call: one spoken call on a brand-new voice session, through
 * the same doors the app will use, so the session's records can be read back.
 *
 *   cd media-server && npm install
 *   WEAVE_ACCESS_TOKEN=... STEP4_SUPABASE_URL=https://<ref>.supabase.co \
 *   STEP4_SUPABASE_ANON_KEY=... STEP4_BOARD_ID=... STEP4_EDGE_ID=... \
 *   npx tsx scripts/voice-step4.ts
 *
 * WEAVE_ACCESS_TOKEN is your own Supabase access token for that project (in
 * the signed-in app: the `access_token` inside the `sb-<ref>-auth-token`
 * entry of localStorage; it lasts an hour). The anon key is the public one
 * the app ships with. The board and edge must be yours.
 *
 * Each press of Start, as you:
 *   1. calls create_voice_session (a new row every time; this script cannot
 *      be pointed at an existing session),
 *   2. asks the media server's /api/voice-agent-token for the credential
 *      (it must answer "agents": VOICE_PIPELINE=agents on Fly),
 *   3. starts the call from a local page and sends "Begin.".
 * Pressing End hangs up, calls /api/voice-session-end, and then reads your
 * own row back until it shows ended_at, printing what it finds.
 *
 * STEP4_SKIP_END=1 leaves out the call to /api/voice-session-end, as a closed
 * tab would: the server's sweep should end the session by itself within a few
 * minutes. STEP4_SESSION_KIND=qa marks the session as QA (no deposits).
 * STEP4_MEDIA_URL defaults to https://weave-media.fly.dev.
 *
 * It needs no ElevenLabs key and no server secret, and prints no token.
 */
import { createServer } from 'node:http'
import { T1_PROBE_VALUE } from '../src/customLlm/route.js'

const SDK_URL = 'https://unpkg.com/@elevenlabs/client@1.39.0/dist/lib.iife.js'
const PORT = Number(process.env.PORT ?? 4173)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** How long to watch the row for ended_at: the route's own retries, or with STEP4_SKIP_END the sweep. */
const SKIP_END = process.env.STEP4_SKIP_END === '1'
const WATCH_MS = SKIP_END ? 8 * 60 * 1000 : 4 * 60 * 1000

const need = (name: string): string => {
  const value = process.env[name]
  if (!value) {
    console.error(`${name} is required. See the comment at the top of scripts/voice-step4.ts.`)
    process.exit(1)
  }
  return value
}
const accessToken = need('WEAVE_ACCESS_TOKEN')
const supabaseUrl = need('STEP4_SUPABASE_URL').replace(/\/$/, '')
const anonKey = need('STEP4_SUPABASE_ANON_KEY')
const boardId = need('STEP4_BOARD_ID')
const edgeId = need('STEP4_EDGE_ID')
const mediaUrl = (process.env.STEP4_MEDIA_URL ?? 'https://weave-media.fly.dev').replace(/\/$/, '')
const sessionKind = process.env.STEP4_SESSION_KIND ?? 'real'
for (const [name, id] of Object.entries({ STEP4_BOARD_ID: boardId, STEP4_EDGE_ID: edgeId })) if (!UUID_RE.test(id)) throw new Error(`${name} is not a uuid`)

const results: string[] = []
const note = (line: string) => {
  results.push(line)
  console.log(line)
}
let sessionId: string | null = null

/** A call as the signed-in user. Supabase wants the anon key beside the user's token; the media server only the token. */
async function asUser(url: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(url.startsWith(supabaseUrl) ? { apikey: anonKey } : {}),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await res.text()
  try {
    return { status: res.status, json: JSON.parse(text) as unknown }
  } catch {
    return { status: res.status, json: text.slice(0, 300) }
  }
}
const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {})

/** Steps 1 and 2: a new session row, then the credential for it. Returns what the page needs, or why not. */
async function start(): Promise<Record<string, unknown>> {
  const created = await asUser(`${supabaseUrl}/rest/v1/rpc/create_voice_session`, {
    method: 'POST',
    body: { p_anchor_edge_id: edgeId, p_board_snapshot: {}, p_started_at: new Date().toISOString(), p_session_kind: sessionKind },
  })
  const row = record(created.json)
  if (created.status !== 200 || typeof row.id !== 'string') {
    note(`create_voice_session: ${created.status} ${JSON.stringify(created.json).slice(0, 300)}`)
    return { error: 'create_voice_session failed: see the terminal' }
  }
  sessionId = row.id
  note(`session ${sessionId} created (session_kind ${String(row.session_kind)}, anchor_edge_id ${String(row.anchor_edge_id)})`)

  const minted = await asUser(`${mediaUrl}/api/voice-agent-token`, {
    method: 'POST',
    body: { voice_session_id: sessionId, board_id: boardId, anchor_edge_id: edgeId },
  })
  const answer = record(minted.json)
  if (minted.status !== 200 || answer.pipeline !== 'agents') {
    note(`voice-agent-token: ${minted.status} pipeline ${String(answer.pipeline)} reason ${String(answer.reason ?? answer.error ?? '')}`)
    if (answer.reason === 'switch_off') note('  the server is on the app pipeline: set VOICE_PIPELINE=agents on Fly for this test')
    if (answer.reason === 'stamp_failed') note('  the session row could not be labelled: is migration 047 applied on this project?')
    return { error: 'the token route did not answer "agents": see the terminal' }
  }
  note(`voice-agent-token: 200 agents, ${String(answer.connection)}, conversation_id at mint ${String(answer.conversation_id)}`)
  return {
    credential:
      answer.connection === 'webrtc'
        ? { conversationToken: answer.conversation_token, connectionType: 'webrtc' }
        : { signedUrl: answer.signed_url, connectionType: 'websocket' },
    // The agent sends the first back to the endpoint as X-Weave-Session; its prompt still holds {{weave_probe}}.
    dynamicVariables: { secret__weave_session: answer.session_token, weave_probe: T1_PROBE_VALUE },
  }
}

/** Your own row and its utterances, read under RLS. */
async function readBack(id: string): Promise<{ session: Record<string, unknown>; utterances: Record<string, unknown>[] }> {
  const session = await asUser(
    `${supabaseUrl}/rest/v1/voice_sessions?id=eq.${id}&select=pipeline,elevenlabs_conversation_id,started_at,ended_at,end_reason,processing_log`,
  )
  const utterances = await asUser(`${supabaseUrl}/rest/v1/voice_utterances?session_id=eq.${id}&select=utterance_index,speaker&order=utterance_index`)
  return {
    session: record(Array.isArray(session.json) ? session.json[0] : null),
    utterances: Array.isArray(utterances.json) ? (utterances.json as Record<string, unknown>[]) : [],
  }
}

/** After hang-up: ask the server to end the session (unless told not to), then watch the row. */
async function finish(): Promise<void> {
  const id = sessionId
  if (!id) return
  if (SKIP_END) note('STEP4_SKIP_END=1: /api/voice-session-end not called; waiting for the sweep')
  else {
    const ended = await asUser(`${mediaUrl}/api/voice-session-end`, { method: 'POST', body: { voice_session_id: id } })
    note(`voice-session-end: ${ended.status} ${JSON.stringify(ended.json)}`)
  }
  const hungUpAt = Date.now()
  let last = await readBack(id)
  while (!last.session.ended_at && Date.now() - hungUpAt < WATCH_MS) {
    await new Promise((resolve) => setTimeout(resolve, 5000))
    last = await readBack(id)
  }
  const { session, utterances } = last
  const log = Array.isArray(session.processing_log) ? (session.processing_log as Record<string, unknown>[]) : []
  const phases = new Map<string, number>()
  for (const entry of log) phases.set(String(entry.phase), (phases.get(String(entry.phase)) ?? 0) + 1)
  note(
    session.ended_at
      ? `row: ended_at ${String(session.ended_at)} (seen ${Math.round((Date.now() - hungUpAt) / 1000)} s after hang-up), end_reason ${String(session.end_reason)}`
      : `row: NOT ended after ${Math.round(WATCH_MS / 1000)} s`,
  )
  note(`row: pipeline ${String(session.pipeline)}, elevenlabs_conversation_id ${String(session.elevenlabs_conversation_id)}`)
  note(`utterances: ${utterances.length} (${utterances.map((u) => String(u.speaker)[0]).join('')})`)
  note(`processing_log: ${log.length} entries: ${[...phases].map(([phase, n]) => `${phase} x${n}`).join(', ')}`)
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>Weave step 4</title>
<body style="font: 16px/1.5 system-ui; max-width: 40rem; margin: 3rem auto">
<h1>Weave step 4 call</h1>
<ol><li>Press Start and allow the microphone. Say nothing: the agent should speak first.</li>
<li>Have three or four turns. Interrupt it once, mid-reply.</li>
<li>Press End and leave this page open until the terminal prints the result.</li></ol>
<button id="start">Start</button> <button id="end" disabled>End</button><pre id="log"></pre>
<script src="${SDK_URL}"></script>
<script>
const t0 = () => performance.now()
let started = 0, conversation = null
const log = (line) => { document.getElementById('log').textContent += line + '\\n'; fetch('/log', { method: 'POST', body: line }) }
const at = () => '+' + ((t0() - started) / 1000).toFixed(1) + 's'
document.getElementById('start').onclick = async () => {
  document.getElementById('start').disabled = true
  const cfg = await (await fetch('/start', { method: 'POST' })).json()
  if (cfg.error) return log(cfg.error)
  started = t0()
  try {
    conversation = await ElevenLabsClient.Conversation.startSession({
      ...cfg.credential,
      dynamicVariables: cfg.dynamicVariables,
      onConnect: ({ conversationId }) => log(at() + ' connected (' + cfg.credential.connectionType + '), conversation ' + conversationId),
      onMessage: (m) => log(at() + ' ' + (m.role || m.source) + ' message, ' + m.message.length + ' chars'),
      onError: (message) => log(at() + ' ERROR ' + message),
      onDisconnect: (details) => log(at() + ' disconnected: ' + JSON.stringify(details)),
    })
    conversation.sendUserMessage('Begin.')
    log(at() + ' sent user message "Begin."')
    document.getElementById('end').disabled = false
  } catch (err) { log(at() + ' ERROR starting the session: ' + (err && err.message || err)) }
}
document.getElementById('end').onclick = async () => {
  document.getElementById('end').disabled = true
  await conversation.endSession()
  log(at() + ' hung up; waiting for the session to be ended (see the terminal)')
  await fetch('/done', { method: 'POST' })
}
</script>`

const server = createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/start') {
    res.setHeader('content-type', 'application/json')
    return res.end(JSON.stringify(await start().catch((err: unknown) => (note(`start failed: ${String(err)}`), { error: 'start failed: see the terminal' }))))
  }
  if (req.method === 'POST' && (req.url === '/log' || req.url === '/done')) {
    let body = ''
    for await (const piece of req) body += String(piece)
    if (req.url === '/log') note(body)
    else {
      await finish().catch((err: unknown) => note(`reading the session back failed: ${String(err)}`))
      console.log(`\n===== step 4 result: paste from here =====\n${results.join('\n')}\n===== end =====\n`)
      console.log('Then run media-server/scripts/voice-step4-readback.sql on prod (read-only), now and again in about four minutes.')
      setTimeout(() => process.exit(0), 200)
    }
    return res.end('ok')
  }
  res.setHeader('content-type', 'text/html')
  res.end(PAGE)
})
server.listen(PORT, '127.0.0.1', () => {
  console.log(
    `Step 4 test call against ${mediaUrl} and ${supabaseUrl} (session_kind ${sessionKind}${SKIP_END ? ', end route skipped' : ''}).\n` +
      `In a second terminal, before the call:\n  fly logs -a weave-media | grep --line-buffered -E 'custom_llm|voice\\.agent' | tee step4-fly.log\nThen open http://localhost:${PORT}`,
  )
})
