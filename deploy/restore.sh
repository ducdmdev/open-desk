#!/bin/sh
set -eu

usage() {
  cat <<'TEXT'
usage: deploy/restore.sh BACKUP_DIRECTORY [--replace]

Brings back the database and the attachment files of one backup made by deploy/backup.sh. A desk that holds data is
refused; --replace overwrites everything it holds. The server is stopped meanwhile and started again at the end.
TEXT
}

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

replace=''
backup=''
while [ $# -gt 0 ]; do
  case "$1" in
    --replace) replace=yes ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) fail "unknown option $1" ;;
    *)
      [ -z "$backup" ] || fail 'name one backup only'
      backup=$1
      ;;
  esac
  shift
done
[ -n "$backup" ] || {
  usage >&2
  exit 1
}
[ -f "$backup/complete" ] && [ -s "$backup/database.dump" ] && [ -d "$backup/files" ] ||
  fail "$backup is not a complete backup of deploy/backup.sh (database.dump, files/ and complete)"
backup=$(CDPATH='' cd -- "$backup" && pwd)

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
cd "$here"

image=$(docker compose config --images check | head -n 1)
docker image inspect "$image" >/dev/null 2>&1 ||
  fail 'The desk is not installed here yet. Install it first (docs/install.md), then restore. Nothing was changed.'

sql() {
  docker compose exec -T postgres psql -U desk -d "$1" -v ON_ERROR_STOP=1 -At -c "$2"
}

owner=$(id -u)
group=$(id -g)
if [ "$owner" = 0 ]; then
  owner=1000
  group=1000
fi

store() {
  # shellcheck disable=SC2016
  docker compose run --rm -T --no-deps --volume "$backup/files:/backup:ro" --user "$owner:$group" --entrypoint sh store-init -c '
    set -eu
    mc alias set desk http://store:9000 desk-root "$ROOT_PASSWORD" >/dev/null
    '"$1"
}

docker compose up -d --wait postgres store >&2
docker compose run --rm -T --no-deps store-init >/dev/null

held=0
if [ "$(sql desk "select to_regclass('public.tickets') is not null")" = t ]; then
  held=$(sql desk 'select (select count(*) from tickets) + (select count(*) from error_sources)
    + (select count(*) from sessions) + (select count(*) from api_tokens)
    + (select count(*) from projects where not is_default)')
fi
files=$(store 'mc ls --recursive desk/desk-attachments' | wc -l | tr -d ' ')
if [ "$held" != 0 ] || [ "$files" != 0 ]; then
  [ -n "$replace" ] || fail "This desk holds data ($held database records, $files files). Nothing was changed.
To overwrite all of it with the backup, run the same command with --replace."
fi

docker compose stop entry server >&2 2>/dev/null || docker compose stop server >&2

sql postgres 'drop database if exists desk_restore with (force)' >/dev/null
sql postgres 'create database desk_restore template template0' >/dev/null
docker compose exec -T postgres pg_restore -U desk -d desk_restore --exit-on-error --no-owner <"$backup/database.dump" ||
  fail 'The database of this backup could not be read. Nothing was changed; start the desk with: docker compose up -d'

store 'mc mirror --quiet --overwrite /backup desk/desk-attachments >/dev/null'

sql postgres 'drop database if exists desk with (force)' >/dev/null
sql postgres 'alter database desk_restore rename to desk' >/dev/null

store 'mc mirror --quiet --overwrite --remove /backup desk/desk-attachments >/dev/null'

docker compose up -d --wait >&2
printf 'Checking the attachments against the files:\n'
docker compose exec -T server bun verify-attachments.js ||
  fail "Restored from $backup, but the attachments and the files do not match (see above)."
printf 'Restored from %s\n' "$backup"
