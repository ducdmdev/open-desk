# Troubleshooting

Start from what you see. Where the desk says something about a problem, its words are a heading here. For problems with
the installation itself (start, password, certificate, ports), see [install](install.md#when-the-desk-does-not-start).
The commands below run in `deploy/`.

<!-- example: trouble-logs -->
```sh
docker compose ps
docker compose logs --tail 100 server
```

| You see |
| --- |
| [No ticket comes](#no-ticket-comes) |
| [Too many tickets](#too-many-tickets) |
| [Tickets that should be one](#tickets-that-should-be-one) |
| [One ticket that should be two](#one-ticket-that-should-be-two) |
| [Nobody can sign in](#nobody-can-sign-in) |
| [The desk does not answer](#the-desk-does-not-answer) |
| [GitHub shows nothing](#github-shows-nothing) |
| [The AI agent does not run](#the-ai-agent-does-not-run) |
| [A fix does not move the ticket](#a-fix-does-not-move-the-ticket) |

## No ticket comes

First look at the source: **Settings**, your project, **Error sources**. Its line says what the desk knows
([health words](sources.md#health-words)).

The same kind of error already has a ticket. Then it only counts. Search the board for it, also among closed
tickets.

The board shows another project. Check the project named on the board and the filters.

The error is old. HTTP push and OTLP refuse errors older than 7 days.

### Nothing can send to it

The source has no token that works: none, all revoked, all ended, or its collector is locked out. Choose **Make token**
and give it to your program or collector, or let the collector in under **Settings**, **People**.

### No error yet

HTTP push and OTLP: no request reached the source. Read what your program gets back:

| Your program gets | Cause |
| --- | --- |
| No connection | Wrong address. A program in a container cannot use `localhost` for a desk on the host. |
| `401` | No token, a wrong token, a revoked one or one that has ended. |
| `403 error_source_disabled` | The source is switched off. |
| `403 origin_not_allowed` | A web page whose origin is not in **Web pages that may send**. |
| `404` | Wrong path. It is `/api/ingest/errors` for HTTP push, and `/otlp/…` for OTLP. |
| `429` | Too many requests, or the limit of 60 new tickets an hour. |

HTTP push: the answer is `202` but no ticket. Read the counts. `duplicates` means the `id` was sent before. `rejected`
names the field that is wrong. `ignored` means dropped on purpose, and `ignoredReasons` says why.

OTLP: the program runs, but nothing arrives.

- The endpoint ends in `/otlp`.
- The protocol is HTTP, not gRPC: set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`.
- In `OTEL_EXPORTER_OTLP_HEADERS` the space is written `%20`.
- Only errors are kept: a log record at ERROR or higher, or a span with status ERROR.
- A short program must shut the SDK down before it ends, or the last batch is lost.
- An ignore rule can drop what arrives. The line of the source then says **A rule** and how many reports it dropped.
- The token is of an `otlp` source. A token of an `http` source does not open `/otlp`.

Many SDKs do not say which status they get. Ask the desk yourself, with the address and the token your program uses:

<!-- example: trouble-otlp -->
```sh
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$OTEL_EXPORTER_OTLP_ENDPOINT/v1/logs" \
  -H "Authorization: Bearer $DESK_SOURCE_TOKEN" -H 'Content-Type: application/json' -d '{}'
```

`200` means that address and token are right; nothing is stored. Any other number is in the table above.

### A rule dropped reports

The line of the source says it: **A rule** dropped them, or they **had a level below error**. One can hide the other.

- A level below `error`: send `error` or `fatal`. The answer of HTTP push names it `level`.
- A rule of the project matches (`ignore_rule`). Open the project's **Ignore rules** page (the line of the source links
  to it) and switch the rule off in its menu there. A rule marked **For the whole desk** holds for every project, and
  switching it off there does so for every project. A rule counts only reports that passed the level check, so a rule
  that says it has dropped nothing can still drop your report once the level is right.

### Not read, never read or silent

VictoriaLogs and VictoriaTraces: **Not read for** and **Never read** say why, such as **connection refused**. Choose
**Read now**. Check the **Environment tag** (it must equal `deployment.environment` in your logs) and **Services**. A
log line needs level `error` or `fatal`. The first read looks back 24 hours. `DESK_SCAN_ENABLED` must be `true` (an
installation sets it).

Collector: **Silent for** means it stopped reporting. Read its log: `docker compose -f compose.collector.yml logs
collector`. It says when the desk refused it (wrong token), or when **What it sends** and environment do not match the
source. A source that says **Nothing can send to it** needs a new token.

### 60 new tickets in 1 hour

One source opens at most 60 new tickets an hour. Errors that match a ticket still count. New kinds of error are not
stored: a program is told to send them again, and a store is read again later. Add [ignore
rules](adopt.md#7-ignore-rules) for the noise.

## Too many tickets

- Add [ignore rules](adopt.md#7-ignore-rules) for noise. **Ignore errors like this…** in the ⋯ menu of a ticket starts
  a rule.
- Mute one error: choose **Mute** in the ⋯ menu of its ticket. It still counts and stays quiet: it does not reopen the
  ticket, makes no comments and starts no analysis by itself. An ignore rule is different: it drops matching errors, so
  they are not counted at all. A muted ticket says so; **Unmute** ends it. The board filter **Muted** shows the muted
  ones. An AI client can do the same (`mute_fingerprint`, in the [tool set](mcp.md#tool-sets-and-read-only) `triage`).
- Messages with changing words make new tickets: see the next part.

## Tickets that should be one

The desk builds one ticket from service, error code or exception type, operation and message. From the message and the
operation it takes out numbers, ids, dates, e-mail addresses, addresses, paths and text in quotes.

A number stays or goes as a whole:

- A number that stands alone goes out.
- A number with a unit goes out together with the unit: `after 5ms` and `after 1523ms` are one ticket.
- A number that is part of a word stays when it has up to 4 digits, because it is a name or a code: `step11`, `E1001`.
- It goes out when it has 5 or more, because it is an id: `user12345` is read as `user<n>`.

A unit stands directly behind its number. The units are, for time,
`ns us µs ms msec msecs s sec secs second seconds m min mins minute minutes h hr hrs hour hours d day days`
and, for size, `B byte bytes kB KB MB GB TB KiB MiB GiB TiB kb mb gb tb`. Any other word keeps a short number:
`3retries` and `5retries` are two tickets, so write `3 retries`. A hexadecimal number such as `0x80070005` is a code
and stays. From 9 digits behind `0x` it is an address in memory and goes out.

Other changing words stay, for example a name in `User anna not found`. Fix it in your program: write
`User "anna" not found`, or leave the value out of the message.

For tickets that exist already, group them. On the one that shall not stay, choose **Link to a ticket** in the ⋯ menu,
then **Same failure as…**, find the other one by key, title or message, and confirm. An AI client can do the same
(`group_ticket`, [MCP](mcp.md#grouping-duplicates)).

Grouping marks the ticket as the same failure and links the two. It does not add their counts together and changes no
status: new errors of the grouped ticket still count on it, and it still reopens if it was closed and the error comes
back. The AI agent writes nothing on it while it is grouped. The ticket that stays lists what is grouped under it.

## One ticket that should be two

Two failures share a ticket when service, error code or exception type, operation and message are the same, once the
[numbers are out](#tickets-that-should-be-one). So `step11` and `step12` are two tickets, and so are `E1001` and
`E1002`. But `step 11` and `step 12` are one, and so are `user12345` and `user67890`, or `after 5ms` and `after 1523ms`.
Give two such failures different values: an `operation` (the route or job), a `code`, or an exception class of their
own. New errors then go to new tickets. A ticket that the desk or a person grouped can be taken apart with
**Take it out** on it, or with `ungroup_ticket`.

## Nobody can sign in

The sign-in page says why.

- **This GitHub account may not use** this desk: an admin adds the person under **Settings**, **People**. An invitation
  does not let in somebody who is **Locked out** there: an admin chooses **Let in again** in the ⋯ menu of that person.
- **The sign-in failed** or **GitHub did not finish the sign-in**: open exactly the address in `DESK_PUBLIC_URL`. The
  callback URL on GitHub is `<that address>/api/auth/github/callback`. Check `GITHUB_CLIENT_ID` and
  `GITHUB_CLIENT_SECRET`, then `docker compose logs server`. It says `desk login refused` or `desk login failed at the
  provider`.
- **Another account here has this GitHub login**: ask an admin.
- No admin can sign in: set `DESK_BOOTSTRAP_ADMIN_LOGIN` to a GitHub login and start the server again.

## The desk does not answer

The page says so and tries again by itself. Look at `docker compose ps` and `docker compose logs server`. With your own
proxy, check that it sends `/api`, `/mcp`, `/health`, `/oauth`, `/otlp` and `/.well-known` to the server
([install](install.md#your-own-proxy)). After an update, an open window can say **This page stopped working**: choose
**Load it again**.

## GitHub shows nothing

The **Repositories** page of the project says what the desk cannot do
([repository states](github.md#what-the-desk-says-about-a-repository)).

- **This desk reads nothing from GitHub**: `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are not both set. Sign-in alone
  does not need them.
- **Not seen by the GitHub App**: install the app on the owner, or add the repository to the installation.
- **Not found on GitHub**: check the owner and the name, and which repositories the installation includes.
- **Not read yet**: the desk reads every `DESK_ISSUE_SYNC_INTERVAL` (5 minutes unless you set it). Wait one round.
- GitHub can answer `503` for a while. The page keeps its last state, and the time behind **Read** stays old. The log
  warns once, and says an error if the next read is refused too
  ([what the desk says](github.md#what-the-desk-says-about-a-repository)).

A ticket can also say **GitHub links are hidden from you**: your account does not see them. An admin chooses
**Show GitHub links** in the ⋯ menu of your person under **Settings**, **People**.

## The AI agent does not run

The ticket says why the last run did not happen, and the AI agent pages say why none can start. Common reasons:

- `ANTHROPIC_API_KEY` is not set, or the server was not started again after you set it.
- The agent is off for the project.
- The daily limit is too low for one analysis, or it is used up (**The AI agent skipped it**). With Opus one run needs
  about 0.71 USD free.
- The ticket was filed by hand or comes from a GitHub issue. The agent writes only on error tickets.

A skipped run does not start again by itself. Start it on the ticket with **Ask the AI agent** in the ⋯ menu (**again**
when there is an analysis). The desk says why when none can start. An AI client can do the same (`retriage`, in the
[tool set](mcp.md#tool-sets-and-read-only) `triage`). See [the AI agent](agent.md).

## A fix does not move the ticket

Check in this order:

1. The pull request names the key in a way that counts: `Fixes SHOP-1`, or the key in the title or branch name
   ([table](adopt.md#4-repository)).
2. The ticket has the pull request under its links. If not, see [GitHub shows nothing](#github-shows-nothing).
3. Stuck in **Fix merged**: the **Environments** page. The environment is not paused, names the repository of the pull
   request, and shows a version. A paused environment keeps tickets waiting; they go on once it is on again. A version
   that cannot be read says why. After you change the version address or field, it shows no version until the desk has
   read the new one, which is within a minute, or at once with **Read now** on its page. A project with no environment
   closes a ticket when its fix is merged.
4. The version the program reports has a release tag `v<version>` that holds the fix.
5. The desk follows the ticket's release: the rules under **Release tracking** can say that it does not. When the desk closes such a
   ticket, its comment says why.
6. The desk asks every few minutes. Wait one round.

## Known limits

### Data and privacy

- A bare name passes every privacy profile. "Miller could not save" is stored as written.
- A secret is recognised by its shape or by the word before it. One with neither passes.
- A comment that was typed and not sent stays in that browser until it is sent or the person signs out.
- Attachments are never looked into.
- All members see all projects.
- Two sources of different projects that read the same log store with the same environment and services show the same
  lines.

### Errors and counting

- At 60 new tickets an hour for one source, an OpenTelemetry SDK gives up, and those new kinds of error are lost.
- A count can be off by a few when people regroup tickets while many errors arrive.
- Above 500 reports of one trace, counts can be too high. A very large failing trace is slow to take in.
- There are no source maps: a minified web trace shows minified names.
- Stack frames are read for JavaScript, Python, Java, Kotlin, Go and .NET.

### What is not there

- GitHub only, no GitLab. No Sentry protocol. No OTLP over gRPC.
- One workflow for all projects.
- Closed tickets do not move to **Archived** by themselves. They stay in the **Closed** column until somebody moves
  them: the **Archive** page lists them, each with **Archive**, and **Archive all** takes up to 200 at once. **Bring
  back** takes one back to **Closed**.
- Grouping does not add counts together: each ticket keeps its own.
- What waits for the AI agent is kept in memory: a restart of the desk drops it, and a run that was cut off can show as
  running for about an hour.
- A skipped AI analysis does not start again by itself.
- Backups are not rotated.

### Never tried

Every push installs a desk on Linux, backs it up and restores it, with stand-ins for everything outside. Never tried
were the real GitHub (sign-in and the GitHub App on github.com), the real Claude service (the Anthropic API) and a public
address with its certificate. A real VictoriaLogs or VictoriaTraces and Claude Desktop were not tried either. The sign-in
of Claude Code and Codex was tried against a local desk only ([MCP](mcp.md#sign-in-from-your-client)).
