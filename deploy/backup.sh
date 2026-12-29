#!/bin/sh
set -eu

usage() {
  cat <<'TEXT'
usage: deploy/backup.sh [--online] [DIRECTORY]

Writes DIRECTORY/desk-<time>/ with the database and the attachment files (DIRECTORY is deploy/backups when not given).
The server is stopped while the two are copied, so both are from the same moment; senders get an error for that time.
--online keeps it running: a file attached or removed during the backup may then be missing from one of the two.
The settings file deploy/.env is not in the backup.
TEXT
}

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

online=''
parent=''
while [ $# -gt 0 ]; do
  case "$1" in
    --online) online=yes ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) fail "unknown option $1" ;;
    *)
      [ -z "$parent" ] || fail 'name one directory only'
      parent=$1
      ;;
  esac
  shift
done

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
[ -n "$parent" ] || parent="$here/backups"
umask 077
mkdir -p "$parent"
parent=$(CDPATH='' cd -- "$parent" && pwd)
cd "$here"

running=$(docker compose ps --status running --services)
is_running() {
  printf '%s\n' "$running" | grep -qx "$1"
}
is_running postgres || fail 'the database is not running; start the desk first: docker compose up -d'
is_running store || fail 'the file store is not running; start the desk first: docker compose up -d'

target="$parent/desk-$(date -u +%Y%m%dT%H%M%SZ)"
[ ! -e "$target" ] || fail "$target exists already"
mkdir "$target" "$target/files"

owner=$(id -u)
group=$(id -g)
if [ "$owner" = 0 ]; then
  owner=1000
  group=1000
  chown "$owner:$group" "$target/files"
  chmod 711 "$parent" "$target"
fi

restart=''
finish() {
  status=$?
  if [ -n "$restart" ]; then docker compose start server >&2 || status=1; fi
  if [ "$status" -ne 0 ]; then printf 'The backup is not complete: %s\n' "$target" >&2; fi
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM

if [ -z "$online" ] && is_running server; then
  restart=yes
  docker compose stop server >&2
fi

docker compose exec -T postgres pg_dump -U desk -Fc desk >"$target/database.dump"

# shellcheck disable=SC2016
docker compose run --rm -T --no-deps --user "$owner:$group" --volume "$target/files:/backup" --entrypoint sh store-init -c '
  set -eu
  mc alias set desk http://store:9000 desk-root "$ROOT_PASSWORD" >/dev/null
  mc mirror --quiet desk/desk-attachments /backup >/dev/null
'

date -u +%Y-%m-%dT%H:%M:%SZ >"$target/complete"
printf 'Backup written: %s\n' "$target"
