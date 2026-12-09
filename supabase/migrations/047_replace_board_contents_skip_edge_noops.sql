-- Migration 047: replace_board_contents skips unchanged edges.
--
-- Base: migration 042 (byte-identical to live prod, md5(prosrc) =
-- 32017a1e8fbbd04d0dfb1be1a466cbbe, read back on 2026-12-09).
--
-- Why. The edge UPDATE branch has been unconditional since 018: every save
-- rewrites every edge on the board, and the BEFORE UPDATE trigger re-dates
-- each one, so a save that only moves a node writes a new row version for
-- all of the board's edges. Prod on 2026-12-09 (counters since 2026-06-26):
-- 694 saves, 47,752 edge row updates on a table of ~560 rows, 85
-- autovacuums; edges.updated_at is uniform per board and equal to
-- boards.updated_at. Migration 020 (restored by 042) gave nodes an
-- IS DISTINCT FROM guard; edges never got one.
--
-- Change vs 042, edge UPDATE branch only:
--   where id = v_existing_edge_id   ->  + IS DISTINCT FROM guard over the two
--   assigned columns (data, relationship_label). jsonb comparison is
--   semantic, so key order in the payload does not matter.
-- Everything else is byte-identical to 042: auth, node prune/upsert, the
-- directionless (pair, coalesce(mode,'')) match, the INSERT branch, the
-- prune, the boards.updated_at bump and the jsonb return shape
-- [{id, client_source_id, client_target_id, mode}]. A skipped edge is still
-- resolved, returned and kept by the prune.
--
-- Behaviour change: edges.updated_at now means "content last changed", not
-- "board last saved". Nothing in the repo reads edges.updated_at
-- (boards.updated_at drives the sidebar ordering and is untouched).
--
-- CREATE OR REPLACE is sufficient: signature and return type are unchanged
-- and existing grants survive. The grant below is 041's, repeated as an
-- idempotent no-op. src/types/database.ts needs no regeneration.
--
-- Down migration:
--   re-run the function body of migration 042 with CREATE OR REPLACE.

create or replace function replace_board_contents(
  p_board_id uuid,
  p_nodes    jsonb,
  p_edges    jsonb
)
returns jsonb
language plpgsql
security invoker
as $$
declare
  v_user_id           uuid;
  v_node              jsonb;
  v_edge              jsonb;
  v_client_id         text;
  v_existing_id       uuid;
  v_resolved_id       uuid;
  v_source_id         uuid;
  v_target_id         uuid;
  v_label             text;
  v_mode              text;
  v_existing_edge_id  uuid;
  v_resolved_edge_id  uuid;
  id_map              jsonb := '{}'::jsonb;
  incoming_client_ids text[];
  touched_edge_ids    uuid[] := array[]::uuid[];
  resolved_edges      jsonb := '[]'::jsonb;
begin
  -- Auth + ownership: unchanged from 012/017.
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'replace_board_contents: not authenticated'
      using errcode = '28000';
  end if;

  if not exists (
    select 1 from boards
    where id = p_board_id and user_id = v_user_id
  ) then
    raise exception 'replace_board_contents: board % not found or not owned', p_board_id
      using errcode = '42501';
  end if;

  ----------------------------------------------------------------------
  -- Nodes: prune + upsert (unchanged from 017).
  ----------------------------------------------------------------------
  select array_agg(elem->>'client_id')
    into incoming_client_ids
    from jsonb_array_elements(p_nodes) elem;

  delete from nodes
   where board_id = p_board_id
     and user_id  = v_user_id
     and (data->>'_clientNodeId') <> all (
           coalesce(incoming_client_ids, array[]::text[])
         );

  for v_node in select * from jsonb_array_elements(p_nodes)
  loop
    v_client_id := v_node->>'client_id';

    select id into v_existing_id
      from nodes
     where board_id = p_board_id
       and user_id  = v_user_id
       and data->>'_clientNodeId' = v_client_id
     limit 1;

    if v_existing_id is not null then
      update nodes
         set card_type    = v_node->>'card_type',
             link_type    = v_node->>'link_type',
             position_x   = coalesce((v_node->>'position_x')::double precision, 0),
             position_y   = coalesce((v_node->>'position_y')::double precision, 0),
             title        = v_node->>'title',
             description  = v_node->>'description',
             url          = v_node->>'url',
             source       = v_node->>'source',
             text_content = v_node->>'text_content',
             image_url    = v_node->>'image_url',
             data         = data || coalesce(v_node->'data', '{}'::jsonb)
       where id = v_existing_id
         and (
              card_type    is distinct from v_node->>'card_type'
           or link_type    is distinct from v_node->>'link_type'
           or position_x   is distinct from coalesce((v_node->>'position_x')::double precision, 0)
           or position_y   is distinct from coalesce((v_node->>'position_y')::double precision, 0)
           or title        is distinct from v_node->>'title'
           or description  is distinct from v_node->>'description'
           or url          is distinct from v_node->>'url'
           or source       is distinct from v_node->>'source'
           or text_content is distinct from v_node->>'text_content'
           or image_url    is distinct from v_node->>'image_url'
           or data         is distinct from (data || coalesce(v_node->'data', '{}'::jsonb))
         );
      v_resolved_id := v_existing_id;
    else
      insert into nodes (
        board_id, user_id, card_type, link_type,
        position_x, position_y,
        title, description, url, source, text_content, image_url,
        data
      ) values (
        p_board_id,
        v_user_id,
        v_node->>'card_type',
        v_node->>'link_type',
        coalesce((v_node->>'position_x')::double precision, 0),
        coalesce((v_node->>'position_y')::double precision, 0),
        v_node->>'title',
        v_node->>'description',
        v_node->>'url',
        v_node->>'source',
        v_node->>'text_content',
        v_node->>'image_url',
        coalesce(v_node->'data', '{}'::jsonb)
      )
      returning id into v_resolved_id;
    end if;

    id_map := id_map || jsonb_build_object(v_client_id, v_resolved_id);
  end loop;

  ----------------------------------------------------------------------
  -- Edges: upsert on the directionless, mode-aware identity, then prune.
  ----------------------------------------------------------------------
  for v_edge in select * from jsonb_array_elements(p_edges)
  loop
    v_source_id := (id_map->>(v_edge->>'client_source_id'))::uuid;
    v_target_id := (id_map->>(v_edge->>'client_target_id'))::uuid;
    v_label     := v_edge->>'relationship_label';
    v_mode      := v_edge->'data'->>'mode';

    if v_source_id is null or v_target_id is null then
      raise exception 'replace_board_contents: edge references unknown node (source=%, target=%)',
        v_edge->>'client_source_id', v_edge->>'client_target_id'
        using errcode = '22023';
    end if;

    -- Directionless + mode-aware match. least()/greatest() collapse A->B and
    -- B->A; coalesce(mode,'') keeps the NULL-mode case symmetric. Identical to
    -- migration 029's unique index expression — keep in lockstep.
    select id into v_existing_edge_id
      from edges
     where board_id = p_board_id
       and user_id  = v_user_id
       and least(source_node_id, target_node_id)
             = least(v_source_id, v_target_id)
       and greatest(source_node_id, target_node_id)
             = greatest(v_source_id, v_target_id)
       and coalesce(mode, '') = coalesce(v_mode, '')
     limit 1;

    if v_existing_edge_id is not null then
      -- First-write-wins on identity: keep the row (id + created_at survive),
      -- refresh derived content. relationship_label is NOT identity now, so a
      -- re-label of the same pair+mode updates in place. An edge whose data
      -- and label already match is not UPDATEd at all (047), mirroring the
      -- node guard above.
      update edges
         set data               = coalesce(v_edge->'data', '{}'::jsonb),
             relationship_label = v_label
       where id = v_existing_edge_id
         and (
              data               is distinct from coalesce(v_edge->'data', '{}'::jsonb)
           or relationship_label is distinct from v_label
         );
      v_resolved_edge_id := v_existing_edge_id;
    else
      insert into edges (
        board_id, user_id,
        source_node_id, target_node_id,
        relationship_label, mode, data
      ) values (
        p_board_id,
        v_user_id,
        v_source_id,
        v_target_id,
        v_label,
        v_mode,
        coalesce(v_edge->'data', '{}'::jsonb)
      )
      returning id into v_resolved_edge_id;
    end if;

    touched_edge_ids := array_append(touched_edge_ids, v_resolved_edge_id);
    resolved_edges := resolved_edges || jsonb_build_array(jsonb_build_object(
      'id',               v_resolved_edge_id,
      'client_source_id', v_edge->>'client_source_id',
      'client_target_id', v_edge->>'client_target_id',
      'mode',             v_mode
    ));
  end loop;

  -- Prune edges this save didn't touch. Empty incoming → wipes all
  -- edges in the board (id <> all (empty_array) is TRUE for any id).
  delete from edges
   where board_id = p_board_id
     and user_id  = v_user_id
     and id <> all (touched_edge_ids);

  -- Sidebar "recently active" ordering.
  update boards
    set updated_at = now()
  where id = p_board_id
    and user_id = v_user_id;

  return resolved_edges;
end;
$$;

grant execute on function replace_board_contents(uuid, jsonb, jsonb)
  to authenticated, anon;
