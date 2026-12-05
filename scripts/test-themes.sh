#!/usr/bin/env bash
# Fetch the latest snapshot_id and run theme extraction against it.
set -euo pipefail

# Source .env for SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY
set -a
source .env
set +a

SNAP_ID=$(curl -s "${SUPABASE_URL}/rest/v1/weave_profile_snapshots?select=id&order=created_at.desc&limit=1" \
  -H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}" \
  -H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" \
  | node -e 'process.stdin.resume();let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d)[0].id))')

echo "Latest snapshot: $SNAP_ID"
echo "Extracting themes..."
echo ""

# A background function: the response is 202 with no body, and the result lands in the row.
curl -s -o /dev/null -w 'HTTP %{http_code}\n' -X POST http://localhost:8888/api/extract-snapshot-themes \
  -H 'Content-Type: application/json' \
  -d "{\"snapshot_id\":\"$SNAP_ID\"}"
echo "Started. Read the row when it finishes: clusters[].theme_description and generation_metadata.theme_extraction_*."
