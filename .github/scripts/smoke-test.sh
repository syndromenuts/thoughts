#!/usr/bin/env bash
# Checks that an image starts, serves the page, runs as non-root, stops
# cleanly and refuses to start without a password.
#
# Usage: [CONTAINER_CLI=podman] smoke-test.sh image
set -euo pipefail

image=${1:?Usage: smoke-test.sh image}
cli=${CONTAINER_CLI:-docker}
name="thoughts-smoke-$$"

cleanup() {
  status=$?
  if ((status != 0)); then "$cli" logs "$name" || true; fi
  "$cli" rm --force "$name" "$name-nopass" >/dev/null 2>&1 || true
  "$cli" volume rm "$name" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

if output=$(timeout 20 "$cli" run --name "$name-nopass" "$image" 2>&1); then
  echo "The image started without a password."
  exit 1
fi
if [[ $output != *"THOUGHTS_PASSWORD must be set"* ]]; then
  echo "Unexpected failure without a password: $output"
  exit 1
fi

"$cli" run --detach --name "$name" --env THOUGHTS_PASSWORD=smoke-test \
  --volume "$name:/data" --publish 127.0.0.1::3000 "$image" >/dev/null
address=$("$cli" port "$name" 3000/tcp | head -n 1)

ready=false
for _ in {1..30}; do
  if curl -q --silent --fail --max-time 2 --output /dev/null "http://$address/"; then
    ready=true
    break
  fi
  sleep 1
done
if [[ $ready != true ]]; then
  echo "The page didn't load within the time limit."
  exit 1
fi

uid=$("$cli" exec "$name" id -u)
if [[ $uid == 0 ]]; then
  echo "The container is running as root."
  exit 1
fi

"$cli" stop --time 10 "$name" >/dev/null
code=$("$cli" inspect --format '{{.State.ExitCode}}' "$name")
if [[ $code != 0 ]]; then
  echo "The container didn't stop cleanly (exit code $code)."
  exit 1
fi

echo "Smoke test passed (uid $uid)."
