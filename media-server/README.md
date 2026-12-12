# weave-media

Background media-processing server for Weave. Receives a node id + URL, downloads
the video via yt-dlp, runs **Gemini 3.1 Flash Lite** (high thinking) for media
analysis, generates a multimodal Gemini Embedding 2 vector that overwrites the
client-side text-only embedding, and writes everything back to Supabase.

This is a **separate deployment** (Fly.io) from the main Vite app. Same git repo,
independent `package.json`, `tsconfig.json`, and `node_modules`.

## Two-tier processing

Branch on ffprobe duration (cutoff: 10 min):

|                | Analysis input            | Embedding input                                  |
| -------------- | ------------------------- | ------------------------------------------------ |
| Under 10 min   | full video + full audio   | trimmed video (2 min) + 2 min audio + transcript + media_analysis |
| Over 10 min    | full audio only           | 2 min audio + transcript + media_analysis (no video) |

Long-form content (podcasts, lectures) is almost always a talking head or
static visual — paying $5+ to send 30 min of video buys no signal the audio
doesn't already carry. Revisit when pricing drops or when a content type
demands it.

Audio is never sampled: at Flash Lite pricing, full audio is under 4¢ even
for a 30-minute podcast.

## Status

Pipeline is implemented end-to-end (download, ffprobe, two-tier ffmpeg,
analysis, embedding, Supabase write-back). Backfill script is still a stub.

## Design decisions (revised after probe + persistence audit)

The implementation spec proposed a few things that were revised after empirical
checks. Captured here so the rationale isn't lost:

### 1. No frame sampling — send the trimmed MP4 directly

The spec proposed sampling video at 1 FPS and sending up to 120 frames as image
parts, with a fallback to 6 keyframes if the per-request image cap was hit.

**Probe result** (`scripts/probe-embedding-multimodal.mjs` in the main repo):
`gemini-embedding-2` accepts `video/mp4` as `inlineData` directly.
A 5-second test MP4 sent as one part returns a 3072-dim vector. So the pipeline
is just: `ffmpeg -t 120 trimmed.mp4` + send. No frame extraction, no 6-image cap
to worry about.

### 2. Server fetches its own transcript via Supadata — does not read from Supabase

The spec proposed reading `nodes.data.transcript` from Supabase, with a 15s
polling fallback if the client hasn't persisted it yet.

**Persistence audit result**: client-side node updates are debounced 500ms, then
saved via a full-board replace RPC. Best case: ~600-800ms after `updateNodeData`.
Worst case: never (if the user navigates away inside the debounce window).
Polling Supabase from the server is a real race we can't engineer around.

Cleanest fix: have the server hit Supadata itself (via the same Netlify function
or directly with the Supadata API key). Costs one duplicate transcript fetch
(rounding error vs. download + ffmpeg + embedding cost).

### 3. No Netlify proxy — server validates Supabase JWT directly

The spec proposed a Netlify function that validates the user's Supabase JWT and
forwards to the Fly server with a shared secret. Two reasons to skip it:

- The Fly server can verify Supabase JWTs natively (Supabase publishes the JWT
  secret; one `jose` call). Removes a hop and a cold-start.
- A shared-secret model means anyone with the secret can request processing
  for any node. Direct JWT verification gives the server real per-user context
  for authorization (verify the requesting user owns the board/node).

If a proxy is wanted later for rate limiting or request logging, it's one new
Netlify function and the server can keep accepting either auth mode.

## Required migration before first run

`src/supabase.ts` calls a `patch_node_data(p_node_id, p_board_id, p_user_id, p_patch)`
RPC defined in [`../supabase/migrations/015_patch_node_data_rpc.sql`](../supabase/migrations/015_patch_node_data_rpc.sql).
Apply it to dev with `supabase db push`, then promote to prod per the
workflow in the root CLAUDE.md before deploying the Fly server. The RPC
is granted to `service_role` only — no client-side callers.

## Local development

```bash
cd media-server
npm install            # creates package-lock.json (commit it)
cp .env.example .env   # fill in Supabase + Gemini + Supadata keys
npm run dev            # tsx watch on src/index.ts
curl http://localhost:3000/health
```

## Deployment

Automatic: a change under `media-server/` that merges to `main` is deployed by
[`.github/workflows/fly-deploy.yml`](../.github/workflows/fly-deploy.yml)
(Markdown-only changes are skipped). It needs the `FLY_API_TOKEN` repository
secret, a deploy token from `fly tokens create deploy -a weave-media`. The
same workflow can be run by hand from the repository's Actions tab. If a
change needs a migration, apply it to prod before merging.

Manual, from this directory, still works and is how secrets are set:

```bash
fly deploy             # uses Dockerfile + fly.toml
fly secrets set SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
                GEMINI_API_KEY=... SUPADATA_API_KEY=... \
                WEAVE_ALLOWED_ORIGINS=https://your-netlify-site.netlify.app
```

`fly.toml` sets `auto_stop_machines = true` and `min_machines_running = 1`:
one machine in the primary region is always up, extra machines stop when
idle. Keep it at 1 — the voice-deposits sweep below is an in-process timer
and only runs while a machine is up.

## Voice-session deposits

When a real voice session ends, the server writes its deposits (the
session-summary rows in `voice_session_deposits` that feed cross-session
memory). Same flow as `scripts/summarizeVoiceSession.mjs --write`, sharing
its logic through `src/deposits/core.mjs`: read transcript → one model call
→ parse → embed each row → one insert transaction
(`insert_voice_session_deposits`, migration 045).

- **Fire (a head start):** the client POSTs `/api/voice-deposits`
  `{ session_id }` with the user's JWT after `endSession()` persists. The server checks the session
  belongs to the caller and has ended, answers 202, waits 20s for a last
  utterance to land, then generates in the background.
- **Sweep:** every 2 minutes (first pass 1 minute after boot) the server asks
  `voice_sessions_needing_deposits` for real sessions that ended over 2
  minutes ago — or never ended and have been silent for 6 hours — with at
  least one utterance and no active generation, and attempts up to 5, one at
  a time. This is the path the feature depends on: deposits land within about
  2 to 5 minutes of a session ending whether or not the fire arrived. The
  fire is only sent after the end-of-session save returns, so closing the
  browser right after ending a session loses it (seen on the first prod
  session); a restart mid-job or a failed model call loses it too. A session
  stops being retried after 3 failed attempts; run the script for it by hand.
- **Never twice:** the insert function skips, under a per-session lock, when
  an active generation exists. The server never regenerates.
- **Not failures:** QA sessions, sessions with no utterances and sessions
  already covered are recorded as skipped and spend no model call.
- **Prompt:** `prompts/voiceSessionSummary.txt` ships in the image; its
  sha256 (first 16 hex) is the prompt version. If that version is not in
  `summarization_prompts` nothing is written and the server logs at error
  level (`deposits.prompt_unregistered` at boot, `blocked_prompt_unregistered`
  per fire). Register with `summarizeVoiceSession.mjs --register-prompt`
  **before** merging a prompt change.
- **Model:** `SUMMARY_MODEL` in `src/deposits/core.mjs`, the one place it is
  named for both the server and the script.
- **Kill switch:** `DEPOSITS_AUTO_ENABLED`. Only the exact value `1` turns
  the endpoint and the sweep on; unset (the default) or anything else, the
  endpoint answers `{ accepted: false, reason: "disabled" }` and the sweep
  never starts.

  ```bash
  fly secrets set DEPOSITS_AUTO_ENABLED=1 -a weave-media   # on
  fly secrets unset DEPOSITS_AUTO_ENABLED -a weave-media   # off
  ```

- **Record:** every attempt is one row in `voice_session_deposit_runs`
  (`fired_by`, `outcome`, `generation`, `row_count`, tokens and error in
  `detail`) and one structured log line (`deposits.fire`, `deposits.written`,
  `deposits.skipped_*`, `deposits.failed`, `deposits.sweep`).

## Agents session records

A voice call on ElevenLabs Agents (the media server is its custom LLM,
`src/customLlm/`) leaves the same records an app call does, written by the
server (`src/agentSessions/`, migration 047). The client still creates the
`voice_sessions` row with `create_voice_session`.

- **Label:** `/api/voice-agent-token` sets `pipeline = 'agents'` and the
  ElevenLabs conversation id on the row when it mints. If it cannot, it
  answers `pipeline: "app"` (`reason: "stamp_failed"`). On the signed-URL
  fallback the mint returns no id; the endpoint takes it from the
  `X-EL-Conversation` header of a token-verified request.
- **Per turn:** the endpoint appends one `custom_llm.turn` entry (and
  `custom_llm.error` entries) to `voice_sessions.processing_log` through
  `append_voice_session_processing_log`, without waiting.
- **End:** the client POSTs `/api/voice-session-end` `{ voice_session_id }`
  with the user's JWT at hang-up. The server answers 202 and, in the
  background, reads the conversation from ElevenLabs
  (`GET /v1/convai/conversations/{id}`), writes `voice_utterances` (a reply
  the user interrupted is stored with the part that was spoken), appends a
  `voice.agents.session_ended` entry holding ElevenLabs' own termination
  reason, sets `ended_at` and `end_reason`, deletes the session's
  `voice_working_memory` rows, starts deposits and fills embeddings.
- **Sweep:** every 2 minutes each machine does the same for Agents sessions
  the client never closed (a closed tab). A session whose conversation never
  becomes readable is ended as `error` after 60 minutes.
- **Never twice:** utterances are written only when the session has none,
  the end entry only when the log has none, `ended_at` only when null.
- **Switch:** one, the Fly secret `VOICE_PIPELINE` (`src/voicePipeline.ts`),
  read on every request. Only the exact value `agents` is on: the token
  route hands out credentials and `/v1/chat/completions` answers. Anything
  else, or unset, is off: the token route answers `pipeline: "app"`
  (`reason: "switch_off"`), so Speak runs the app's own pipeline, and
  `/v1/chat/completions` answers 404. The browser has no setting of its own.

  ```bash
  fly secrets set VOICE_PIPELINE=agents -a weave-media   # voice on Agents
  fly secrets set VOICE_PIPELINE=app -a weave-media      # back to the app's pipeline
  ```

  Setting a secret restarts the machines on the same image (no build, no
  merge, no Netlify deploy); a call in flight is cut. The end route and the
  sweep are not behind the switch, so a call that started is always closed,
  and they act only on rows labelled `agents`. `CUSTOM_LLM_ENABLED` is no
  longer read; the server logs `custom_llm.stale_secret` at start while it
  is still set.

## Scaling considerations

Levers to revisit when load grows past one user dropping the occasional video.
Documented here rather than in `CLAUDE.md` because none of these need
attention until they actually bite.

- **Worst-case latency.** Both Gemini calls retry up to 3× on 503 with
  5/10/20s waits (`src/retry.ts`). A fully-exhausted retry on both adds
  ~70s on top of the normal 30-90s pipeline. If Gemini is down for
  minutes, queued nodes pile that up. No request-shed today.

- **Retry jitter.** The schedule is fixed. Three concurrent pipeline runs
  all retry at exactly +5s / +15s / +35s, hammering Gemini in lockstep
  right when it's already overloaded. If recurring 503 bursts show up,
  add ±20% jitter to the delays in `retryOn503`.

- **Request budgeting.** Every POST to `/process` spawns a fire-and-forget
  `processMedia` — no concurrency cap, no queue. A Fly machine can
  probably absorb 3-5 concurrent runs (yt-dlp + ffmpeg are I/O-bound,
  Gemini is the actual bottleneck). Past that, expect OOM or yt-dlp
  timeouts. Add a Fastify-side semaphore for a quick cap, or move to
  BullMQ + Redis when sustained traffic warrants the operational cost.
