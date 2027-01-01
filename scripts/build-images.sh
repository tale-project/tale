#!/usr/bin/env bash
# Can Tale's images be built? Builds them with Docker, as a release does, and keeps none.
#
# Usage:
#   bun run docker:check                                    # every image, complete
#   bun run docker:check web sandbox-runtime:daemon-build   # these: an image, or one stage of it
#   bun run docker:check --no-cache                         # download and build everything again
#
# PACKAGES_FROM names a server on this machine that has the npm packages, as the runners' machines do. Without it they
# come from npm. The install writes that address into the lock file inside the image: right for these, which nobody
# keeps, and for no others.
#
# JOBS says how many are built at once (2). One that fails gets a second try, for what a registry's bad minute broke;
# it goes on from the steps that are done. Docker's build cache keeps the steps, as after any build.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [ "${1:-}" = --one ]; then
  target=$2
  service=${target%%:*}
  log=$(mktemp)
  trap 'rm -f "$log"' EXIT
  build=(docker buildx build --progress=plain --output=type=cacheonly --file "services/$service/Dockerfile")
  if [ "$target" != "$service" ]; then build+=(--target "${target#*:}"); fi
  # The steps reach that server only on the machine's own network.
  if [ -n "${PACKAGES_FROM:-}" ]; then build+=(--network=host --build-arg "BUN_CONFIG_REGISTRY=$PACKAGES_FROM"); fi
  if "${build[@]}" ${NO_CACHE:+--no-cache} . > "$log" 2>&1; then
    echo "$target: built in $SECONDS s"
  elif echo "$target: failed after $SECONDS s, once more" && "${build[@]}" . > "$log" 2>&1; then
    echo "$target: built in $SECONDS s, at the second try"
  else
    echo "$target: NOT BUILT, the end of its log:"
    tail -n 40 "$log" | sed "s/^/$target  |/"
    exit 1
  fi
  exit
fi

targets=()
for argument in "$@"; do
  case $argument in
    --no-cache) export NO_CACHE=1 ;;
    *) targets+=("$argument") ;;
  esac
done
if [ ${#targets[@]} -eq 0 ]; then
  for file in services/*/Dockerfile; do
    file=${file%/Dockerfile}
    targets+=("${file#services/}")
  done
fi

# xargs starts every one, whatever became of those before it, and fails when one did.
printf '%s\n' "${targets[@]}" | xargs -n 1 -P "${JOBS:-2}" bash scripts/build-images.sh --one
