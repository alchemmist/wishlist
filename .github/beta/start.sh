#!/bin/bash
set -eu
export SESSION_SECRET="$(python -c 'import secrets; print(secrets.token_hex(32))')"
export IMAGE_OPTIMIZER_URL=http://127.0.0.1:8081
export WISHLIST_DATABASE_URL="${KOSM_POSTGRES_DSN:?Missing preview PostgreSQL binding}"
python /app/prepare_postgres.py
node /opt/image-optimizer/server.cjs &
optimizer=$!
uvicorn app.main:app --host 0.0.0.0 --port 8000 &
web=$!
trap 'kill "$web" "$optimizer" 2>/dev/null || true' EXIT
trap 'exit 143' TERM INT
wait -n "$optimizer" "$web"
