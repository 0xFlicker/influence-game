#!/usr/bin/env bash
set -euo pipefail

CONTAINER_NAME="${INFLUENCE_POSTGRES_CONTAINER:-influence-postgres}"
IMAGE="${INFLUENCE_POSTGRES_IMAGE:-pgvector/pgvector:pg17}"
HOST_PORT="${INFLUENCE_POSTGRES_PORT:-54320}"
POSTGRES_USER="${POSTGRES_USER:-influence}"
POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-influence}"
DEV_DB="${INFLUENCE_DEV_DB:-influence_dev}"
TEST_DB="${INFLUENCE_TEST_DB:-influence_test}"

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required to bootstrap the local Influence Postgres container." >&2
  exit 1
fi

POSTGRES_CONFIG_FLAGS=(
  -c max_connections=400
  -c max_locks_per_transaction=256
  -c shared_buffers=512MB
  -c max_wal_size=4GB
  -c checkpoint_timeout=30min
)

if docker ps -a --format '{{.Names}}' | grep -Fxq "$CONTAINER_NAME"; then
  CURRENT_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$CONTAINER_NAME" 2>/dev/null || true)"
  if [[ "$CURRENT_IMAGE" != "$IMAGE" ]]; then
    if [[ "${INFLUENCE_RECREATE_DEV_DB:-0}" != "1" ]]; then
      cat >&2 <<EOF
Existing container '$CONTAINER_NAME' uses '$CURRENT_IMAGE', but '$IMAGE' is now required for pgvector.
Refusing to remove '$CONTAINER_NAME' automatically so existing local data is not lost.

To migrate your local database:
  1. Start '$CONTAINER_NAME' if stopped and export a dump:
     docker start "$CONTAINER_NAME" && docker exec "$CONTAINER_NAME" pg_dump -U "$POSTGRES_USER" -d "$DEV_DB" > /tmp/${DEV_DB}.sql
  2. Recreate the container on '$IMAGE':
     INFLUENCE_RECREATE_DEV_DB=1 bun run db:bootstrap
  3. Restore your dump and run migrations:
     docker exec -i "$CONTAINER_NAME" psql -U "$POSTGRES_USER" -d "$DEV_DB" < /tmp/${DEV_DB}.sql
EOF
      exit 1
    fi
    echo "Recreating local Postgres container '$CONTAINER_NAME' ($CURRENT_IMAGE -> $IMAGE) because INFLUENCE_RECREATE_DEV_DB=1..." >&2
    docker rm -f "$CONTAINER_NAME" >/dev/null
    docker run -d \
      --name "$CONTAINER_NAME" \
      -e POSTGRES_USER="$POSTGRES_USER" \
      -e POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
      -e POSTGRES_DB="$DEV_DB" \
      -p "${HOST_PORT}:5432" \
      "$IMAGE" \
      "${POSTGRES_CONFIG_FLAGS[@]}" >/dev/null
  elif ! docker ps --format '{{.Names}}' | grep -Fxq "$CONTAINER_NAME"; then
    docker start "$CONTAINER_NAME" >/dev/null
  fi
else
  docker run -d \
    --name "$CONTAINER_NAME" \
    -e POSTGRES_USER="$POSTGRES_USER" \
    -e POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
    -e POSTGRES_DB="$DEV_DB" \
    -p "${HOST_PORT}:5432" \
    "$IMAGE" \
    "${POSTGRES_CONFIG_FLAGS[@]}" >/dev/null
fi

for _ in {1..30}; do
  if docker exec "$CONTAINER_NAME" pg_isready -U "$POSTGRES_USER" -d postgres >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

if ! docker exec "$CONTAINER_NAME" pg_isready -U "$POSTGRES_USER" -d postgres >/dev/null 2>&1; then
  echo "Postgres container '$CONTAINER_NAME' did not become ready." >&2
  exit 1
fi

ensure_database() {
  local db_name="$1"
  case "$db_name" in
    ""|*[!a-zA-Z0-9_]*)
      echo "Unsafe database name: $db_name" >&2
      exit 1
      ;;
  esac

  local exists
  exists="$(
    docker exec "$CONTAINER_NAME" \
      psql -U "$POSTGRES_USER" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='${db_name}'" \
      | tr -d '[:space:]'
  )"

  if [[ "$exists" != "1" ]]; then
    docker exec "$CONTAINER_NAME" createdb -U "$POSTGRES_USER" "$db_name"
  fi
}

ensure_database "$DEV_DB"
ensure_database "$TEST_DB"

# Restore synchronous commits on DEV_DB if a previous container setup disabled
# it globally or at the database level, then verify via a fresh connection.
dev_sync_commit="$(
  docker exec "$CONTAINER_NAME" \
    psql -U "$POSTGRES_USER" -d "$DEV_DB" -tAc "SHOW synchronous_commit" \
    | tr -d '[:space:]'
)"
if [[ "$dev_sync_commit" == "off" ]]; then
  docker exec "$CONTAINER_NAME" psql -U "$POSTGRES_USER" -d postgres \
    -c "ALTER SYSTEM RESET synchronous_commit;" \
    -c "SELECT pg_reload_conf();" \
    -c "ALTER DATABASE \"${DEV_DB}\" SET synchronous_commit = on;" >/dev/null
  dev_sync_commit="$(
    docker exec "$CONTAINER_NAME" \
      psql -U "$POSTGRES_USER" -d "$DEV_DB" -tAc "SHOW synchronous_commit" \
      | tr -d '[:space:]'
  )"
  if [[ "$dev_sync_commit" != "on" ]]; then
    echo "Failed to restore synchronous_commit=on on development database '$DEV_DB' (current: ${dev_sync_commit})." >&2
    exit 1
  fi
fi

# Scope asynchronous commits strictly to a distinct disposable *_test database;
# never weaken durability on the development database.
if [[ "$TEST_DB" != "$DEV_DB" && "$TEST_DB" == *_test ]]; then
  docker exec "$CONTAINER_NAME" psql -U "$POSTGRES_USER" -d postgres \
    -c "ALTER DATABASE \"${TEST_DB}\" SET synchronous_commit = off;" >/dev/null
fi

current_max_connections="$(
  docker exec "$CONTAINER_NAME" \
    psql -U "$POSTGRES_USER" -d postgres -tAc "SHOW max_connections" \
    | tr -d '[:space:]'
)"
if [[ "$current_max_connections" =~ ^[0-9]+$ ]] && (( current_max_connections < 400 )); then
  if [[ "${INFLUENCE_TUNE_POSTGRES:-0}" == "1" ]]; then
    echo "Tuning existing local Postgres container '$CONTAINER_NAME' for parallel test runs (max_connections=${current_max_connections} -> 400)..." >&2
    docker exec "$CONTAINER_NAME" psql -U "$POSTGRES_USER" -d postgres \
      -c "ALTER SYSTEM SET max_connections = 400;" \
      -c "ALTER SYSTEM SET max_locks_per_transaction = 256;" \
      -c "ALTER SYSTEM SET shared_buffers = '512MB';" \
      -c "ALTER SYSTEM SET max_wal_size = '4GB';" \
      -c "ALTER SYSTEM SET checkpoint_timeout = '30min';" >/dev/null
    docker restart "$CONTAINER_NAME" >/dev/null
    for _ in {1..30}; do
      if docker exec "$CONTAINER_NAME" pg_isready -U "$POSTGRES_USER" -d postgres >/dev/null 2>&1; then
        break
      fi
      sleep 1
    done
    if ! docker exec "$CONTAINER_NAME" pg_isready -U "$POSTGRES_USER" -d postgres >/dev/null 2>&1; then
      echo "Postgres container '$CONTAINER_NAME' did not become ready after tuning restart." >&2
      exit 1
    fi
  else
    echo "Note: '$CONTAINER_NAME' currently has max_connections=${current_max_connections}. For higher multi-worktree concurrency, run 'INFLUENCE_TUNE_POSTGRES=1 bun run db:bootstrap' when idle." >&2
  fi
fi

cat <<EOF
Local Postgres is ready.

Dev database:
  postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${HOST_PORT}/${DEV_DB}

Test database:
  postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${HOST_PORT}/${TEST_DB}
EOF
