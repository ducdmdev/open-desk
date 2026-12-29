#!/bin/sh
set -eu

usage() {
  cat <<'TEXT'
usage: deploy/setup.sh [--address URL] [--admin LOGIN] [--client-id ID] [--client-secret-file FILE] [--own-proxy]

Writes deploy/.env (mode 600) with new random secrets. It asks for what is not given. The client secret is asked for
without echo, read from a file, or read as one line from standard input; it is never an argument.

  --address    the address people open: https://desk.example.com, or http://localhost:8080 for a trial
  --admin      GitHub login of the first admin
  --own-proxy  your own proxy sits in front; the built-in entry is left out
TEXT
}

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
target="$here/.env"
address=''
admin=''
client_id=''
secret_file=''
own_proxy=''

while [ $# -gt 0 ]; do
  case "$1" in
    --address | --admin | --client-id | --client-secret-file)
      [ $# -ge 2 ] || fail "$1 needs a value"
      case "$1" in
        --address) address=$2 ;;
        --admin) admin=$2 ;;
        --client-id) client_id=$2 ;;
        *) secret_file=$2 ;;
      esac
      shift 2
      ;;
    --own-proxy)
      own_proxy=yes
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail 'unknown argument; the client secret is never an argument'
      ;;
  esac
done

command -v docker >/dev/null 2>&1 || fail 'docker is not installed'
command -v openssl >/dev/null 2>&1 || fail 'openssl is not installed'
docker compose version >/dev/null 2>&1 || fail 'docker compose (version 2) is not installed'
[ ! -e "$target" ] || fail "$target exists already and is not overwritten; move it away to make a new one"

ask() {
  if [ -t 0 ]; then printf '%s: ' "$1" >&2; fi
  IFS= read -r answer || [ -n "$answer" ] || fail "no answer for: $1"
}

plain_value() {
  case "$2" in
    '') fail "$1 is empty" ;;
    *\\*) fail "$1 holds a backslash, which the settings file cannot keep" ;;
    '<'*'>') fail "$1 is still a placeholder" ;;
  esac
}

if [ -z "$address" ]; then
  ask 'Address people open (https://desk.example.com, or http://localhost:8080 for a trial)'
  address=$answer
fi
address=$(printf '%s' "${address%/}" | tr '[:upper:]' '[:lower:]')

case "$address" in
  https://*) scheme=https rest=${address#https://} ;;
  http://*) scheme=http rest=${address#http://} ;;
  *) fail 'the address must start with https:// or http://localhost' ;;
esac
case "$rest" in
  '' | */* | *'?'* | *'#'* | *@* | *' '*) fail 'the address is a host, with an optional port, and nothing else' ;;
esac
case "$rest" in
  '[::1]'*) host='[::1]' port=${rest#'[::1]'} port=${port#:} ;;
  *:*) host=${rest%:*} port=${rest##*:} ;;
  *) host=$rest port='' ;;
esac
case "$port" in
  *[!0-9]*) fail 'the port in the address must be a number' ;;
esac
local_host=''
case "$host" in
  localhost | 127.0.0.1 | '[::1]') local_host=yes ;;
  *[!a-z0-9.-]*) fail 'the host name in the address holds a character a host name cannot have' ;;
esac
if [ "$scheme" = http ] && [ -z "$local_host" ]; then
  fail 'plain http is only for a trial on localhost; use https for this host'
fi
if { [ "$scheme" = https ] && [ "$port" = 443 ]; } || { [ "$scheme" = http ] && [ "$port" = 80 ]; }; then
  port=''
  address="$scheme://$host"
fi

if [ "$scheme" = https ]; then
  https_port=${port:-443}
  http_port=80
else
  http_port=${port:-80}
  https_port=$((http_port + 363))
fi
if [ -n "$local_host" ]; then bind=127.0.0.1; else bind=0.0.0.0; fi
callback="$address/api/auth/github/callback"

printf '\nIn your GitHub App or OAuth app, the callback URL is:\n\n  %s\n\n(docs/github.md says how to create the app.)\n\n' "$callback" >&2

if [ -z "$admin" ]; then
  ask 'GitHub login of the first admin'
  admin=$answer
fi
case "$admin" in
  '' | -* | *- | *[!A-Za-z0-9-]*) fail 'the first admin must be a GitHub login' ;;
esac

if [ -z "$client_id" ]; then
  ask 'GitHub client id'
  client_id=$answer
fi
plain_value 'the client id' "$client_id"

if [ -n "$secret_file" ]; then
  [ -r "$secret_file" ] || fail 'the client secret file cannot be read'
  IFS= read -r client_secret <"$secret_file" || [ -n "$client_secret" ] || fail 'the client secret file is empty'
elif [ -t 0 ]; then
  trap 'stty echo' EXIT
  trap 'exit 130' INT TERM
  stty -echo
  ask 'GitHub client secret (not shown)'
  stty echo
  trap - EXIT INT TERM
  printf '\n' >&2
  client_secret=$answer
else
  ask 'GitHub client secret'
  client_secret=$answer
fi
client_secret=$(printf '%s' "$client_secret" | tr -d '\r')
plain_value 'the client secret' "$client_secret"

quoted() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/\\\\'/g")"
}

line() {
  printf '%s=%s\n' "$1" "$(quoted "$2")"
}

random() {
  value=$(openssl rand -hex "$1")
  [ ${#value} -eq $(($1 * 2)) ] || fail 'openssl made no random value'
  printf '%s' "$value"
}

session_secret=$(random 32)
db_password=$(random 24)
root_password=$(random 16)
s3_secret=$(random 16)

umask 077
draft="$target.new.$$"
trap 'rm -f "$draft"' EXIT
{
  printf '%s\n' '# Written by deploy/setup.sh. deploy/.env.example explains every key. Keep a copy somewhere safe:'
  printf '%s\n' '# without these secrets a backup of this desk is harder to bring back.'
  line DESK_PUBLIC_URL "$address"
  line DESK_BOOTSTRAP_ADMIN_LOGIN "$admin"
  line GITHUB_CLIENT_ID "$client_id"
  line GITHUB_CLIENT_SECRET "$client_secret"
  line DESK_SESSION_SECRET "$session_secret"
  line DESK_DB_PASSWORD "$db_password"
  line DESK_STORE_ROOT_PASSWORD "$root_password"
  line DESK_S3_SECRET_KEY "$s3_secret"
  line DESK_BIND "$bind"
  line DESK_HTTP_PORT "$http_port"
  line DESK_HTTPS_PORT "$https_port"
  if [ -n "$own_proxy" ]; then line COMPOSE_FILE 'compose.yml:compose.own-proxy.yml'; fi
} >"$draft"
chmod 600 "$draft"
ln "$draft" "$target" || fail "$target exists already and is not overwritten"

printf '\nWrote %s (mode 600).\n\nStart the desk:\n\n  cd %s\n  docker compose up -d\n\nThen open %s\n' \
  "$target" "$(quoted "$here")" "$address"
