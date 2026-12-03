# Voice on ElevenLabs Agents, step 1: integration read

> **Point-in-time read, 2026-12-03.** Static read of tracked files, ElevenLabs' public docs
> (fetched this day as `.md` pages), the `@elevenlabs/client` 1.39.0 type definitions (unpacked
> in a scratch directory, not installed), and three read-only `GET`s against the ElevenLabs API
> with the cloud session's key: the test agent's settings, the conversation list, one stored
> conversation. No code, migration, Fly, Supabase or ElevenLabs agent change. No prod read was
> needed; the Supabase connector was not used.
> **Repo SHA:** `a72f42c` (`origin/main` after PR #118; `git fetch` ran and the branch head
> equals it).
> **Search space precondition:** absence claims ("the endpoint reads nothing but `messages`")
> cover tracked files at that SHA. Deployed Fly code was not observed. "The docs do not say"
> covers the pages listed in §7 as fetched on this date.
> **Plan:** Notion, "Voice on ElevenLabs Agents: integration plan". This is its step 1.

## 0. Headline findings

| # | Finding |
| - | ------- |
| H1 | **Per-call data has three routes to the custom LLM; the docs confirm "every request" for only one.** Dynamic variables placed in the agent's system prompt are "resolved on every turn" and arrive in the `system` message of every request (also observed: in spike call 2 the system prefix, which includes the agent's prompt, was read from cache on every request). `custom_llm_extra_body` arrives as an `elevenlabs_extra_body` body field, and a custom-LLM request header can be bound to a dynamic variable; for neither do the docs say "on every request". **Unconfirmed; test T1 (§1.5) settles it and is the first task of step 2.** |
| H2 | **The test agent is public and accepts no per-call data today.** Read from its settings: `enable_auth: false`, empty allowlist, `custom_llm_extra_body` override off, every other override off, no request headers, no dynamic variables. Anyone holding the agent id can start a call that bills ElevenLabs minutes and Opus. |
| H3 | **`sttToken.ts` is the right pattern for the client connection**, with three additions: ownership checks on board, edge and session; a Weave-signed session token returned beside the ElevenLabs one; and the pipeline switch. Minting needs the `convai_write` permission on the server's ElevenLabs key (the cloud key got `401 missing the permission convai_write` on both mint endpoints). |
| H4 | **The plan's list of what the spike skips is short by four items:** `voice_utterances` rows (what deposits are generated from), the CONNECTION CONTEXT and NODE CONTENT prompt sections, the RECENT THINKING section on the opener, and orphan-drop by live node ids. Full list with file:line in §3. |
| H5 | **Deposits need no new write path.** The sweep and the generator key on `voice_sessions` + `voice_utterances` only. An Agents session that leaves those rows, with `ended_at`, is picked up by the existing sweep. |
| H6 | **"Key working memory on the session id" is not enough.** ElevenLabs restarts speculative requests for the same turn (about half of all requests). One row per session would let a cancelled request mark items as surfaced before they were spoken. The key has to be session id plus user-turn ordinal. |
| H7 | **Switch: a value the media server serves at runtime (picked, §4).** The app has to ask the media server for an ElevenLabs token anyway; that answer says which pipeline to use. Global, flips with one `fly secrets set`, no build. |
| H8 | **Schema for steps 3 and 4 is three additive changes** (one new table, two nullable columns on `voice_sessions`) plus one optional new function. No column is needed on deposits. Nothing renamed, dropped or repurposed (§5). |

**Stop conditions: none fired.** H4 and H6 add work to steps 2 to 4; they do not change the
step order or contradict the reversibility requirement.

## 1. Per-call data (Q1)

### 1.1 What the endpoint reads today

- Body: only `messages`. `media-server/src/customLlm/route.ts:172` passes `req.body.messages` to
  `readMessages` (`route.ts:80-92`), which splits it into the agent's system text
  (`sessionContext`) and the user/assistant history. No other body field is read.
- Headers: only the shared secret, `X-Weave-LLM-Key` or a bearer token (`route.ts:159-164`).
- Board: `getEnv().boardId`, the Fly secret `CUSTOM_LLM_BOARD_ID` (`route.ts:165-169`,
  `media-server/src/index.ts:398-404`). One board for every call.
- User: none. Deposits are loaded for the board's owner (`media-server/src/customLlm/deps.ts:66-73`).
- Session: none. Working memory is keyed by `memoryKey(boardId, userTexts)`, a hash of the
  board id and the user utterances so far (`route.ts:98-100`, read at `:187`, written at `:213`).
- Anchor edge: none. Whatever the agent's own system prompt says about the edge is carried into
  the prompt as SESSION CONTEXT (`route.ts:111-112`).

### 1.2 The three routes, from the docs

| Route | How the client sets it | What the custom LLM receives | Agent setting required | "Every request"? |
| ----- | ---------------------- | ---------------------------- | ---------------------- | ---------------- |
| **A. Dynamic variable in the system prompt** | `dynamic_variables` in `conversation_initiation_client_data` (SDK: `dynamicVariables`) | The value substituted into the `system` message | The variable must appear as `{{name}}` in the agent's prompt | **Yes, per the docs:** "Variables in the system prompt … are resolved on every turn" ([dynamic variables, Best practices][dv]). Observed too: in spike call 2 the 3,293-token system prefix, which includes the agent's prompt, was read from cache on every request (Session Lineage, 2026-12-03). |
| **B. Extra body** | `custom_llm_extra_body` in the same object (SDK: `customLlmExtraBody`, `BaseConnection.d.ts:92` in `@elevenlabs/client` 1.39.0) | A top-level `elevenlabs_extra_body` object in the chat/completions body ([custom LLM, "Custom LLM Parameters"][cllm]) | **Custom LLM extra body** override, `platform_settings.overrides.custom_llm_extra_body` ([personalization][pers], [get agent][agent]) | **Not stated.** The one example request has an assistant turn and a user turn in it, so it is not the first request of a call, but no sentence says the field is on all of them. |
| **C. Request header bound to a dynamic variable** | `dynamic_variables`, as in A | An HTTP header on the chat/completions request | `custom_llm.request_headers`, whose values may be a string, a secret, an env var or `{ variable_name }` ([get agent, `CustomLlmRequestHeadersValue`][agent]) | **Not stated.** Headers are part of the custom-LLM definition, so per-request is the natural reading, but no page shows a dynamic-variable header on a custom LLM. |

Notes on each field the row asked about:

- **`conversation_initiation_client_data`** is the envelope: one message the client sends when
  the conversation starts, never again ([personalization][pers], [WebSocket API][ws]). It
  carries `dynamic_variables`, `custom_llm_extra_body`, `user_id` and
  `conversation_config_override`. Whether its contents are repeated to the LLM depends on the
  route above, not on the envelope.
- **Dynamic variables** can hold any JSON value. A `secret__` prefix marks one that "should only be used in dynamic variable headers and never
  sent to an LLM provider as part of an agent's system prompt or first message"
  ([dynamic variables, "Secret dynamic variables"][dv]). `system__` variables
  cannot be set by the client; `system__conversation_id` is ElevenLabs' own id for the call.
- **`custom_llm_extra_body`**: the two doc pages describe it differently. Personalization says
  "Extra JSON merged into the request to your custom LLM"; the custom-LLM page shows it nested
  under `elevenlabs_extra_body`. T1 records which.
- **Overrides** are off by default and enabled per field in the agent's Security tab;
  "For most fields, an error will be thrown if an override is provided when that field does not
  have overrides enabled" ([overrides][ovr]). Dynamic variables need no override.
- **`user_id`** is client-supplied, surfaces as `system__user_id`, and "must not be trusted for
  authentication" ([dynamic variables][dv]). The custom-LLM page's example server declares a
  `user_id` body field without explaining who sends it. Not relied on here.

### 1.3 How each of the four values should travel

The four values are the user, the board, the anchor edge and the session id. None of them
should be taken from the client's word, because everything in
`conversation_initiation_client_data` is written by the browser. The design this read
recommends for step 2:

1. The media server mints a **Weave session token** when it mints the ElevenLabs one (§2): a
   compact signed payload with `voice_session_id`, `user_id`, `board_id`, `anchor_edge_id` and
   an expiry, signed with a server-held secret (HMAC). It is built only after the server has
   checked the caller's Supabase JWT and that the board, edge and session belong to that user.
2. The client passes it as the dynamic variable `secret__weave_session`.
3. The agent sends it to the endpoint on **route C**: `request_headers:
   { "X-Weave-Session": { "variable_name": "secret__weave_session" } }`.
4. The endpoint verifies the signature and expiry on every request and takes user, board, edge
   and session from the payload. The Fly secret `CUSTOM_LLM_BOARD_ID` is no longer read.

The token is stateless, so step 2 does not depend on step 3's shared store, and both Fly
machines can verify it. ElevenLabs' own guidance for identity is the same shape: "a signed
token in a `secret__` header variable" ([dynamic variables, Best practices][dv]).

Fallbacks, in order, if T1 shows route C does not deliver:

- **Route B**: the same token in `customLlmExtraBody`. Needs the override on.
- **Route A**: the token in the system prompt as a plain (non-secret) variable, stripped by the
  endpoint before the text reaches Opus. Doc-confirmed to arrive every turn, but the token then
  sits in ElevenLabs' stored prompt and transcript record.

The edge's text (CONNECTION CONTEXT, NODE CONTENT) is too large for a header and should not
come from the client either: the endpoint loads it from Supabase by the ids in the token and
caches it per session (§3, items 9 and 10).

### 1.4 What the test agent allows today

Read with `GET /v1/convai/agents/{id}` on 2026-12-03, agent "Weave Agent Test":

| Setting | Value | Consequence |
| ------- | ----- | ----------- |
| `custom_llm.url` / `api_type` | `https://weave-media.fly.dev/v1` / `chat_completions` | As the spike left it. |
| `custom_llm.request_headers` | `{}` | Route C not configured. |
| `overrides.custom_llm_extra_body` | `false` | Route B is off. Per the overrides page, sending a disabled override normally errors. |
| every `conversation_config_override` field | `false` | No per-call prompt, first message or voice. |
| `dynamic_variable_placeholders` | `{}` | No variables defined. |
| `auth.enable_auth` / `allowlist` | `false` / `[]` | Public agent (H2). |
| `first_message` | non-empty, hand-written for the test edge | ElevenLabs speaks it without calling the endpoint, so the endpoint never produces the opener. |
| `turn.speculative_turn` | `true` | The source of the cancelled requests (about half of all requests in the spike). |
| `conversation.max_duration_seconds` | `1800` | Calls end at 30 minutes. The app has no cap. |
| tools | `end_call` | Sent in `tools` on every request; the endpoint ignores `tools`, so it is inert. |
| `privacy.record_voice` / `retention_days` | `true` / `730` | ElevenLabs keeps call audio and transcripts for two years. The app's own pipeline stores no audio. |
| post-call webhook | none | No server-side end-of-call signal configured. |

One stored conversation (the 2026-12-03 01:13 call) shows what ElevenLabs records per call:
`conversation_initiation_client_data` with `custom_llm_extra_body: {}`, a `user_id`, and
`dynamic_variables` holding the `system__` values including `system__conversation_id`;
`metadata.termination_reason: "Client disconnected: 1001"`; per-turn `interrupted` flags
(1 of 27 turns). It does not record what was sent to the custom LLM.

### 1.5 The test that settles it (T1)

Not runnable in this read: it needs an agent settings change and a logging change.

- **Setup.** On a test agent: turn on the Custom LLM extra body override; add request headers
  `X-Weave-Session` → `secret__weave_session` and `X-EL-Conversation` →
  `system__conversation_id`; put `{{weave_probe}}` in the system prompt. On the endpoint: add to
  the `custom_llm.turn` line (`route.ts:296-325`) the body's top-level keys, the keys of
  `elevenlabs_extra_body`, and whether each header was present. Start one call from a script
  with a signed URL, sending `customLlmExtraBody`, `dynamicVariables` and `userId`. The
  dashboard preview cannot send an extra body.
- **Pass.** Every request of the call carries the value on the route under test: the first
  request, each spoken turn, and each cancelled speculative start.
- **Also read off the same log:** whether `secret__` and `system__` variables resolve in
  custom-LLM headers; whether the extra body is nested or merged; whether a `user_id` body field
  is sent.

## 2. Client connection and auth (Q2)

### 2.1 Starting a private conversation

- An agent is private when `platform_settings.auth.enable_auth` is `true`: "starting a
  conversation with an agent will require a signed token" ([get agent, `AuthSettings`][agent]).
  Signed tokens and a hostname allowlist are alternatives; the docs say not to set both
  ([agent authentication][auth]).
- The server exchanges its API key for a short-lived credential; the browser never sees the key.
  Two forms:

| | WebSocket | WebRTC |
| - | --------- | ------ |
| Server call | `GET /v1/convai/conversation/get-signed-url?agent_id=…` ([ref][signed]) | `GET /v1/convai/conversation/token?agent_id=…` ([ref][token]) |
| Returns | `signed_url` (`wss://…&conversation_signature=…`) | `token` and `conversation_id` |
| Conversation id at mint time | Only with `include_conversation_id=true`, which also makes the signature single-use | Always |
| Expiry | 15 minutes to *start*; an open conversation is not closed when it lapses ([agent authentication][auth]) | **Not stated in the docs. Unconfirmed.** |
| Client | `startSession({ signedUrl })` | `startSession({ conversationToken })` |
| SDK default | Text-only conversations | Voice conversations ([React SDK][react]) |

- Both mint calls need the `convai_write` permission on the key. Observed: the cloud session's
  key (which has Agents read) got `401 … missing the permission convai_write` on both. Whether
  Fly's `ELEVENLABS_API_KEY` has it was not checked (no Fly access from a cloud session).
- The client learns the conversation id from the `conversation_initiation_metadata` event
  ([WebSocket API][ws]) or `getId()` ([React SDK][react]).
- Recommendation for step 2: mint the WebRTC token. It is the SDK's default for voice and
  always returns the conversation id, which the server stores on the session row (§5). Its
  expiry is the open item; the signed URL is the documented fallback.

### 2.2 Does the `sttToken.ts` pattern fit?

Yes. `media-server/src/sttToken.ts:62-93` already does the same exchange for speech-to-text:
bearer Supabase JWT → `verifyUserToken` (`media-server/src/auth.ts:21-31`) → server-side call
with `xi-api-key` and a 5 s timeout (`sttToken.ts:21-49`) → `{ token }` with
`Cache-Control: no-store`, upstream error body logged and not returned. The STT token is
single-use and expires in 15 minutes (`sttToken.ts:3-6`), the same window as a signed URL.

What a voice-agent token route needs beyond that:

1. **Request body**: board id, anchor edge id (or the launch hint), `voice_session_id`.
2. **Ownership checks with the service-role client**, which bypasses RLS: the session, board and
   edge must belong to the JWT's user. `media-server/src/deposits/depositsRoute.ts:53-59` is
   the existing example (someone else's session and a missing one get the same 404).
3. **The Weave session token** of §1.3, returned beside the ElevenLabs token.
4. **The pipeline switch** (§4): the same route answers "use the current pipeline" when the
   switch says so.

### 2.3 Telling a real Weave call from anyone else

Today the endpoint trusts one shared secret (`route.ts:159-164`) and reads deposits for the
board's owner, whoever is calling (`deps.ts:66-73`). Three layers close that:

| Layer | Proves | Exists? |
| ----- | ------ | ------- |
| Shared secret on the custom-LLM request (the agent's `api_key`) | The request comes from our agent's configuration | Yes |
| `enable_auth: true` on the agent | The conversation was started with a credential our server minted for a signed-in user | **No** (H2) |
| Weave session token verified per request | Which user, board, edge and session this request belongs to; deposits are then read for that user | No; step 2 |

`system__user_id` and anything else the client can set are not a layer.

## 3. What the app's voice session does that the endpoint skips (Q3)

Tag = the plan step that restores it. "Present" = the endpoint already does it. "Not needed" =
ElevenLabs takes it over. "5" = belongs to the client, outside steps 2 to 4.

### 3.1 Session records

| # | What the app does | Where | Endpoint today | Tag |
| - | ----------------- | ----- | -------------- | --- |
| 1 | Creates the `voice_sessions` row before the pipeline starts, via the `create_voice_session` RPC | `src/services/voice/voiceSessionManager.ts:70`; `voiceSessionController.ts:249-262`; `src/persistence/voiceSessions.ts:28`; migration `040:43-55` | Nothing | 4 |
| 2 | Records the anchor edge: `anchor_edge_id`, or a hint the RPC resolves server-side and logs as `launch.anchor_edge_*` | `src/components/EdgeDetailPopup.tsx:330-337`; `040:68-143` | Nothing | 4 |
| 3 | Stores a board snapshot (node ids, positions, 200-char previews, edges) | `EdgeDetailPopup.tsx:347-350`; `src/services/voice/boardSnapshot.ts:28` | Nothing | 4 |
| 4 | Sets `session_kind` real/qa from the page hostname | `voiceSessionController.ts:259-261`; `deriveSessionKind.ts:30` | Nothing | 4 |
| 5 | Writes one `voice_utterances` row per user and assistant turn: index, start/end timestamps, "Begin." sentinel stripped, embedding filled in the background | `vadController.ts:1771-1789`, `:2182-2198`; `voiceSessionController.ts:275-327`, `:178-236`; `src/persistence/voiceUtterances.ts:112-137` | Nothing | 4 (**not in the plan**) |
| 6 | Leaves interrupted assistant turns unrecorded | `vadController.ts:2175-2181` | n/a | 4 |
| 7 | Mirrors every logger event into an in-memory `processing_log` buffer | `voiceSessionLogger.ts:111-120`; `voiceSessionController.ts:168-176` | One `custom_llm.turn` line to Fly stdout (`route.ts:296-325`), which Fly does not retain | 4 |
| 8 | Per-turn timings in that log: `voice.embed.inline` (`vadController.ts:1729`), `voice.retrieval.band` (`:793`), `voice.retrieval.rpc_timing` (`:891`), `voice.retrieval.deposit_band` (`:990`), `voice.turn.context_manifest` (`:1068`), `voice.claude.request_sent` / `first_delta` / `first_text_delta` / `response_complete` (`conversationOrchestrator.ts:122`, `:181`, `:186`, `:233`), `voice.turn.processing_complete` with audible latency (`:2153`), `voice.turn.completed` (`:2170`) | as listed | `custom_llm.turn` has the equivalents (`embedMs`, `retrievalMs`, `firstTokenMs`, `opusFirstTextMs`, `streamEndMs`, usage, counts) but writes them nowhere durable | 4 |
| 9 | Timings for silence timer, STT, TTS segments and the audio multiplexer (`voice.vad.*` `vadController.ts:1296-1423`, `voice.stt.*` `:1575-1652`, `voice.tts.*` `:2001-2122`, `voice.mux.*` `:2137-2309`) | as listed | Nothing | Not needed: ElevenLabs measures its own legs per turn (`convai_ttf_audio_since_silence` and others, in its conversation record) |
| 10 | Ends the row: `ended_at`, `end_reason`, log appended after any server entries, via `end_voice_session` | `vadController.ts:553`, `:2518-2535`; `voiceSessionController.ts:333-342`; `voiceSessions.ts:55`; `040:160-188` | Nothing | 4 |
| 11 | Tracks `voice.session.started` / `voice.session.ended` in `weave_events` with `voice_session_id` | `voiceSessionLogger.ts:47-50`, `:87-104`; `vadController.ts:458`, `:563`; `src/services/eventTracker.ts:30-43`; migration `025:37` | Nothing | 5 (client events; the endpoint has no reason to write them) |

Only `user_closed` and `error` are ever written as `end_reason` (`vadController.ts:553`); the
check constraint also allows `idle_timeout` (`022:38-39`), which nothing sets.

### 3.2 Prompt and retrieval

| # | What the app does | Where | Endpoint today | Tag |
| - | ----------------- | ----- | -------------- | --- |
| 12 | Puts the edge in the prompt: CONNECTION CONTEXT (label and explanation) and NODE CONTENT (both nodes' analysed text) | `EdgeDetailPopup.tsx:334-335`; `voiceContext.ts:12-34`; `buildSystemPrompt.ts:70-95` | Whatever the agent's system prompt says, as SESSION CONTEXT (`route.ts:111-112`); for the spike it was pasted by hand | 2 (**not in the plan**) |
| 13 | Adds RECENT THINKING (latest profile snapshot) to the opener only | `vadController.ts:626-646` | Nothing | 2 (**not in the plan**) |
| 14 | Opens from the edge: the opener's query vector is the anchor edge's stored embedding; a synthetic "Begin." user turn with the opening cadence | `vadController.ts:682-689`; `retrievalContext.ts:101-118`; `vadController.ts:1858-1866` | An opener has no user text, so it runs with no retrieval (`route.ts:176-178`, `:194`); on the test agent ElevenLabs speaks a fixed `first_message` and the endpoint is not called at all | 2 |
| 15 | Excludes the edge's two endpoints and their direct neighbours from the node band | `vadController.ts:860-863`; `src/utils/retrievalExclusions.ts:23-42`; `retrievalContext.ts:179` | `p_excluded_node_ids: []` (`media-server/src/agentRecallDeps.ts:24`) | 2 |
| 16 | Drops embeddings of deleted nodes by passing the live node ids | `EdgeDetailPopup.tsx:346`; `vadController.ts:880`; `retrievalContext.ts:182` | `p_live_node_ids: null` (`agentRecallDeps.ts:25`) | 2 (**not in the plan**) |
| 17 | Node band: floor 0.5, cap 6, 0.65/0.35 blend with the prior user turn, once-per-session novelty | `retrievalContext.ts:37-47`, `:129-135`, `:207-212`; `vadController.ts:814-819`, `:1746-1750` | Ported: `media-server/src/customLlm/retrieval.ts:7-11`, `:56-59`, `:126-138`; `route.ts:205-208` | Present |
| 18 | Deposit band: top 6, no floor, straight into working memory; the caller's own deposits under RLS; at the opener it runs in the background | `vadController.ts:941-946`, `:1019-1038`, `:727-750`; `depositRetrieval.ts:43`, `:135-139` | Ported (`retrieval.ts:79-85`, `route.ts:201`, `:209`), but for the board owner (`deps.ts:66-73`) and not at the opener | 2 |
| 19 | Working memory: one store per session in the controller; RELATED MATERIAL this turn, SURFACED THIS SESSION from the next; 8,000-char guard | `vadController.ts:357`, `:372`, `:385`; `retrievalContext.ts:357-404`, `:424-443` | Same bands and bytes (`retrieval.ts:126-177`) in a per-machine `Map` keyed by a hash of board + user utterances, 30-minute TTL, 500 entries (`route.ts:98-100`, `:187`, `:213`; `deps.ts:29-47`; `media-server/src/index.ts:424`) | 3 |
| 20 | Logs each working-memory admission and overflow | `vadController.ts:835-841` | Counts only (`route.ts:318`) | 4 |
| 21 | Speculative retrieval while the silence timer runs | `retrievalSpeculation.ts:15-30` | Nothing | Not needed: ElevenLabs sends speculative LLM requests itself (`turn.speculative_turn`) |
| 22 | Same model and request settings | `conversationOrchestrator.ts:12`, `:131-133` | `route.ts:24-25`, `:221-224` | Present |

### 3.3 Deposits at session end

| # | What the app does | Where | Endpoint today | Tag |
| - | ----------------- | ----- | -------------- | --- |
| 23 | After `ended_at` is saved, tells the media server the session ended | `voiceSessionController.ts:355-366`; `depositsTrigger.ts:28-60` | Nothing | 4 |
| 24 | Server checks the caller owns the session and that it has ended, waits 20 s, generates | `media-server/src/deposits/depositsRoute.ts:37-79` | n/a | Present (same server) |
| 25 | Sweep every 2 minutes, behind `DEPOSITS_AUTO_ENABLED`: real sessions with at least one utterance, no active generation, ended more than 2 minutes ago (or silent for 6 hours) | `media-server/src/index.ts:445`, `:481-489`; `depositsSweep.ts:56-85`; `depositStore.ts:14-21`, `:115`; migration `045:200-236` | n/a | Present |
| 26 | Generator reads the transcript from `voice_utterances` and skips QA sessions | `depositStore.ts:59`; `generateDeposits.ts:168-170` | n/a | Present |

So step 4 has nothing to build on the deposit side (H5). It has to leave a `voice_sessions`
row with `ended_at` and the session's `voice_utterances`; the sweep then writes the deposits
within about four minutes, and the session-end fire stays an optional head start.

### 3.4 What ElevenLabs takes over (not needed)

VAD and the fixed silence timer (`vadController.ts:1296-1423`); speech-to-text (`sttScribe.ts`,
`sttStreamClient.ts`, `sttClient.ts`, `/api/stt` at `media-server/src/index.ts:246`, `/api/stt-token`); the
short-turn gate (`sttGate.ts:17`); sentence chunking, TTS and the PCM multiplexer
(`sentenceSegmenter.ts`, `ttsStreamClient.ts`, `pcmMultiplexer.ts`, `/api/tts-stream` at
`media-server/src/index.ts:95`); interruption, which in the app is the Stop button only (`vadController.ts:492-530`).
The UI state machine (`voiceSessionStore.ts`, `src/hooks/useVoiceSession.ts:13-15`) stays and
gets a second driver in step 5.

### 3.5 Three decisions this leaves for steps 2 and 4

- **The opener (step 2).** With an empty `first_message` the agent "waits for the user to start
  the discussion" ([get agent][agent]), so the endpoint is not asked for an opener. Two ways to
  get the app's behaviour: the client sends "Begin." as a `user_message` right after connecting,
  which "will prompt the agent to take its turn" ([React SDK][react]) and which `readMessages`
  already treats as the opening trigger (`route.ts:29`, `:176-178`); or the server generates the
  opener when it mints the token and passes it as a `first_message` override. The first needs no
  override and keeps the opener on the endpoint. Untested.
- **Who creates the session row (step 4).** `create_voice_session` is `security invoker` and
  takes the user from `auth.uid()` (`040:55`, `:68`), so the service role cannot call it on a
  user's behalf. Simplest: the client keeps calling it exactly as now, then sends the session id
  to the token route, which checks ownership and stamps the pipeline label. Anchor resolution
  and `session_kind` then stay identical on both pipelines. If the server creates the row
  instead, it has no hostname to derive `session_kind` from and the default is `real`.
- **Who writes utterances (step 4).** The endpoint sees generated text, not what was heard: an
  interrupted reply reaches it in full, and cancelled speculative requests look like turns.
  ElevenLabs' transcript is the record of what was spoken. Options: the server pulls it when the
  session ends (`GET /v1/convai/conversations/{id}`, needs Agents read on the Fly key), a
  post-call webhook (HMAC-signed, workspace setting, [docs][postcall]), or the client writes
  rows from SDK events through the existing `recordUtterance`. Lean: server pull at session end,
  because it does not depend on the tab staying open (the missed fire of 2026-12-01).

## 4. Where the runtime switch lives (Q4)

A `VITE_` variable is out: Netlify bakes it into the bundle.

| | localStorage flag | Value the media server serves | Supabase row |
| - | ----------------- | ----------------------------- | ------------ |
| Existing pattern | `weave.sttScribe` (`sttScribe.ts:23`, read at `:49-55`), `weave.speculativeRetrieval` (`retrievalSpeculation.ts:15`, `:23-30`), `weave.voice.logLevel` (`voiceSessionLogger.ts:52-60`) | Env read at request time: `getEnv` (`media-server/src/index.ts:398-404`), `depositsOn` (`media-server/src/index.ts:445`) | None. No settings or flags table in `supabase/migrations` |
| Who flips it | Whoever has devtools open on that browser | Daniel: `fly secrets set` from his machine | Daniel: SQL editor on prod, or a new in-app control |
| How fast | Next Speak click | Fly restarts both machines with the same image, roughly a minute; next Speak click after that | Next Speak click (or within a cache window if the server reads it) |
| Scope | One browser profile | Global: every device and user | Global or per user, by design |
| Can it pull everyone back after cutover? | No. A default of "agents" in code needs a deploy to undo | Yes | Yes |
| Cost | None | None: the app must call the media server for the ElevenLabs token anyway | A migration, RLS, a types regen, and a prod write on every flip |
| Risk | Devices drift apart; a stale flag is invisible | The restart drops calls in flight on either pipeline | A table for one value; a cloud session cannot flip it on prod |

**Pick: the value the media server serves.** A Fly secret (working name `VOICE_PIPELINE`) read
at request time by the token route of §2.2. The route answers either "agents" with the tokens,
or "app". The client asks on Speak and starts whichever pipeline it is told.

Why:

- It is the only option that is both global and free. The Agents path cannot start without
  that server round trip, so the switch adds no request to it.
- It fails toward the current pipeline. Secret unset, route erroring, token mint failing or
  `CUSTOM_LLM_ENABLED` off: the client starts the app's pipeline, before the mic opens.
- It matches how the two existing kill switches are flipped (`CUSTOM_LLM_ENABLED`,
  `DEPOSITS_AUTO_ENABLED`), so reversing is one familiar command and no build.
- localStorage alone cannot meet "after cutover, voice can go back quickly": it cannot reach
  other devices.

Two things to carry into step 5:

- `fly secrets set` restarts the machines. That is not a deploy (no build, no merge, no
  Netlify), but a call in flight is cut. If that proves too blunt, the upgrade is the server
  reading the value from a Supabase row with a short cache; that is the third column and needs
  a migration.
- For step 6's side-by-side comparison a per-device override is useful: a localStorage flag in
  the existing pattern that can always force "app", and can ask for "agents" only when the
  server allows it. It is a testing aid; the server value stays the one switch.

## 5. Schema for steps 3 and 4 (Q5)

Checked against `supabase/migrations/` (latest `045`) and `MIGRATIONS.md`. The next free number
is 046. Nothing below was written or applied.

| # | Change | Step | Kind | Additive? |
| - | ------ | ---- | ---- | --------- |
| S1 | New table for working memory, one row per `(session_id, user_turn)`: the `TurnMemory` JSON (`retrieval.ts:46-51`: bullets, seen node ids, seen deposit ids, last user vector), `session_id → voice_sessions on delete cascade`, `updated_at`. RLS on, no policies for `authenticated` (service role only), `readonly_audit_select` behind the prod-only role guard as in `035:112-125` and `045:78-95` | 3 | New table | Yes |
| S2 | `voice_sessions.pipeline text null`, with `check (pipeline is null or pipeline in ('app','agents'))`. Null means "before the label existed", which is the app's pipeline | 4 | Nullable column | Yes |
| S3 | `voice_sessions.elevenlabs_conversation_id text null`, with a partial unique index where not null. Joins a session to ElevenLabs' record (latency metrics, transcript, cost) | 4 | Nullable column | Yes |
| S4 | Optional: a function that appends entries to `voice_sessions.processing_log` atomically, on the model of `append_node_processing_log` (`043`). Without it two machines doing read-modify-write can drop each other's entries | 4 | New function | Yes |

Why S1 is keyed on the turn as well (H6): the endpoint reads the memory left by the turns
before this one and writes this turn's (`route.ts:187`, `:213`). ElevenLabs sends two or three
requests for the same turn and cancels all but one. Today each lands on its own hash key, so a
cancelled request cannot touch the chain. With one row per session, a cancelled request would
overwrite it and the real request would find this turn's items already marked as surfaced. With
`(session_id, user_turn)`, the request for turn N reads row N-1 and upserts row N, and a
restart of turn N simply overwrites its own row. The turn ordinal is stable across restarts:
ElevenLabs re-sends earlier turns unchanged (Session Lineage, 2026-12-03 cont. 2) and the
endpoint already logs it (`route.ts:303`). A no-schema alternative exists (pin every request to
one Fly machine with a static `fly-force-instance-id` request header on the agent), but it
keeps memory in one process and loses it on every restart, including a switch flip.

Why the old pipeline is untouched by each:

- S1: a table nothing existing reads.
- S2, S3: `create_voice_session` inserts with an explicit column list (`040:143`), so new
  nullable columns stay null on its rows; `end_voice_session` updates named columns
  (`040:183-188`); `real_voice_session_deposits` selects `d.*` from deposits only (`036:43-60`).
  The generated types need a regen after the migration (`src/types/database.ts`), as after 045.
- S4: a new function; `end_voice_session` already appends the client's buffer after whatever
  the server logged (`040:160-188`).

**Deposits need no label column.** A deposit belongs to a session by `session_id`
(`035:63-76`), so the session's label reaches it through a join, exactly as `session_kind`
does in `real_voice_session_deposits` (`036:54-60`). Excluding Agents deposits later is a
filter or a new view over that join; no row changes and nothing is deleted. A denormalised
column on `voice_session_deposits` would be additive as a column, but rows are immutable after
insert (`035` header contract), so setting it means replacing the body of
`insert_voice_session_deposits` (`045:118-181`). That is a change to an existing object for no
gain.

Things that look like schema changes and are not:

- **`end_reason`.** The check allows `user_closed`, `idle_timeout`, `error` (`022:38-39`).
  Agents calls can also end by the 30-minute cap, a silence timeout or the `end_call` tool.
  Widening the check means dropping and re-adding a constraint, which is outside "new table or
  nullable column". Map to the three existing values and put ElevenLabs' `termination_reason`
  verbatim in a `processing_log` entry.
- **`voice_utterances`.** No change. `started_at` and `ended_at` are `not null` (`022:74-75`),
  so an Agents writer must supply both; `embedding` is nullable (`024:19-20`).
- **`weave_events`.** No change; `voice_session_id` exists (`025:37`).
- **`session_kind`.** No change (`036:33-34`).

Every migration push is Daniel's, dev first, prod before the code that depends on it.

## 6. Left unconfirmed

| # | Question | Why open | What settles it |
| - | -------- | -------- | --------------- |
| U1 | Is `elevenlabs_extra_body` on every chat/completions request, including cancelled speculative ones? | Docs show one mid-call example and no rule | T1 (§1.5) |
| U2 | Do custom-LLM request headers bound to a dynamic variable arrive on every request, and do `secret__` and `system__` variables resolve there? | The agent schema allows the binding; no page shows it on a custom LLM | T1 |
| U3 | Is the extra body nested under `elevenlabs_extra_body` or merged at the top level? | The two doc pages differ | T1 |
| U4 | How long is a WebRTC conversation token valid? | Not in the docs; the cloud key cannot mint one (`convai_write`) | Mint one with a key that can and read the token's expiry |
| U5 | Does Fly's `ELEVENLABS_API_KEY` have `convai_write` (to mint) and Agents read (to pull transcripts)? | No Fly access from a cloud session | Daniel, in the ElevenLabs key settings |
| U6 | Does a client `user_message` of "Begin." before anyone has spoken make the agent take the first turn through the custom LLM? | Docs say a user message prompts the agent's turn; not tried as an opener | One call in step 2 |

## 7. Sources

Code: as cited, at `a72f42c`.

ElevenLabs docs, fetched 2026-12-03:

- [Integrate your own model][cllm]
- [Personalization][pers]
- [Dynamic variables][dv]
- [Overrides][ovr]
- [Agent authentication][auth]
- [Get signed URL][signed]
- [Get conversation token][token]
- [Get agent][agent] (the settings schema: `AuthSettings`, `CustomLlm`,
  `CustomLlmRequestHeadersValue`, `ConversationInitiationClientDataConfigOutput`)
- [React SDK][react], [JavaScript SDK][js]
- [Agent WebSockets][ws]
- [Post-call webhooks][postcall]

ElevenLabs API, read-only: the test agent's settings, the conversation list, one conversation.
Two mint calls were attempted to read token shape and expiry; both were refused for lack of
`convai_write` and nothing was created.

`@elevenlabs/client` 1.39.0 depends on `livekit-client` and `@elevenlabs/types`;
`@elevenlabs/react` 1.25.0 re-exports the client. Relevant to the dependency decision in step 5.

## 8. Follow-ups (not started)

Steps 2 to 6 of the plan, with what this read adds to each.

**Before step 2, Daniel's:**

- Turn on `enable_auth` for whichever agent the app will use (H2), and decide test agent or a
  production one.
- Check the Fly key's permissions (U5).
- Decide on the agent's audio recording and 730-day retention, and on the 30-minute cap (§1.4).

**Step 2 (board, edge and user per call):**

- Run T1 first; choose route C, B or A from its result.
- Token route on the `sttToken.ts` pattern, with ownership checks and the Weave session token.
- The endpoint builds CONNECTION CONTEXT, NODE CONTENT and RECENT THINKING server-side, computes
  exclusions and live node ids from the board, uses the edge's stored embedding for the opener,
  and reads deposits for the session's user (§3.2, items 12 to 16 and 18).
- Settle the opener (U6).

**Step 3 (working memory):** S1, keyed on session and turn.

**Step 4 (session records):** S2, S3 and optionally S4; who creates the row and who writes
utterances (§3.5); per-turn entries from `custom_llm.turn` into `processing_log`; `end_reason`
mapping. No deposit code.

**Step 5 (client):** the SDK dependency (Daniel's decision); the switch read on Speak with
fallback to the app's pipeline; `weave_events` session events; the per-device override.

**Step 6:** as planned, including the flip-back test.

[cllm]: https://elevenlabs.io/docs/eleven-agents/customization/llm/custom-llm
[pers]: https://elevenlabs.io/docs/eleven-agents/customization/personalization
[dv]: https://elevenlabs.io/docs/eleven-agents/customization/personalization/dynamic-variables
[ovr]: https://elevenlabs.io/docs/eleven-agents/customization/personalization/overrides
[auth]: https://elevenlabs.io/docs/eleven-agents/customization/authentication
[signed]: https://elevenlabs.io/docs/eleven-agents/api-reference/conversations/get-signed-url
[token]: https://elevenlabs.io/docs/eleven-agents/api-reference/conversations/get-webrtc-token
[agent]: https://elevenlabs.io/docs/eleven-agents/api-reference/agents/get
[react]: https://elevenlabs.io/docs/eleven-agents/libraries/react
[js]: https://elevenlabs.io/docs/eleven-agents/libraries/java-script
[ws]: https://elevenlabs.io/docs/eleven-agents/api-reference/eleven-agents/websocket
[postcall]: https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks
