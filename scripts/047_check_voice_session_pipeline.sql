-- Check for migration 047 (voice_sessions.pipeline,
-- voice_sessions.elevenlabs_conversation_id,
-- append_voice_session_processing_log). Everything happens inside one
-- transaction that ends in ROLLBACK, so the database is left exactly as it
-- was.
--
-- Run it against a database that has 047 applied (dev first), either in the
-- Supabase SQL Editor or with:
--
--   psql "<db url>" -X -v ON_ERROR_STOP=1 -f scripts/047_check_voice_session_pipeline.sql
--
-- Success prints one line:  047 check: all assertions passed
-- (the SQL Editor shows "Success. No rows returned"). Any failed assertion
-- raises and nothing is kept.
--
-- It needs at least one existing voice_sessions row (it clones one for its
-- throwaway sessions, so it never has to know every column of the table).
--
-- Not covered here, because one transaction cannot race itself: two
-- connections appending at once. That was run on a scratch database when
-- the migration was written (see MIGRATIONS.md).

begin;

do $check$
declare
  v_fn      regprocedure := 'public.append_voice_session_processing_log(uuid, jsonb, text)'::regprocedure;
  v_a       uuid := gen_random_uuid();
  v_b       uuid := gen_random_uuid();
  v_conv    text := 'conv_check_' || replace(gen_random_uuid()::text, '-', '');
  v_n       integer;
  v_log     jsonb;
begin
  -- Shape: two nullable text columns with no default.
  select count(*) into v_n
    from information_schema.columns
   where table_schema = 'public' and table_name = 'voice_sessions'
     and column_name in ('pipeline', 'elevenlabs_conversation_id')
     and data_type = 'text' and is_nullable = 'YES' and column_default is null;
  if v_n <> 2 then
    raise exception 'expected pipeline and elevenlabs_conversation_id as nullable text without a default, found %', v_n;
  end if;
  if not exists (select 1 from pg_index i join pg_class c on c.oid = i.indexrelid
                  where c.relname = 'voice_sessions_elevenlabs_conversation_id_unique'
                    and i.indrelid = 'public.voice_sessions'::regclass
                    and i.indisunique and i.indpred is not null) then
    raise exception 'the partial unique index on elevenlabs_conversation_id is missing';
  end if;

  -- The function: security invoker, callable by the service role only.
  if (select prosecdef from pg_proc where oid = v_fn) then
    raise exception 'the function is security definer';
  end if;
  if not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception 'service_role cannot execute the function';
  end if;
  if has_function_privilege('authenticated', v_fn, 'execute') or has_function_privilege('anon', v_fn, 'execute') then
    raise exception 'the browser roles can execute the function';
  end if;
  if exists (select 1 from pg_roles where rolname = 'weave_readonly')
     and has_function_privilege('weave_readonly', v_fn, 'execute') then
    raise exception 'weave_readonly can execute the function';
  end if;

  -- Two throwaway sessions, cloned from any existing one without the new
  -- columns: a row written by something that does not name them has both null.
  insert into public.voice_sessions
  select (jsonb_populate_record(null::public.voice_sessions,
            (to_jsonb(s) - 'pipeline' - 'elevenlabs_conversation_id')
            || jsonb_build_object('id', ids.id, 'started_at', now(), 'ended_at', null, 'end_reason', null,
                                  'processing_log', '[{"phase":"launch.anchor_edge_resolved"}]'::jsonb))).*
    from (select * from public.voice_sessions limit 1) s
    cross join (values (v_a), (v_b)) as ids(id);
  get diagnostics v_n = row_count;
  if v_n <> 2 then
    raise exception 'no voice_sessions row to clone: create one voice session first';
  end if;
  if exists (select 1 from public.voice_sessions
              where id in (v_a, v_b) and (pipeline is not null or elevenlabs_conversation_id is not null)) then
    raise exception 'a row that does not name the new columns did not get nulls';
  end if;

  -- pipeline: the two labels, nothing else.
  update public.voice_sessions set pipeline = 'app' where id = v_a;
  update public.voice_sessions set pipeline = 'agents' where id = v_a;
  begin
    update public.voice_sessions set pipeline = 'other' where id = v_a;
    raise exception 'a pipeline other than app or agents was accepted';
  exception when check_violation then null;
  end;

  -- One conversation, one session. Two sessions without one are fine (both are null now).
  update public.voice_sessions set elevenlabs_conversation_id = v_conv where id = v_a;
  begin
    update public.voice_sessions set elevenlabs_conversation_id = v_conv where id = v_b;
    raise exception 'two sessions took the same conversation id';
  exception when unique_violation then null;
  end;

  -- Append: after what is there, in order, and the count comes back.
  v_n := public.append_voice_session_processing_log(
    v_a, '[{"phase":"custom_llm.turn","detail":{"turn":1}},{"phase":"custom_llm.turn","detail":{"turn":2}}]');
  select processing_log into v_log from public.voice_sessions where id = v_a;
  if v_n <> 2 or jsonb_array_length(v_log) <> 3
     or v_log->0->>'phase' <> 'launch.anchor_edge_resolved'
     or v_log->1->'detail'->>'turn' <> '1' or v_log->2->'detail'->>'turn' <> '2' then
    raise exception 'append did not add two entries in order after the existing one: % %', v_n, v_log;
  end if;
  if (select jsonb_array_length(processing_log) from public.voice_sessions where id = v_b) <> 1 then
    raise exception 'append touched another session';
  end if;

  -- unless_phase: once, then never again.
  v_n := public.append_voice_session_processing_log(v_a, '[{"phase":"voice.agents.session_ended"}]', 'voice.agents.session_ended');
  if v_n <> 1 then
    raise exception 'the first guarded append was skipped';
  end if;
  v_n := public.append_voice_session_processing_log(
    v_a, '[{"phase":"voice.sentinel.stripped"},{"phase":"voice.agents.session_ended"}]', 'voice.agents.session_ended');
  if v_n <> 0 or (select jsonb_array_length(processing_log) from public.voice_sessions where id = v_a) <> 4 then
    raise exception 'a guarded append ran twice';
  end if;

  -- Nothing to do: an empty array, a session that does not exist.
  if public.append_voice_session_processing_log(v_a, '[]') <> 0
     or public.append_voice_session_processing_log(gen_random_uuid(), '[{"phase":"x"}]') <> 0 then
    raise exception 'an empty append or an unknown session did not return 0';
  end if;

  -- Refused: not an array, an element that is not an object.
  begin
    perform public.append_voice_session_processing_log(v_a, '{"phase":"x"}');
    raise exception 'a non-array was accepted';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.append_voice_session_processing_log(v_a, '[{"phase":"x"}, "y"]');
    raise exception 'a non-object entry was accepted';
  exception when invalid_parameter_value then null;
  end;

  -- The browser's role cannot call it; the media server's role can.
  set local role authenticated;
  begin
    perform public.append_voice_session_processing_log(v_a, '[{"phase":"x"}]');
    raise exception 'authenticated could append';
  exception when insufficient_privilege then null;
  end;
  reset role;
  set local role service_role;
  if public.append_voice_session_processing_log(v_a, '[{"phase":"as_service"}]') <> 1 then
    raise exception 'service_role could not append';
  end if;
  reset role;

  delete from public.voice_sessions where id in (v_a, v_b);

  raise notice '047 check: all assertions passed';
end
$check$;

rollback;
