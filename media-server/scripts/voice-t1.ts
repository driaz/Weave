/**
 * Test T1 (docs/reads/elevenlabs-agents-integration.md §1.5) and the opener
 * test U6, as one spoken call against the private agent.
 *
 *   cd media-server && npm install
 *   ELEVENLABS_API_KEY=... VOICE_SESSION_SECRET=... T1_AGENT_ID=agent_... \
 *   T1_USER_ID=... T1_BOARD_ID=... T1_EDGE_ID=... npx tsx scripts/voice-t1.ts
 *
 * Add T1_CONNECTION=websocket to start the call on a signed URL instead of
 * the WebRTC conversation token.
 *
 * It mints the ElevenLabs credential (the key needs convai_write) and a Weave
 * session token signed with the same secret Fly holds, then serves one local
 * page that starts the call with the token on every route under test:
 *   - dynamic variable secret__weave_session  (route C, the X-Weave-Session header)
 *   - customLlmExtraBody.weave_session        (route B)
 *   - dynamic variable weave_probe            (route A, {{weave_probe}} in the agent's prompt)
 * and sends "Begin." as soon as it connects (U6). What reached the endpoint is
 * in the Fly log's custom_llm.request lines; what the browser saw is printed
 * here when the call ends. The script writes nothing to Supabase and prints no
 * token. The endpoint keeps the call's working memory in voice_working_memory,
 * which needs a real voice session: pass one of your own as T1_SESSION_ID to
 * exercise the table. Without it the session id is random, the endpoint's
 * writes are refused by the foreign key, and it runs on its in-process memory.
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { T1_PROBE_VALUE } from '../src/customLlm/route.js'
import { SESSION_BODY_KEY, SESSION_TOKEN_TTL_SECONDS, sessionSecretUsable, signSessionToken } from '../src/customLlm/sessionToken.js'
import { CONVERSATION_TOKEN_URL, SIGNED_URL_URL } from '../src/voiceAgentToken.js'

const SDK_URL = 'https://unpkg.com/@elevenlabs/client@1.39.0/dist/lib.iife.js'
const PORT = Number(process.env.PORT ?? 4173)
/** T1_CONNECTION=websocket skips the WebRTC token and starts the call on a signed URL. */
const FORCE_WEBSOCKET = process.env.T1_CONNECTION === 'websocket'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const need = (name: string): string => {
  const value = process.env[name]
  if (!value) {
    console.error(`${name} is required. See the comment at the top of scripts/voice-t1.ts.`)
    process.exit(1)
  }
  return value
}
const apiKey = need('ELEVENLABS_API_KEY')
const secret = need('VOICE_SESSION_SECRET')
const agentId = need('T1_AGENT_ID')
const ids = { userId: need('T1_USER_ID'), boardId: need('T1_BOARD_ID'), edgeId: need('T1_EDGE_ID'), sessionId: process.env.T1_SESSION_ID ?? randomUUID() }
if (!sessionSecretUsable(secret)) throw new Error('VOICE_SESSION_SECRET is shorter than 32 characters: the server would treat it as not set')
for (const [name, id] of Object.entries(ids)) if (!UUID_RE.test(id)) throw new Error(`${name} is not a uuid`)

const results: string[] = []
const note = (line: string) => {
  results.push(line)
  console.log(line)
}

async function mint(url: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${url}?agent_id=${encodeURIComponent(agentId)}`, { headers: { 'xi-api-key': apiKey } })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    // not JSON: the status line below says enough
  }
  if (!res.ok) console.error(`  ${url.split('/').pop()}: ${res.status} ${text.slice(0, 200)}`)
  return { status: res.status, json }
}

/** U4: how long a conversation token is valid, read from the JWT's own claims. */
function lifetimeMinutes(jwt: string): string {
  try {
    const { exp, nbf, iat } = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, number>
    return typeof exp === 'number' ? `${Math.round((exp - (nbf ?? iat ?? Date.now() / 1000)) / 60)} min` : 'no exp claim'
  } catch {
    return 'not a JWT'
  }
}

/** A fresh credential per page load: both kinds are for one conversation. */
async function config(): Promise<Record<string, unknown>> {
  // As the token route: the WebRTC conversation token first, a signed URL if that fails (or if asked for).
  const token = FORCE_WEBSOCKET ? null : await mint(CONVERSATION_TOKEN_URL)
  const conversationToken = typeof token?.json.token === 'string' ? token.json.token : null
  const signed = conversationToken ? null : await mint(SIGNED_URL_URL)
  const signedUrl = typeof signed?.json.signed_url === 'string' ? signed.json.signed_url : null
  note(
    [
      token && `mint: conversation token ${token.status}${conversationToken ? `, valid ${lifetimeMinutes(conversationToken)}` : ''}`,
      signed && `mint: signed url ${signed.status}`,
    ]
      .filter(Boolean)
      .join('; '),
  )
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TOKEN_TTL_SECONDS
  const session = signSessionToken({ ...ids, expiresAt }, secret)
  return {
    credential: conversationToken ? { conversationToken, connectionType: 'webrtc' } : signedUrl ? { signedUrl, connectionType: 'websocket' } : null,
    dynamicVariables: { secret__weave_session: session, weave_probe: T1_PROBE_VALUE },
    customLlmExtraBody: { [SESSION_BODY_KEY]: session },
    userId: 't1-test-user',
  }
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>Weave T1</title>
<body style="font: 16px/1.5 system-ui; max-width: 40rem; margin: 3rem auto">
<h1>Weave T1 call</h1>
<ol><li>Press Start and allow the microphone. Say nothing: the agent should speak first.</li>
<li>Then have three or four turns. In one of them, pause for a second mid-sentence and carry on. Interrupt it once.</li>
<li>Press End. The result prints in the terminal.</li></ol>
<button id="start">Start</button> <button id="end" disabled>End</button><pre id="log"></pre>
<script src="${SDK_URL}"></script>
<script>
const t0 = () => performance.now()
let started = 0, conversation = null
const log = (line) => { document.getElementById('log').textContent += line + '\\n'; fetch('/log', { method: 'POST', body: line }) }
const at = () => '+' + ((t0() - started) / 1000).toFixed(1) + 's'
document.getElementById('start').onclick = async () => {
  document.getElementById('start').disabled = true
  const cfg = await (await fetch('/config')).json()
  if (!cfg.credential) return log('no credential could be minted: see the terminal')
  started = t0()
  try {
    conversation = await ElevenLabsClient.Conversation.startSession({
      ...cfg.credential,
      dynamicVariables: cfg.dynamicVariables,
      customLlmExtraBody: cfg.customLlmExtraBody,
      userId: cfg.userId,
      onConnect: ({ conversationId }) => log(at() + ' connected (' + cfg.credential.connectionType + '), conversation ' + conversationId),
      onMessage: (m) => log(at() + ' ' + (m.role || m.source) + ' message, ' + m.message.length + ' chars: ' + JSON.stringify(m.message.slice(0, 60))),
      onModeChange: ({ mode }) => log(at() + ' mode ' + mode),
      onError: (message) => log(at() + ' ERROR ' + message),
      onDisconnect: (details) => log(at() + ' disconnected: ' + JSON.stringify(details)),
    })
    conversation.sendUserMessage('Begin.')
    log(at() + ' sent user message "Begin."')
    document.getElementById('end').disabled = false
  } catch (err) { log(at() + ' ERROR starting the session: ' + (err && err.message || err)) }
}
document.getElementById('end').onclick = async () => { await conversation.endSession(); await fetch('/done', { method: 'POST' }) }
</script>`

const server = createServer(async (req, res) => {
  if (req.url === '/config') {
    res.setHeader('content-type', 'application/json')
    return res.end(JSON.stringify(await config().catch((err: unknown) => (note(`mint failed: ${String(err)}`), { credential: null }))))
  }
  if (req.method === 'POST' && (req.url === '/log' || req.url === '/done')) {
    let body = ''
    for await (const piece of req) body += String(piece)
    if (req.url === '/log') note(body)
    else {
      console.log(`\n===== T1 browser result: paste from here =====\nsession ${ids.sessionId}\n${results.join('\n')}\n===== end =====\n`)
      setTimeout(() => process.exit(0), 200)
    }
    return res.end('ok')
  }
  res.setHeader('content-type', 'text/html')
  res.end(PAGE)
})
server.listen(PORT, '127.0.0.1', () => {
  console.log(`T1 session ${ids.sessionId}\nIn a second terminal, before the call:\n  fly logs -a weave-media | grep --line-buffered custom_llm.request | tee t1-fly.log\nThen open http://localhost:${PORT}`)
})
