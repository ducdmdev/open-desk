# Install and run a desk

You need a machine with Docker (Engine 25 or newer, with Compose v2), `git` and `openssl`. No Bun and no Node. For
everyone but a trial on your own computer, also a host name that points at the machine, with ports 80 and 443 open.

## Install

1. Create a GitHub App or OAuth app for sign-in ([GitHub](github.md#sign-in)). Its callback URL is
   `<address of the desk>/api/auth/github/callback`.
2. Set up and start:

<!-- example: install-start -->
```sh
git clone https://github.com/ducdmdev/open-desk desk
cd desk
deploy/setup.sh
cd deploy && docker compose up -d
```

`setup.sh` asks for the address, the GitHub login of the first admin, and the client id and secret. It makes every other
secret itself and writes `deploy/.env` (mode 600). It never overwrites that file. Keep a copy of it away from the
machine. `deploy/.env.example` explains every key.

The address is `https://desk.example.com` (the certificate is fetched by itself) or, for a trial,
`http://localhost:8080` (only this computer reaches it). Open exactly that address and sign in as the first admin.
Today then leads you in 4 steps: name a project, connect a program, see its first error, connect your AI client
([add your program](adopt.md) says more about each). Each step is ticked from what the desk holds, so another admin goes
on where you stopped, and everybody else reads whom to ask. What is still missing after that stays on Today under
**Still to add**. `docker compose ps` shows five services as `healthy`.

The commands below that start with `docker compose` run in `deploy/`.

## Update

<!-- example: install-update -->
```sh
deploy/backup.sh
git pull
cd deploy
docker compose pull && docker compose run --rm check && docker compose up -d
```

`git pull` brings the settings of the newest version, and they name its images. The new images are fetched and checked
against your settings while the desk runs; if the check names a setting, the old desk stays up. Then the server, the web
server and the entry are replaced: a request the server is working on is finished (20 seconds at most, else it is cut
and nothing of it is saved), and for a few seconds new requests get `502`, so a sender has to send again. The database is
migrated when the server starts. Data, settings and sign-ins stay.

A migration cannot be undone. So going back means the old code and the backup from before the update. Whatever happened
since that backup is lost. In the folder of the installation:

<!-- example: install-rollback -->
```sh
git checkout v<the version you ran before>
cd deploy && docker compose pull
./restore.sh backups/desk-<time> --replace
```

The folder then stands on that version and on no branch. Before the next update run `git checkout main`, else
`git pull` refuses.

`GET /health` shows the version that runs, as `version`. `GET /health/version` answers only that, as
`{"version":"…"}`, without a sign-in and with `200` also while `/health` answers `503`.

A desk can be an environment of itself, or of another desk: on the **Environments** page give the version address
`<address of the desk>/health/version` and the version field `version`. The published images answer with their
release number, which an environment needs.

## Build the images yourself

To run a change of your own, or when your machine may not fetch from `ghcr.io`:

<!-- example: install-build -->
```sh
echo "DESK_VERSION='local'" >> .env
docker compose build
docker compose up -d
```

An update is then `docker compose build` instead of `docker compose pull`. `GET /health` shows the commit, unless you set
`APP_VERSION` before you build. A desk that is an environment needs that: a commit is no release number.

## Back up and restore

<!-- example: install-backup -->
```sh
deploy/backup.sh
deploy/backup.sh --online /var/backups/desk
deploy/restore.sh /var/backups/desk/desk-<time> --replace
```

A backup is a new folder `desk-<time>/` in `DIRECTORY` (default `deploy/backups/`): the database and the attachment
files. The server is stopped while both are copied, so they are from the same moment; senders get an error for that
time. With `--online` it keeps running, and a file attached or removed during the backup may then be in one of the two
only. `deploy/.env` is not in the backup. Old backups are not removed. For a nightly copy, put
`/path/to/desk/deploy/backup.sh /var/backups/desk` in cron, and copy the folders to another machine.

A restore is refused while the desk holds data; `--replace` overwrites all of it. At the end it compares every
attachment with its file. On a new machine, first copy your saved `.env` to `deploy/.env` and install as above, then
restore. With another `.env` (from `setup.sh`) the data is the same, and everyone signs in again.

## Project files and the collector

The server image holds the command that applies a [project file](project-file.md#commands). When the desk cannot reach
your log store, run a [collector](sources.md#collector) next to it.

A personal token for the API or an AI client, when the web page is no way for you:

<!-- example: install-token -->
```sh
docker compose exec server bun token.js --login <github-login> --name laptop
```

## Logs and what to watch

The desk writes its log lines to standard output, one JSON object per line. A few lines from libraries, and the report
of a crash, are plain text. Docker keeps 3 files of 10 MB for each service.

<!-- example: install-logs -->
```sh
docker compose logs -f server
docker compose ps
curl -sS <address of the desk>/health
```

| Watch | It is fine when |
| --- | --- |
| `docker compose ps` | Every service is `healthy`. |
| `GET /health` | `200` with `"ok":true`. A `503` means a source the desk reads, or a collector, is failing. |
| `GET /health/version` | `200` with the version, whenever the server answers at all. |
| Lines with `"level":"error"` | There are few. Each one names what failed in `msg`. |
| Error sources, in the web UI | No source says **Not read for**, **Silent for** or **60 new tickets in 1 hour** for long. |
| Disk | There is room for the database, the attachments and the backups. |
| Backups | A recent one exists on another machine, and you have restored one once. |

## Your own proxy

Leave the built-in entry out with `deploy/setup.sh --own-proxy`, or set `COMPOSE_FILE` in `.env` as
`deploy/.env.example` shows. On a desk that already runs, then remove the entry, which still holds its ports:
`docker compose rm -sf entry`, and `docker compose up -d`. The server listens on `127.0.0.1:3600` and the web server on
`127.0.0.1:3601`, so your proxy runs on the same machine. It has to:

- send `/api`, `/mcp`, `/health`, `/oauth`, `/otlp` and `/.well-known` to the server and everything else to the web
  server;
- set `X-Forwarded-For` to the address of the client (the desk limits requests by it);
- allow bodies of 36 MB (an attachment over MCP);
- wait up to five minutes for an answer: moving thousands of tickets to another project, or closing them by a change of
  the release rules, the workflow or the environments, can take close to a minute on a busy machine.

It should also compress scripts, styles and JSON, as the built-in entry does: neither server does it itself, and the
scripts are 3 times as large without.

With nginx:

<!-- example: install-nginx -->
```nginx
server {
    listen 443 ssl;
    server_name desk.example.com;
    ssl_certificate /etc/ssl/desk.example.com.crt;
    ssl_certificate_key /etc/ssl/desk.example.com.key;
    client_max_body_size 36m;
    gzip on;
    gzip_types text/css text/javascript application/json image/svg+xml;

    location ~ ^/(api|mcp|health|oauth|otlp|\.well-known)(/|$) {
        proxy_pass http://127.0.0.1:3600;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_read_timeout 300s;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;
    }

    location / {
        proxy_pass http://127.0.0.1:3601;
        proxy_set_header Host $http_host;
    }
}
```

## Sizes

- Disk: the images are about 1 GB together (Postgres 480 MB, file store 150 MB, server 120 MB, web 110 MB, entry
  and the file store's client 115 MB), plus your data and backups.
- Memory: the containers are limited to 1 GB each for server, database and file store, and 256 MB each for web
  server and entry. Idle, the whole stack used about 500 MB.
- Database connections: each server process opens at most 10, of which at most 6 take in errors, so a flood of errors
  leaves room for people. Postgres allows 100.
- Attachments: 10 MB each and 20 per ticket unless set in `.env` (at most 25 MB).

## When the desk does not start

For problems with tickets, sources, sign-in, GitHub or the AI agent, see [troubleshooting](troubleshooting.md).

| What you see | What to do |
| --- | --- |
| `... is not set in deploy/.env` | Set the key that is named. Until then every `docker compose` command refuses. |
| `service "check" didn't complete successfully` | `docker compose logs check` names the setting. The new server was not started: correct it and run `docker compose up -d` again. |
| `password authentication failed for user "desk"` in `logs server` | The database password was fixed at the first start. Put the old one back, or give the database the new one: `docker compose exec postgres psql -U desk -c "alter user desk password '<new>'"`. |
| `database "desk" does not exist` or `no pg_hba.conf entry` in `logs postgres`, on a desk that has never worked | The very first start was cut off. There is nothing in it yet: `docker compose down -v`, then start again. If it happened during a restore, run the same `restore.sh` command again instead. |
| The build stands still at `resolve image config` or a pull never starts | Docker waits for its login helper, not for the desk. Restart Docker, or run `docker logout` if you need no private images. |
| Sign-in comes back with an error | Open exactly `DESK_PUBLIC_URL`, and give GitHub the callback URL above. `docker compose logs server` says why. |
| Someone may not sign in | An admin invites them under **Settings**, **People**, or chooses **Let in again** there if they are **Locked out**. |
| No certificate | The name must point at this machine and ports 80 and 443 be reachable. `docker compose logs entry`. |
| A port is in use | Change the port in `DESK_PUBLIC_URL` and in `DESK_HTTP_PORT` or `DESK_HTTPS_PORT`. |
| Many users hit the request limit together | The entry sees one address for all of them, as behind a load balancer. Use your own proxy and send the real one. |
| Anything else | `docker compose ps` and `docker compose logs --tail 100 <service>`. |

`docker compose down` stops the desk and keeps the data. `docker compose down -v` deletes it.

Not tried: a public host name with its certificate, ports 80 and 443, and the sign-in of real GitHub.
