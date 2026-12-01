-- Check for migration 045 (voice session deposit writes). Read-your-own-writes
-- only: everything happens inside one transaction that ends in ROLLBACK, so
-- the database is left exactly as it was.
--
-- Run it against a database that has 045 applied (dev first):
--
--   psql "<db url>" -X -v ON_ERROR_STOP=1 -f scripts/045_check_deposit_writes.sql
--
-- Success prints one line:  045 check: all assertions passed
-- Any failed assertion raises, psql exits non-zero, and nothing is kept.
--
-- It needs at least one existing voice_sessions row (it clones one for its
-- throwaway sessions, so it never has to know every column of the table).

begin;

do $check$
declare
  v_user     uuid;
  v_s1       uuid := gen_random_uuid();  -- real, ended 10 min ago, 2 utterances
  v_s2       uuid := gen_random_uuid();  -- real, ended 10 min ago, no utterances
  v_s3       uuid := gen_random_uuid();  -- qa,   ended 10 min ago, 1 utterance
  v_s4       uuid := gen_random_uuid();  -- real, never ended, last utterance 7h ago
  v_s5       uuid := gen_random_uuid();  -- real, never ended, last utterance 1h ago
  v_s6       uuid := gen_random_uuid();  -- real, ended 1 min ago, 1 utterance
  v_ids      uuid[];
  v_version  text := 'chk0450000000000';
  v_vec      jsonb := to_jsonb(array_fill(0.25::float8, array[3072]));
  v_rows     jsonb;
  v_gen      integer;
  v_n        integer;
  v_raised   boolean;
  v_sig_ins  text := 'public.insert_voice_session_deposits(uuid, jsonb, text, text, boolean)';
  v_sig_cand text := 'public.voice_sessions_needing_deposits(interval, interval, integer, integer)';
begin
  select user_id into v_user from voice_sessions limit 1;
  if v_user is null then
    raise exception '045 check: no voice_sessions row to clone — cannot run here';
  end if;

  -- Throwaway sessions, cloned from an existing row.
  insert into voice_sessions
  select (jsonb_populate_record(null::voice_sessions,
            to_jsonb(s) || jsonb_build_object(
              'id', x.id, 'session_kind', x.kind, 'ended_at', x.ended_at,
              'started_at', now() - interval '1 day'))).*
    from (select * from voice_sessions limit 1) s,
         (values
            (v_s1, 'real', now() - interval '10 minutes'),
            (v_s2, 'real', now() - interval '10 minutes'),
            (v_s3, 'qa',   now() - interval '10 minutes'),
            (v_s4, 'real', null::timestamptz),
            (v_s5, 'real', null::timestamptz),
            (v_s6, 'real', now() - interval '1 minute')
         ) as x(id, kind, ended_at);

  insert into voice_utterances (session_id, user_id, speaker, text, utterance_index, started_at, ended_at)
  values
    (v_s1, v_user, 'user',      'check one', 0, now() - interval '20 minutes', now() - interval '19 minutes'),
    (v_s1, v_user, 'assistant', 'check two', 1, now() - interval '18 minutes', now() - interval '17 minutes'),
    (v_s3, v_user, 'user',      'check qa',  0, now() - interval '20 minutes', now() - interval '19 minutes'),
    (v_s4, v_user, 'user',      'check old', 0, now() - interval '8 hours',    now() - interval '7 hours'),
    (v_s5, v_user, 'user',      'check new', 0, now() - interval '2 hours',    now() - interval '1 hour'),
    (v_s6, v_user, 'user',      'check now', 0, now() - interval '5 minutes',  now() - interval '4 minutes');

  v_rows := jsonb_build_array(
    jsonb_build_object('ordinal', 1, 'type', 'deposit',   'body', 'check deposit',   'provenance', null, 'embedding', v_vec),
    jsonb_build_object('ordinal', 2, 'type', 'open_edge', 'body', 'check open edge', 'provenance', null, 'embedding', v_vec)
  );

  -- 1. Unregistered prompt version: raises, writes nothing.
  v_raised := false;
  begin
    perform insert_voice_session_deposits(v_s1, v_rows, 'check-model', v_version);
  exception when others then
    v_raised := sqlerrm like '%is not registered in summarization_prompts%';
  end;
  if not v_raised then raise exception '045 check 1: unregistered prompt version was not refused'; end if;
  select count(*) into v_n from voice_session_deposits where session_id = v_s1;
  if v_n <> 0 then raise exception '045 check 1: % rows written under an unregistered prompt', v_n; end if;

  insert into summarization_prompts (version, body) values (v_version, 'check prompt body');

  -- 2. First write: generation 1, both rows, embedding stored.
  v_gen := insert_voice_session_deposits(v_s1, v_rows, 'check-model', v_version);
  if v_gen is distinct from 1 then raise exception '045 check 2: expected generation 1, got %', v_gen; end if;
  select count(*) into v_n from voice_session_deposits
   where session_id = v_s1 and generation = 1 and superseded_at is null
     and embedding is not null and model = 'check-model' and prompt_version = v_version;
  if v_n <> 2 then raise exception '045 check 2: expected 2 active rows, found %', v_n; end if;

  -- 3. Skip-by-default: a second call returns NULL and writes nothing.
  v_gen := insert_voice_session_deposits(v_s1, v_rows, 'check-model', v_version);
  if v_gen is not null then raise exception '045 check 3: second call wrote generation % instead of skipping', v_gen; end if;
  select count(*) into v_n from voice_session_deposits where session_id = v_s1;
  if v_n <> 2 then raise exception '045 check 3: expected 2 rows after the skip, found %', v_n; end if;

  -- 4. Regenerate: generation 2 active, generation 1 superseded.
  v_gen := insert_voice_session_deposits(v_s1, v_rows, 'check-model', v_version, true);
  if v_gen is distinct from 2 then raise exception '045 check 4: expected generation 2, got %', v_gen; end if;
  select count(*) into v_n from voice_session_deposits
   where session_id = v_s1 and generation = 1 and superseded_at is not null;
  if v_n <> 2 then raise exception '045 check 4: generation 1 not superseded (% rows)', v_n; end if;
  select count(*) into v_n from voice_session_deposits where session_id = v_s1 and superseded_at is null;
  if v_n <> 2 then raise exception '045 check 4: expected 2 active rows, found %', v_n; end if;

  -- 5. A row with no embedding fails the whole call; nothing is written.
  v_raised := false;
  begin
    perform insert_voice_session_deposits(v_s4, jsonb_build_array(
      jsonb_build_object('ordinal', 1, 'type', 'deposit', 'body', 'ok', 'embedding', v_vec),
      jsonb_build_object('ordinal', 2, 'type', 'deposit', 'body', 'no embedding')
    ), 'check-model', v_version);
  exception when others then
    v_raised := true;
  end;
  if not v_raised then raise exception '045 check 5: a row without an embedding was accepted'; end if;
  select count(*) into v_n from voice_session_deposits where session_id = v_s4;
  if v_n <> 0 then raise exception '045 check 5: % rows written by a failed call', v_n; end if;

  -- 6. A wrong-sized embedding is refused (halfvec(3072) cast).
  v_raised := false;
  begin
    perform insert_voice_session_deposits(v_s4, jsonb_build_array(
      jsonb_build_object('ordinal', 1, 'type', 'deposit', 'body', 'short', 'embedding', '[0.1, 0.2]'::jsonb)
    ), 'check-model', v_version);
  exception when others then
    v_raised := true;
  end;
  if not v_raised then raise exception '045 check 6: a 2-dim embedding was accepted'; end if;

  -- 7. An empty rows array is refused.
  v_raised := false;
  begin
    perform insert_voice_session_deposits(v_s4, '[]'::jsonb, 'check-model', v_version);
  exception when others then
    v_raised := true;
  end;
  if not v_raised then raise exception '045 check 7: an empty rows array was accepted'; end if;

  -- 8. Sweep candidates. Among the throwaway sessions only s4 qualifies:
  --    s1 has an active generation, s2 has no utterances, s3 is QA,
  --    s5 is still fresh, s6 ended inside the margin.
  select array_agg(id) into v_ids
    from voice_sessions_needing_deposits(interval '5 minutes', interval '6 hours', 3, 1000) as id
   where id in (v_s1, v_s2, v_s3, v_s4, v_s5, v_s6);
  if v_ids is distinct from array[v_s4] then
    raise exception '045 check 8: expected only the stale never-ended session, got %', v_ids;
  end if;

  -- 9. A wider margin admits s6; a shorter stale window admits s5.
  select count(*) into v_n
    from voice_sessions_needing_deposits(interval '30 seconds', interval '30 minutes', 3, 1000) as id
   where id in (v_s4, v_s5, v_s6);
  if v_n <> 3 then raise exception '045 check 9: expected 3 candidates with loose windows, got %', v_n; end if;

  -- 10. Retry cap: three failed runs remove a session; skips and blocks do not count.
  insert into voice_session_deposit_runs (session_id, fired_by, outcome)
  values (v_s4, 'sweep', 'failed'), (v_s4, 'sweep', 'failed'),
         (v_s4, 'session_end', 'blocked_prompt_unregistered'), (v_s4, 'sweep', 'skipped_active_generation');
  select count(*) into v_n from voice_sessions_needing_deposits() as id where id = v_s4;
  if v_n <> 1 then raise exception '045 check 10: two failures should not remove a candidate'; end if;
  insert into voice_session_deposit_runs (session_id, fired_by, outcome, detail)
  values (v_s4, 'sweep', 'failed', '{"stage":"summarize"}'::jsonb);
  select count(*) into v_n from voice_sessions_needing_deposits() as id where id = v_s4;
  if v_n <> 0 then raise exception '045 check 10: three failures should remove a candidate'; end if;

  -- 11. The runs table rejects an unknown outcome or trigger.
  v_raised := false;
  begin
    insert into voice_session_deposit_runs (session_id, fired_by, outcome) values (v_s1, 'sweep', 'exploded');
  exception when check_violation then
    v_raised := true;
  end;
  if not v_raised then raise exception '045 check 11: unknown outcome accepted'; end if;

  -- 12. Grants: service_role may execute both functions; anon and authenticated may not.
  if not has_function_privilege('service_role', v_sig_ins, 'execute')
     or not has_function_privilege('service_role', v_sig_cand, 'execute') then
    raise exception '045 check 12: service_role cannot execute the deposit functions';
  end if;
  if has_function_privilege('authenticated', v_sig_ins, 'execute')
     or has_function_privilege('anon', v_sig_ins, 'execute')
     or has_function_privilege('authenticated', v_sig_cand, 'execute')
     or has_function_privilege('anon', v_sig_cand, 'execute') then
    raise exception '045 check 12: a client role can execute a deposit function';
  end if;

  -- 13. RLS is on for the runs table.
  if not (select relrowsecurity from pg_class where oid = 'public.voice_session_deposit_runs'::regclass) then
    raise exception '045 check 13: RLS is not enabled on voice_session_deposit_runs';
  end if;

  raise notice '045 check: all assertions passed';
end
$check$;

rollback;
