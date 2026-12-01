-- Migration 045: server write path for voice session deposits.
--
-- Why. Deposits were only ever written by an operator script
-- (scripts/summarizeVoiceSession.mjs --write), so a new voice session never
-- reached cross-session memory until someone ran it. The media server now
-- generates them when a session ends. This migration gives it — and the
-- script — one transactional write path, a candidate query for the server's
-- sweep, and a durable record of every attempt.
--
-- Three objects:
--
--   1. voice_session_deposit_runs — one row per generation attempt
--      (written / skipped / blocked / failed). The server's log of record for
--      "did a fire happen and what did it write"; also what bounds retries.
--
--   2. insert_voice_session_deposits(...) — the ONE insert transaction for a
--      session-generation. Replaces the psql BEGIN/COMMIT block that lived in
--      scripts/lib/depositsWritePath.mjs: the script now calls this function
--      too, so there is a single implementation. Adds what the script's
--      check-then-act skip could not give: the skip is decided under a
--      per-session advisory lock inside the same transaction as the insert, so
--      a double fire or a retry can never leave two active generations.
--
--   3. voice_sessions_needing_deposits(...) — sessions the sweep should
--      attempt: real, at least one utterance, no active generation, ended (or
--      long silent), and not already failed too many times.
--
-- Both functions are security invoker with execute granted to service_role
-- only. Writes to voice_session_deposits stay service-role only (035); the
-- operator script connects as the database owner, which can execute them.
--
-- Down migration:
--   drop function if exists public.voice_sessions_needing_deposits(interval, interval, integer, integer);
--   drop function if exists public.insert_voice_session_deposits(uuid, jsonb, text, text, boolean);
--   drop table if exists public.voice_session_deposit_runs;
--   (the script's write path then needs the pre-045 psql transaction back.)

-- ========================================================================
-- 1. voice_session_deposit_runs
-- ========================================================================
-- fired_by: 'session_end' = the client's POST after endSession();
--           'sweep'       = the server's periodic sweep.
-- outcome:  'written' wrote generation `generation` with `row_count` rows.
--           'skipped_*' are not failures: QA session, no utterances, or an
--           active generation already exists (also the loser of a race).
--           'blocked_prompt_unregistered' is a configuration fault, not a
--           fault of the session — it never counts toward the retry cap.
--           'failed' is a real failure (model, parse, embed, insert); the
--           error and stage are in `detail`. Only these count toward the cap.
-- prompt_version deliberately has no FK: a blocked run records a version
-- that is, by definition, not in summarization_prompts.

create table public.voice_session_deposit_runs (
  id             uuid        primary key default gen_random_uuid(),
  session_id     uuid        not null references public.voice_sessions(id) on delete cascade,
  fired_by       text        not null check (fired_by in ('session_end', 'sweep')),
  outcome        text        not null check (outcome in (
                   'written',
                   'skipped_qa',
                   'skipped_no_utterances',
                   'skipped_active_generation',
                   'blocked_prompt_unregistered',
                   'failed'
                 )),
  generation     int,
  row_count      int,
  model          text,
  prompt_version text,
  detail         jsonb       not null default '{}'::jsonb,
  created_at     timestamptz not null default now()
);

create index voice_session_deposit_runs_session_created
  on public.voice_session_deposit_runs (session_id, created_at);

alter table public.voice_session_deposit_runs enable row level security;

-- Same ownership-through-session SELECT policy as voice_session_deposits
-- (035). No write policies: rows are written by the service role only.
create policy "voice_session_deposit_runs_select_own" on public.voice_session_deposit_runs
  for select to authenticated using (
    exists (
      select 1 from public.voice_sessions s
      where s.id = session_id and s.user_id = auth.uid()
    )
  );

-- weave_readonly audit pass-through (pattern: 035 §4, 044). The role exists
-- only on prod; no-op on dev.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'weave_readonly') then
    create policy "readonly_audit_select" on public.voice_session_deposit_runs
      for select to weave_readonly using (true);
  end if;
end
$$;

-- ========================================================================
-- 2. insert_voice_session_deposits
-- ========================================================================
-- p_rows: jsonb array of { ordinal, type, body, provenance, embedding },
-- embedding a JSON array of 3072 numbers. A missing or wrong-sized embedding
-- fails the whole call (NOT NULL / halfvec(3072) cast) with nothing written —
-- the generate → embed → insert ordering contract of 035 is enforced here.
--
-- Returns the generation written, or NULL when the call was skipped because
-- the session already has an active generation (and p_regenerate is false).
--
-- One call = one transaction:
--   1. prompt-version check — refuses to write under an unregistered prompt
--   2. per-session advisory lock, held to the end of the transaction
--   3. skip-by-default, or (p_regenerate) supersede every active row
--   4. generation = max + 1
--   5. insert all rows
-- The unique (session_id, generation, ordinal) constraint still backstops.

create or replace function public.insert_voice_session_deposits(
  p_session_id     uuid,
  p_rows           jsonb,
  p_model          text,
  p_prompt_version text,
  p_regenerate     boolean default false
)
returns integer
language plpgsql
security invoker
as $$
declare
  v_generation integer;
begin
  if p_rows is null
     or jsonb_typeof(p_rows) <> 'array'
     or jsonb_array_length(p_rows) = 0 then
    raise exception 'insert_voice_session_deposits: p_rows must be a non-empty jsonb array'
      using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.summarization_prompts where version = p_prompt_version
  ) then
    raise exception 'prompt version % is not registered in summarization_prompts — the running prompt text is unregistered; run --register-prompt first',
      p_prompt_version;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_session_id::text, 0));

  if coalesce(p_regenerate, false) then
    update public.voice_session_deposits
       set superseded_at = now()
     where session_id = p_session_id
       and superseded_at is null;
  elsif exists (
    select 1 from public.voice_session_deposits
     where session_id = p_session_id
       and superseded_at is null
  ) then
    return null;
  end if;

  select coalesce(max(generation), 0) + 1
    into v_generation
    from public.voice_session_deposits
   where session_id = p_session_id;

  insert into public.voice_session_deposits
    (session_id, generation, ordinal, type, body, provenance, embedding, model, prompt_version)
  select
    p_session_id,
    v_generation,
    (r->>'ordinal')::int,
    r->>'type',
    r->>'body',
    nullif(r->'provenance', 'null'::jsonb),
    (r->>'embedding')::extensions.halfvec(3072),
    p_model,
    p_prompt_version
  from jsonb_array_elements(p_rows) as r;

  return v_generation;
end;
$$;

revoke execute on function public.insert_voice_session_deposits(uuid, jsonb, text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.insert_voice_session_deposits(uuid, jsonb, text, text, boolean)
  to service_role;

-- ========================================================================
-- 3. voice_sessions_needing_deposits
-- ========================================================================
-- "Ended" is ended_at older than p_ended_before (the margin lets the
-- session-end fire finish first, and a last in-flight utterance land).
-- A session that never got ended_at (tab closed, crash) qualifies once its
-- newest utterance is older than p_stale_after — there is no client idle
-- timeout, so the window is long on purpose: summarizing a live session
-- would freeze a partial draw under skip-by-default.
-- Sessions with no utterances never qualify; QA sessions never qualify.

create or replace function public.voice_sessions_needing_deposits(
  p_ended_before interval default interval '5 minutes',
  p_stale_after  interval default interval '6 hours',
  p_max_failures integer  default 3,
  p_limit        integer  default 5
)
returns setof uuid
language sql
stable
security invoker
as $$
  select s.id
    from public.voice_sessions s
   where s.session_kind = 'real'
     and exists (
       select 1 from public.voice_utterances u where u.session_id = s.id
     )
     and not exists (
       select 1 from public.voice_session_deposits d
        where d.session_id = s.id and d.superseded_at is null
     )
     and (
       (s.ended_at is not null and s.ended_at < now() - p_ended_before)
       or (
         s.ended_at is null
         and (
           select max(u.ended_at) from public.voice_utterances u where u.session_id = s.id
         ) < now() - p_stale_after
       )
     )
     and (
       select count(*) from public.voice_session_deposit_runs r
        where r.session_id = s.id and r.outcome = 'failed'
     ) < p_max_failures
   order by s.started_at
   limit p_limit;
$$;

revoke execute on function public.voice_sessions_needing_deposits(interval, interval, integer, integer)
  from public, anon, authenticated;
grant execute on function public.voice_sessions_needing_deposits(interval, interval, integer, integer)
  to service_role;
