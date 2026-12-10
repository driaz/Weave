-- Migration 047: voice_sessions gets a pipeline label and the ElevenLabs
-- conversation id, plus one function that appends to processing_log.
--
-- Why. A voice call can now run on ElevenLabs Agents with the media server
-- as the custom LLM (media-server/src/customLlm/). Such a call has to leave
-- the same records an app call does, and each session has to say which
-- pipeline produced it, so its deposits can be found (and left out) later.
--
-- Three additions, nothing altered or dropped:
--
--   1. voice_sessions.pipeline — 'app' or 'agents'. Null means the row was
--      written by something that does not set it: every row before this
--      migration, and every row the app's own pipeline creates
--      (create_voice_session, 040, inserts a named column list and is not
--      changed here). Null therefore reads as 'app'. The media server sets
--      'agents' when it mints the credentials for an Agents call.
--
--   2. voice_sessions.elevenlabs_conversation_id — ElevenLabs' id for the
--      call (conv_...). It joins the session to ElevenLabs' own record: the
--      transcript the utterances are written from, per-turn latency, cost.
--      One conversation belongs to one session: unique where set.
--
--   3. append_voice_session_processing_log(session, entries, unless_phase) —
--      appends entries to voice_sessions.processing_log in one UPDATE. Two
--      Fly machines serve one call (2026-12-09), and a read-modify-write
--      from each would drop the other's entries; a single statement takes
--      the row lock and concatenates onto whatever is there. When
--      p_unless_phase is given and the log already holds an entry with that
--      phase, nothing is appended: that is what makes the session-end
--      entries write once however many times the end runs.
--      Returns the number of entries appended (0 when skipped, or when the
--      session does not exist).
--
-- The function is security invoker with execute granted to service_role
-- only, as 043 and 045. The browser cannot call it: the app keeps writing
-- its own log through end_voice_session (040), which also appends.
--
-- No new table, so no new readonly_audit_select policy (035 §4, 044, 045,
-- 046): the new columns are covered by whatever voice_sessions already has.
-- weave_readonly gets no execute on the function (revoked from public).
--
-- After applying: regenerate src/types/database.ts.
--
-- Down migration:
--   drop function if exists public.append_voice_session_processing_log(uuid, jsonb, text);
--   drop index if exists public.voice_sessions_elevenlabs_conversation_id_unique;
--   alter table public.voice_sessions
--     drop column if exists elevenlabs_conversation_id,
--     drop column if exists pipeline;

alter table public.voice_sessions
  add column pipeline text
    constraint voice_sessions_pipeline_check
    check (pipeline is null or pipeline in ('app', 'agents')),
  add column elevenlabs_conversation_id text;

create unique index voice_sessions_elevenlabs_conversation_id_unique
  on public.voice_sessions (elevenlabs_conversation_id)
  where elevenlabs_conversation_id is not null;

create or replace function public.append_voice_session_processing_log(
  p_session_id   uuid,
  p_entries      jsonb,
  p_unless_phase text default null
)
returns integer
language plpgsql
security invoker
as $$
declare
  v_updated integer;
begin
  if p_entries is null or jsonb_typeof(p_entries) <> 'array' then
    raise exception 'append_voice_session_processing_log: p_entries must be a jsonb array'
      using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_entries) e where jsonb_typeof(e) <> 'object') then
    raise exception 'append_voice_session_processing_log: every entry must be a json object'
      using errcode = '22023';
  end if;
  if jsonb_array_length(p_entries) = 0 then
    return 0;
  end if;

  -- One statement: a concurrent append waits on the row lock, then both the
  -- condition and the concatenation are evaluated against the row as the
  -- first one left it.
  update public.voice_sessions
     set processing_log = processing_log || p_entries
   where id = p_session_id
     and (
       p_unless_phase is null
       or not processing_log @> jsonb_build_array(jsonb_build_object('phase', p_unless_phase))
     );
  get diagnostics v_updated = row_count;

  return case when v_updated = 0 then 0 else jsonb_array_length(p_entries) end;
end;
$$;

revoke execute on function public.append_voice_session_processing_log(uuid, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.append_voice_session_processing_log(uuid, jsonb, text)
  to service_role;
