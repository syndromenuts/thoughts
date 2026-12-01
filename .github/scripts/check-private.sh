#!/usr/bin/env bash
# Succeeds only if the GHCR package exists and is private:
#   1. CI's credentials can read IMAGE:bootstrap, so the package exists.
#   2. Anonymous access to the same tag is explicitly denied.
# Anything else fails, including errors and unexpected responses. Both checks
# are needed because GHCR also denies anonymous access to missing packages.
#
# Usage: GHCR_USER=... GHCR_TOKEN=... check-private.sh owner/name
set -euo pipefail

image=${1:?Usage: check-private.sh owner/name}
: "${GHCR_USER:?}" "${GHCR_TOKEN:?}"
registry=${REGISTRY_URL:-https://ghcr.io}
timeout=${CHECK_TIMEOUT:-20}

token_url="$registry/token?service=ghcr.io&scope=repository:$image:pull"
manifest_url="$registry/v2/$image/manifests/bootstrap"
accept='Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'

body=$(mktemp)
trap 'rm -f "$body"' EXIT

fail() {
  echo "::error::$1 See \"Set up the private package\" in README.md."
  exit 1
}

# Prints the HTTP status and saves the response in $body. -q ignores any saved
# curl settings. Credentials arrive on stdin, so they never appear in the
# process list.
request() {
  curl -q --silent --show-error --max-time "$timeout" --output "$body" --write-out '%{http_code}' "$@"
}

read_token() {
  jq -er '.token | select(type == "string" and length > 0)' "$body" 2>/dev/null
}

get_manifest() {
  printf 'header = "Authorization: Bearer %s"\n' "$1" | request --config - --header "$accept" "$manifest_url"
}

# 1. With CI's credentials.
status=$(printf 'user = "%s:%s"\n' "$GHCR_USER" "$GHCR_TOKEN" | request --config - "$token_url") ||
  fail "Couldn't reach the registry to log in."
[[ $status == 200 ]] || fail "CI can't access $image (login returned HTTP $status)."
token=$(read_token) || fail "The registry's login response had no token."
status=$(get_manifest "$token") || fail "Couldn't reach the registry to read $image:bootstrap."
[[ $status == 200 ]] || fail "CI can't read $image:bootstrap (HTTP $status)."

# 2. Without credentials.
status=$(request "$token_url") || fail "Couldn't reach the registry for the anonymous check."
if [[ $status == 200 ]]; then
  token=$(read_token) || fail "The registry's anonymous response had no token."
  status=$(get_manifest "$token") || fail "Couldn't reach the registry for the anonymous check."
fi

case $status in
  401 | 403) echo "$image exists and is private." ;;
  200) fail "$image IS PUBLIC: anyone can read it." ;;
  *) fail "Anonymous access to $image wasn't explicitly denied (HTTP $status)." ;;
esac
