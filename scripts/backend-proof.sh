#!/usr/bin/env bash
# Does the backend hold on a real Postgres? Runs every lane of `backend:integration` (services/platform/backend/README.md)
# against the database image that this tree builds and the object store that the CLI deploys: in two halves at the same
# time, each with a database and an object store of its own. It removes what it starts, and keeps the logs.
#
# Usage:
#   bun run backend:proof                          # the database on this machine's own processor
#   bun run backend:proof --platform linux/amd64   # as an amd64 server runs it, emulated where the machine is another
#
# It needs Docker, ffmpeg and the Node version of the platform's image. PROOF_DIR names the folder for the logs.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

platform=()
while [ $# -gt 0 ]; do
  case $1 in
    --platform=*) platform=(--platform "${1#*=}") ;;
    --platform) platform=(--platform "${2:?a platform, such as linux/amd64}"); shift ;;
    *) echo "backend-proof: what is \"$1\"? It knows --platform alone." >&2; exit 2 ;;
  esac
  shift
done
for program in docker bun node ffmpeg ffprobe; do
  command -v "$program" > /dev/null || { echo "backend-proof: $program is not installed" >&2; exit 2; }
done

say() { printf '[proof] %s\n' "$*"; }
proof=${PROOF_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/tale-backend-proof.XXXXXX")}
mkdir -p "$proof"
work=$(mktemp -d)
name=tale-proof-$$
password=tale_itest key=tale-itest secret=tale_itest_object_store

leave() {
  local status=$?
  trap - EXIT
  for pid in $(jobs -p); do kill "$pid" 2> /dev/null || true; done
  for half in 1 2; do
    docker logs "$name-db-$half" > "$proof/db-$half.log" 2>&1 || true
    # Once it is up, Postgres writes to files of its own.
    docker exec "$name-db-$half" sh -c 'tail -n 2000 /var/lib/postgresql/data/log/*.log' > "$proof/postgres-$half.log" 2>&1 || true
    docker logs "$name-store-$half" > "$proof/object-store-$half.log" 2>&1 || true
    docker rm -f -v "$name-db-$half" "$name-store-$half" > /dev/null 2>&1 || true
  done
  rm -rf "$work"
  exit "$status"
}
trap leave EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# What comes from a registry gets a second try: one bad minute there says nothing about the backend.
twice() { # <log> <command…>
  local log=$1; shift
  "$@" > "$log" 2>&1 || "$@" >> "$log" 2>&1 || { tail -n 40 "$log"; echo "::error::$* failed twice"; return 1; }
}
build() {
  docker buildx build --progress=plain --load --provenance=false ${platform[@]+"${platform[@]}"} \
    --file services/db/Dockerfile --tag tale-db:proof --iidfile "$work/db-image" .
}
began=$SECONDS
twice "$proof/build.log" build
db_image=$(cat "$work/db-image")
# The pin, read from the CLI's source: a new pin moves this run with it.
store_image=$(bun -e "import { THIRD_PARTY_IMAGES } from './tools/cli/src/lib/compose/types.ts'; console.log(THIRD_PARTY_IMAGES['object-store'])")
twice "$proof/pull.log" docker pull --quiet ${platform[@]+"${platform[@]}"} "$store_image"
docker image inspect --format '{{.Id}} {{json .RepoDigests}}' "$db_image" "$store_image" > "$proof/images.txt"
say "the database is built and the object store is here after $((SECONDS - began)) s"

# One container serves both databases of a half, as the harness's own KNOWLEDGE_DATABASE_URL default expects: the image's
# init scripts create `tale_app` and `tale_knowledge`, and its default role applies the corpus migrations. (compose.yml
# runs the image twice instead.) The object store runs as compose runs it. Each takes a free port of this machine.
began=$SECONDS
for half in 1 2; do
  docker run -d --name "$name-db-$half" ${platform[@]+"${platform[@]}"} --shm-size 256m -p 127.0.0.1::5432 \
    -e DB_PASSWORD="$password" "$db_image" > /dev/null
  docker run -d --name "$name-store-$half" ${platform[@]+"${platform[@]}"} -p 127.0.0.1::9000 \
    -e MINIO_ROOT_USER="$key" -e MINIO_ROOT_PASSWORD="$secret" -e MINIO_BROWSER=off \
    "$store_image" server /data --address ':9000' > /dev/null
done
port() { docker port "$1" "$2/tcp" | head -n 1 | sed 's/.*://'; }
in_db() { docker exec "$name-db-$1" psql -v ON_ERROR_STOP=1 -U tale -d tale_knowledge -Atc "$2"; }
ready() { # <what> <command…>
  local what=$1; shift
  for _ in $(seq 180); do if "$@" > /dev/null 2>&1; then return; fi; sleep 1; done
  echo "::error::$what never became ready"; return 1
}
for half in 1 2; do
  # The image's own mark, not pg_isready: the bootstrap server answers before the init scripts and migrations have run.
  ready "the database of half $half" docker exec "$name-db-$half" test -f /tmp/.db_ready
  ready "the object store of half $half" \
    curl --connect-timeout 2 --max-time 5 -sf "http://127.0.0.1:$(port "$name-store-$half" 9000)/minio/health/ready"
  in_db "$half" "SELECT extname, extversion FROM pg_extension WHERE extname IN ('pg_search', 'vector') ORDER BY extname" \
    > "$proof/extensions.txt"
  if [ "$(wc -l < "$proof/extensions.txt")" -ne 2 ]; then
    echo '::error::tale-db must load both pg_search and vector'; exit 1
  fi
done
processor=$(docker exec "$name-db-1" uname -m)
echo "processor|$processor" >> "$proof/extensions.txt"
say "two databases on $processor and two object stores are ready after $((SECONDS - began)) s: $(head -n 2 "$proof/extensions.txt" | tr '|' ' ' | xargs)"

# It calls the package's script, never turbo: a proof is a run, not a replay from a cache.
run_half() { # <half>
  local half=$1 began=$SECONDS status=0 at
  at=postgres://tale:$password@127.0.0.1:$(port "$name-db-$half" 5432)
  mkdir -p "$work/config-$half" "$work/builtin-$half"
  (cd services/platform && exec env -u ITEST_LANES \
    DATABASE_URL="$at/tale_app" KNOWLEDGE_DATABASE_URL="$at/tale_knowledge" \
    ITEST_S3_ENDPOINT="http://127.0.0.1:$(port "$name-store-$half" 9000)" \
    ITEST_S3_ACCESS_KEY="$key" ITEST_S3_SECRET_KEY="$secret" \
    ITEST_REQUIRE_ALL_LANES=1 ITEST_HALF="$half" \
    TALE_CONFIG_DIR="$work/config-$half" TALE_CONFIG_BUILTIN_DIR="$work/builtin-$half" \
    bun run backend:integration) > "$proof/backend-integration-$half.log" 2>&1 || status=$?
  echo "$status $((SECONDS - began))" > "$work/ended-$half"
}
say "both halves run; their logs are $proof/backend-integration-1.log and -2.log"
run_half 1 & run_half 2 &
wait

# Green is: both halves ended well, and together they ran every lane of the suite.
tell() { say "$*"; printf '%s\n' "$*" >> "$proof/summary.txt"; }
red=0 lanes=0 suite=unknown
tally='^\[itest\] ([0-9]+/[0-9]+) checks passed across ([0-9]+)/[0-9]+ lanes.* half [12] of 2, and the suite has ([0-9]+) lanes.*$'
for half in 1 2; do
  log=$proof/backend-integration-$half.log
  if [ -n "${CI:-}" ]; then echo "::group::Half $half"; cat "$log"; echo '::endgroup::'; fi
  read -r status seconds < "$work/ended-$half"
  if [ "$status" != 0 ]; then red=1; fi
  if line=$(grep -E "$tally" "$log"); then
    lanes=$((lanes + $(sed -E "s#$tally#\\2#" <<< "$line")))
    suite=$(sed -E "s#$tally#\\3#" <<< "$line")
    tell "half $half: $(sed -E "s#$tally#\\1 checks passed across \\2 lanes#" <<< "$line") in $seconds s (exit $status)"
  else
    tell "half $half: no tally, the run ended before it printed one, after $seconds s (exit $status)"
  fi
done
for half in 1 2; do
  while IFS= read -r line; do tell "half $half: $line"; done < <(grep '^FAIL' "$proof/backend-integration-$half.log" | cut -c1-400)
done
if [ "$lanes" != "$suite" ]; then red=1; tell "only $lanes lanes ran, and the suite has $suite"; fi

# The migrations both databases accepted are those of the commit. A tree with a migration of its own is none yet.
if [ "$red" = 0 ] && [ -z "$(git status --porcelain -- '*/migrations')" ]; then
  bun tools/cli/scripts/check-deployment-acceptance.ts "$name-db-1" || { red=1; tell 'the migrations are not those of the commit'; }
fi
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo '## Backend integration'; echo; echo '```'; cat "$proof/summary.txt"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
fi
if [ "$red" = 0 ]; then say "every lane holds: $lanes of $suite"; else say "RED; the logs are in $proof"; fi
exit "$red"
