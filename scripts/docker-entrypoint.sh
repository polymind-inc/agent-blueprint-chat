#!/bin/sh
set -eu

if [ "$(id -u)" != 0 ]; then
  exec docker-entrypoint.sh "$@"
fi

# A volume mounted at /data replaces the directory owned by node in the image.
if [ "${AGENT_REGISTRY_DIR:-/data}" = /data ] &&
  ! setpriv --reuid=node --regid=node --init-groups sh -c 'test -w /data && test -x /data'; then
  install -d -o node -g node -m 0700 /data
fi

exec setpriv --reuid=node --regid=node --init-groups --no-new-privs docker-entrypoint.sh "$@"
