-- Check for migration 046 (voice_working_memory). Everything happens inside
-- one transaction that ends in ROLLBACK, so the database is left exactly as
-- it was.
--
-- Run it against a database that has 046 applied (dev first), either in the
-- Supabase SQL Editor or with:
--
--   psql "<db url>" -X -v ON_ERROR_STOP=1 -f scripts/046_check_voice_working_memory.sql
--
-- Success prints one line:  046 check: all assertions passed
-- Any failed assertion raises and nothing is kept.
--
-- It needs at least one existing voice_sessions row (it clones one for its
-- throwaway session, so it never has to know every column of the table).

begin;

do $check$
declare
  v_table   regclass := 'public.voice_working_memory'::regclass;
  v_session uuid := gen_random_uuid();
  v_key_a   text := repeat('a', 64);
  v_key_b   text := repeat('b', 64);
  v_count   integer;
begin
  -- Shape: RLS on, no policy but the audit pass-through, the key, the cascade.
  if not (select relrowsecurity from pg_class where oid = v_table) then
    raise exception 'row level security is off';
  end if;
  if exists (select 1 from pg_policy where polrelid = v_table and polname <> 'readonly_audit_select') then
    raise exception 'a policy other than readonly_audit_select exists';
  end if;
  if (select array_agg(a.attname::text order by k.ord)
        from pg_constraint c
        cross join lateral unnest(c.conkey) with ordinality as k(attnum, ord)
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
       where c.conrelid = v_table and c.contype = 'p') is distinct from array['session_id', 'memory_key'] then
    raise exception 'the primary key is not (session_id, memory_key)';
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = v_table and contype = 'f'
                    and confrelid = 'public.voice_sessions'::regclass and confdeltype = 'c') then
    raise exception 'session_id does not reference voice_sessions on delete cascade';
  end if;

  -- A throwaway session, cloned from any existing one.
  insert into public.voice_sessions
  select (jsonb_populate_record(null::public.voice_sessions,
            to_jsonb(s) || jsonb_build_object('id', v_session, 'started_at', now()))).*
    from (select * from public.voice_sessions limit 1) s;
  if not found then
    raise exception 'no voice_sessions row to clone: create one voice session first';
  end if;

  -- The endpoint's three statements: insert, overwrite on the key, prune.
  insert into public.voice_working_memory (session_id, memory_key, user_turn, memory)
  values (v_session, v_key_a, 0, '{"bullets":["first"]}');
  insert into public.voice_working_memory (session_id, memory_key, user_turn, memory)
  values (v_session, v_key_a, 0, '{"bullets":["second"]}')
  on conflict (session_id, memory_key)
  do update set memory = excluded.memory, user_turn = excluded.user_turn, updated_at = now();
  insert into public.voice_working_memory (session_id, memory_key, user_turn, memory)
  values (v_session, v_key_b, 2, '{"bullets":["later"]}');
  if (select memory->'bullets'->>0 from public.voice_working_memory
       where session_id = v_session and memory_key = v_key_a) <> 'second' then
    raise exception 'writing the same key twice did not overwrite';
  end if;
  delete from public.voice_working_memory where session_id = v_session and user_turn < 1;
  select count(*) into v_count from public.voice_working_memory where session_id = v_session;
  if v_count <> 1 then
    raise exception 'prune left % rows, expected 1', v_count;
  end if;

  -- Refused: a key that is not a sha256, a negative turn, a session that does not exist.
  begin
    insert into public.voice_working_memory (session_id, memory_key, user_turn, memory)
    values (v_session, 'not-a-hash', 0, '{}');
    raise exception 'a malformed memory_key was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.voice_working_memory (session_id, memory_key, user_turn, memory)
    values (v_session, v_key_a, -1, '{}');
    raise exception 'a negative user_turn was accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.voice_working_memory (session_id, memory_key, user_turn, memory)
    values (gen_random_uuid(), v_key_a, 0, '{}');
    raise exception 'a row for a session that does not exist was accepted';
  exception when foreign_key_violation then null;
  end;

  -- The browser's role sees nothing and writes nothing.
  set local role authenticated;
  select count(*) into v_count from public.voice_working_memory;
  if v_count <> 0 then
    raise exception 'authenticated can read % rows', v_count;
  end if;
  begin
    insert into public.voice_working_memory (session_id, memory_key, user_turn, memory)
    values (v_session, v_key_a, 0, '{}');
    raise exception 'authenticated could insert';
  exception when insufficient_privilege then null;
  end;
  reset role;

  -- The media server's role does both.
  set local role service_role;
  update public.voice_working_memory set memory = '{"bullets":["as service"]}'
   where session_id = v_session and memory_key = v_key_b;
  if not found then
    raise exception 'service_role could not update its row';
  end if;
  reset role;

  -- Deleting the session takes its memory with it.
  delete from public.voice_sessions where id = v_session;
  select count(*) into v_count from public.voice_working_memory where session_id = v_session;
  if v_count <> 0 then
    raise exception 'deleting the session left % memory rows', v_count;
  end if;

  raise notice '046 check: all assertions passed';
end
$check$;

rollback;
