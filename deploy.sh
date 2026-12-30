#!/usr/bin/env bash
# Deploy the quiz app to the teacher's own Cloudflare account (free plan, no card).
# Needs CLOUDFLARE_API_TOKEN with Workers Scripts:Edit, D1:Edit, Account Settings:Read.
set -euo pipefail
cd "$(dirname "$0")"
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN first}"

echo "1/5 build"
npx vite build

echo "2/5 account"
WHO=$(npx wrangler whoami 2>&1 || true)
ACC=$(printf '%s' "$WHO" | grep -oE '\b[0-9a-f]{32}\b' | head -1)
echo "account: ${ACC:-unknown}"

echo "3/5 workers.dev subdomain"
if [ -n "$ACC" ]; then
  for SUB in g3-science-quiz g3science-quiz g3-quiz-"$(head -c3 /dev/urandom | od -An -tx1 | tr -d ' \n')"; do
    R=$(curl -s -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/subdomain" \
        -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' \
        -d "{\"subdomain\":\"$SUB\"}")
    if printf '%s' "$R" | grep -q '"success":true'; then echo "subdomain: $SUB"; break; fi
    echo "subdomain $SUB not available: $(printf '%s' "$R" | head -c 160)"
  done
fi

echo "4/5 database"
if grep -q "00000000-0000-0000-0000-000000000000" wrangler.toml; then
  out=$(npx wrangler d1 create g3quiz 2>&1 | tee /dev/stderr || true)
  id=$(printf '%s' "$out" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  if [ -n "$id" ]; then
    sed -i "s/00000000-0000-0000-0000-000000000000/$id/" wrangler.toml
    echo "database id: $id"
  else
    echo "could not read a database id from wrangler d1 create" >&2
  fi
else
  echo "database already recorded in wrangler.toml"
fi
npx wrangler d1 execute g3quiz --remote --file=worker/schema.sql

echo "5/5 deploy"
npx wrangler deploy
