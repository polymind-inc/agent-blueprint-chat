#!/usr/bin/env bash
set -euo pipefail

image=${1:?Specify the local image to verify}
container=$(docker run --detach --publish 127.0.0.1:4317:4317 \
  --tmpfs /data:mode=0755 \
  --env CONTAINER_APP_NAME=smoke --env CONTAINER_APP_ENV_DNS_SUFFIX=example.test \
  --env CONTAINER_APP_PORT=4317 --env ENTRA_CLIENT_SECRET=test-only \
  --env ENTRA_TENANT_ID=11111111-1111-1111-1111-111111111111 \
  --env ENTRA_CLIENT_ID=22222222-2222-2222-2222-222222222222 "$image")
cleanup() {
  if (( $? != 0 )); then
    docker logs "$container" >&2 || true
  fi
  docker rm --force "$container" >/dev/null || true
}
trap cleanup EXIT
state=$(curl --fail --silent --show-error --retry 10 --retry-all-errors --retry-delay 1 \
  --max-time 3 --header 'Host: smoke.example.test' http://127.0.0.1:4317/api/state)
jq -e '.registrationLocked == true' <<< "$state"
docker exec "$container" grep -Eq '^Uid:[[:space:]]+0[[:space:]]+0[[:space:]]' /proc/1/status
docker exec "$container" sh -ec '
  file=$(mktemp /data/.registry-check.XXXXXX)
  printf "registry smoke test\n" > "$file"
  mv "$file" "$file.saved"
  test "$(cat "$file.saved")" = "registry smoke test"
  rm "$file.saved"
'
