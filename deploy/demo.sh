#!/bin/sh
set -eu
data=/tmp/demo
rm -rf "$data"
initdb -D "$data" -U desk -A trust --locale=C.UTF-8 >/tmp/initdb.log 2>&1 || {
  cat /tmp/initdb.log >&2
  exit 1
}
pg_ctl -D "$data" -w -l /tmp/postgres.log \
  -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp -c fsync=off" start >/dev/null || {
  cat /tmp/postgres.log >&2
  exit 1
}
createdb -h 127.0.0.1 -U desk desk
APP_VERSION="${APP_VERSION:-$(cat /app/VERSION)}"
DESK_DATABASE_URL=postgresql://desk@127.0.0.1:5432/desk
export APP_VERSION DESK_DATABASE_URL
exec bun demo.js
