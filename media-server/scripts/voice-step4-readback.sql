-- Read-only. What the step-4 test call (scripts/voice-step4.ts) left behind.
-- Run all of it against prod right after the call, and queries 5 and 6 again
-- about four minutes after the call ended. It reads the newest Agents
-- session; to read another, replace the subquery in `s` with its id.
--
-- Nothing here shows what was said: utterances appear as speaker, length and
-- times only.

-- 1. The row: labelled, joined to its conversation, ended.
with s as (select id from voice_sessions where pipeline = 'agents' order by started_at desc limit 1)
select v.id, v.pipeline, v.elevenlabs_conversation_id, v.session_kind, v.anchor_edge_id,
       v.started_at, v.ended_at, v.end_reason, jsonb_array_length(v.processing_log) as log_entries
  from voice_sessions v join s on s.id = v.id;

-- 2. The utterances: in order from 0, each with a start and an end, an embedding once filled.
with s as (select id from voice_sessions where pipeline = 'agents' order by started_at desc limit 1)
select u.utterance_index, u.speaker, length(u.text) as chars, u.started_at, u.ended_at,
       u.embedding is not null as embedded
  from voice_utterances u join s on s.id = u.session_id
 order by u.utterance_index;

-- 3. The log, one line per entry: per-turn timings, then the end.
with s as (select id from voice_sessions where pipeline = 'agents' order by started_at desc limit 1)
select e.ord, e.entry->>'ts' as ts, e.entry->>'phase' as phase, e.entry->>'outcome' as outcome,
       e.entry->'detail'->>'turn' as turn,
       e.entry->'detail'->>'outcome' as turn_outcome,
       e.entry->'detail'->>'retrievalMs' as retrieval_ms,
       e.entry->'detail'->>'firstTokenMs' as first_token_ms,
       e.entry->'detail'->>'streamEndMs' as stream_end_ms,
       e.entry->'detail'->>'memoryWrite' as memory_write,
       e.entry->'detail'->>'machine' as machine,
       e.entry->>'correlationId' as correlation_id
  from voice_sessions v join s on s.id = v.id
 cross join lateral jsonb_array_elements(v.processing_log) with ordinality as e(entry, ord)
 order by e.ord;

-- 4. The entries about the session itself, whole: the conversation id as the call carried it,
--    ElevenLabs' own end reason, what was written and what was left out, the embeddings.
with s as (select id from voice_sessions where pipeline = 'agents' order by started_at desc limit 1)
select e.entry->>'phase' as phase, e.entry->>'outcome' as outcome, jsonb_pretty(e.entry->'detail') as detail
  from voice_sessions v join s on s.id = v.id
 cross join lateral jsonb_array_elements(v.processing_log) as e(entry)
 where e.entry->>'phase' not in ('custom_llm.turn');

-- 5. Working memory: no rows left for the session.
with s as (select id from voice_sessions where pipeline = 'agents' order by started_at desc limit 1)
select count(*) as working_memory_rows
  from voice_working_memory m join s on s.id = m.session_id;

-- 6. Deposits (run again about four minutes after the call ended): the attempts, and what was written.
with s as (select id from voice_sessions where pipeline = 'agents' order by started_at desc limit 1)
select r.created_at, r.fired_by, r.outcome, r.generation, r.row_count, r.model, r.detail
  from voice_session_deposit_runs r join s on s.id = r.session_id
 order by r.created_at;

with s as (select id from voice_sessions where pipeline = 'agents' order by started_at desc limit 1)
select d.generation, count(*) as deposits, min(d.created_at) as written_at,
       count(*) filter (where d.superseded_at is null) as active
  from voice_session_deposits d join s on s.id = d.session_id
 group by d.generation
 order by d.generation;
