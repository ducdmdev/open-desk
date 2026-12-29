#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
address=http://localhost:8099
backups=$(mktemp -d)
export COMPOSE_PROJECT_NAME=open-desk-try DESK_VERSION=local
cd "$root/deploy"
[ ! -e .env ] || {
  echo 'deploy/.env exists: this folder holds an installation, and the trial would use its settings' >&2
  exit 1
}

finish() {
  status=$?
  if [ "$status" -ne 0 ]; then docker compose logs --tail 40 >&2 || true; fi
  docker compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf .env "$backups"
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM

says() {
  what=$1
  shift
  if "$@" >/dev/null; then
    printf '%s: yes\n' "$what"
  else
    printf '%s: NO\n' "$what"
    return 1
  fi
}

echo not-a-real-secret | ./setup.sh --address "$address" --admin alice --client-id trial-client >/dev/null 2>&1
docker compose build
docker compose up -d --wait
says 'The server answers through the entry' curl -fsS "$address/health"
says 'The web UI answers through the entry' curl -fsS "$address/today"
says 'The images carry the licence' docker compose exec -T server test -s LICENSE -a -s THIRD-PARTY-LICENSES.txt
says 'The file store takes a file' docker compose run --rm -T --no-deps --entrypoint sh store-init -c '
  mc alias set desk http://store:9000 desk-root "$ROOT_PASSWORD" && echo kept | mc pipe desk/desk-attachments/trial && mc rm desk/desk-attachments/trial'
says 'A backup is written' ./backup.sh "$backups"
says 'A restore brings it back' ./restore.sh "$backups"/desk-* --replace
says 'The server answers after the restore' curl -fsS "$address/health"
docker compose down
docker compose up -d --wait
says 'The desk starts again on its data' curl -fsS "$address/health"
