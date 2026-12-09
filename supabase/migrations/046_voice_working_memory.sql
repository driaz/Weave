-- Migration 046: voice_working_memory, the ElevenLabs Agents endpoint's
-- per-turn working memory in a place both Fly machines reach.
--
-- The custom-LLM endpoint (media-server/src/customLlm/route.ts) carries a
-- call's working memory from one turn to the next: the bullets already
-- surfaced, the node and deposit ids already seen, and the last user
-- utterance's embedding. Until now that lived in a Map in each machine's
-- process, so a call whose requests landed on both machines lost its
-- thread, and so did any call across a restart.
--
-- One row per (session, memory_key). memory_key is the endpoint's own key:
-- sha256 over the session id and the user's utterances so far. ElevenLabs
-- sends two or three requests for the same turn and cancels all but one;
-- each has its own utterance text, so each writes its own row and the next
-- turn reads exactly the row whose utterances match its history. A
-- cancelled request therefore cannot change what the next turn finds.
-- user_turn (how many user utterances the row covers) is for pruning: the
-- endpoint deletes a session's rows older than the previous turn, so a
-- session holds a handful of rows, not one per request.
--
-- Additive: a new table that nothing existing reads or writes. The app's
-- own voice pipeline is not affected.
--
-- Access: written and read by the media server with the service role only.
-- RLS is on and there is no policy for `authenticated` or `anon`, so the
-- browser can neither read nor write it.
--
-- Down migration:
--   drop table if exists public.voice_working_memory;

create table public.voice_working_memory (
  session_id  uuid        not null references public.voice_sessions(id) on delete cascade,
  memory_key  text        not null check (memory_key ~ '^[0-9a-f]{64}$'),
  user_turn   int         not null check (user_turn >= 0),
  -- TurnMemory (media-server/src/customLlm/retrieval.ts): bullets,
  -- seenNodes, seenDeposits, lastUserVector.
  memory      jsonb       not null,
  updated_at  timestamptz not null default now(),
  primary key (session_id, memory_key)
);

alter table public.voice_working_memory enable row level security;

-- weave_readonly audit pass-through (pattern: 035 §4, 044, 045). The role
-- exists only on prod; no-op on dev.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'weave_readonly') then
    create policy "readonly_audit_select" on public.voice_working_memory
      for select to weave_readonly using (true);
  end if;
end
$$;
