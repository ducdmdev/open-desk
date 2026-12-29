![open-desk. Errors become tickets. Tickets follow the fix until it is live. The chart shows the errors per day on an example ticket: they go on after the fix is merged and stop when it is live.](docs/images/cover.png)

# open-desk

Your fix is merged. Is it live? open-desk is a self-hosted ticket desk for the errors of your programs. One failure
is one ticket, and the ticket stays open until production really runs the fix. If the error comes back, so does the
ticket.

Claude Code, Codex and other AI clients do most of the work in it, over MCP. You look, answer and decide in the browser.

[![Checks on main](https://img.shields.io/github/actions/workflow/status/ducdmdev/open-desk/release.yml?branch=main&label=checks)](https://github.com/ducdmdev/open-desk/actions/workflows/release.yml)
[![MIT licence](https://img.shields.io/badge/licence-MIT-0b7285)](LICENSE)

[Try it](#try-it-in-one-minute) · [Install](docs/install.md) · [Add your program](docs/adopt.md) ·
[Connect your AI client](docs/mcp.md) · [Documents](#documents)

| You want to | Run | You need | Your data |
| --- | --- | --- | --- |
| look around, or send it errors of your own program | [the demo](#try-it-in-one-minute) | Docker | is gone when you stop it |
| use it alone on your computer | [an installation](docs/install.md) on `http://localhost:8080` | Docker, a GitHub app for the sign-in | stays |
| use it with your team | [an installation](docs/install.md) on your server | the same, a host name, ports 80 and 443 | stays, with backup and restore |
| change the code | [`task dev`](CONTRIBUTING.md) | Bun, Task, Node 22, Docker | is gone, unless you keep it |

## Try it in one minute

You need Docker, nothing else:

<!-- example: readme-try -->
```sh
docker run --rm -p 127.0.0.1:5185:5185 ghcr.io/ducdmdev/open-desk-demo
```

With Node, `npx open-desk` does the same. Open <http://localhost:5185>, sign in and pick `alice`. You are in an invented
shop whose fix is merged and runs in staging. Now ship it to production and watch its ticket close:

<!-- example: readme-release -->
```sh
curl -X POST http://localhost:5185/demo/release
```

![The ticket SHOP-5 waits for production, the fix is shipped with one command, and the ticket is closed: Fix live for 1 min](docs/images/release.gif)

Then try it with your own program. The demo prints a `curl` line with an address and a token: run it, and the error is a
ticket. Your program sends errors the same way, without an SDK of ours: one HTTP request
([shell, Node, Python, browser](docs/http-push.md#examples)), or [OpenTelemetry](docs/otlp.md) if you have it.

Let your AI client look around, too:

<!-- example: readme-client -->
```sh
claude mcp add --transport http desk http://localhost:5185/mcp
```

Nothing leaves your computer. Ctrl+C stops the demo and removes everything.

## What it does

| open-desk | How |
| --- | --- |
| [takes errors from any program](docs/sources.md) | One HTTP request is enough. OpenTelemetry works too, and the desk can read VictoriaLogs and VictoriaTraces. |
| [keeps one ticket per failure](docs/sources.md#what-every-kind-has) | The ticket counts how often the failure happens, by day and by version. |
| [follows the fix](docs/adopt.md#5-environments-and-releases) | A pull request that names the ticket key moves the ticket. The desk then asks staging and production which version they run. |
| [works for your AI client](docs/mcp.md) | The client reads errors and changes tickets over MCP, under your name. When it cannot decide, it asks a person, and Today shows the question. |
| [hides personal data](docs/privacy.md) | Each project has a privacy profile. What it recognises, such as e-mail addresses, card numbers and secrets, is hidden before an error is stored. |
| [describes new errors](docs/agent.md) | An optional AI agent writes the likely cause and the severity, within a daily limit in US dollars. |
| [only reads GitHub](docs/github.md) | Issues come in as tickets and pull requests move them. Nothing is written back. |

## From the first error to the live fix

![The ticket SHOP-5: its first error with the code, the errors per day, the cause an AI client found, the merged fix, and the versions that staging and production run](docs/images/ticket.png)

A merged fix changes nothing yet for the people who use your program. So this ticket is still open: staging runs the
fix, production does not. It closes when production runs the fix, and opens again when the error comes back.

| Today says what needs a person | The board says where every ticket stands |
| --- | --- |
| ![Today: the error that failed most, a question of an AI client, and what happened since yesterday](docs/images/today.png) | ![The board: tickets in 4 groups, Waiting, In work, On the way and Done](docs/images/board.png) |

## How it works

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#003e4a", "primaryTextColor": "#ffffff", "primaryBorderColor": "#003e4a", "lineColor": "#2e889b"}}}%%
flowchart LR
  programs("Your programs<br>HTTP or OpenTelemetry")
  logs("VictoriaLogs, VictoriaTraces<br>read directly or collected")
  places("Staging, production<br>the version that runs")
  github("GitHub<br>issues and pull requests")
  desk(["open-desk"])
  people("People<br>in the browser")
  clients("AI clients<br>over MCP")
  programs --> desk
  logs --> desk
  places --> desk
  github --> desk
  desk <--> people
  desk <--> clients
  style desk fill:#0b7285,stroke:#0b7285
```

The server, the web UI, a Postgres database and a file store run on your own machine. People sign in with GitHub.
Repositories, environments and the AI agent are optional: without them, errors still become tickets.

## Connect your AI client

On the desk, open your account menu and choose **Connect an AI client**. Choose your client there, copy its lines and
run them. Your browser then asks you to allow it, and the page says when the client is connected. [MCP](docs/mcp.md) has
the other ways to sign in, the tools and their rules.

## Install it for your team

You need a machine with Docker, `git` and `openssl`, and an app on GitHub for the sign-in. One script asks for your
address and that app, and makes every other secret. One Compose file then runs the desk. Update, backup and restore are
a few commands each. [Install](docs/install.md) has every step.

On a new installation, Today leads the first admin in 4 steps: name a project, connect a program, see its first error,
and connect an AI client.

> [!NOTE]
> This is a first version. Every push installs, backs up and restores a desk on Linux, but with stand-ins: the real
> GitHub, the real Anthropic API and a public address were never tried by us.
> [Known limits](docs/troubleshooting.md#known-limits) has the whole list. Did it work for you?
> [Tell us](https://github.com/ducdmdev/open-desk/discussions).

## When something else fits better

- Your programs already use a Sentry SDK: take [Sentry](https://github.com/getsentry/sentry),
  [GlitchTip](https://glitchtip.com) or [Bugsink](https://www.bugsink.com). open-desk does not speak its protocol yet.
- You need session replay or performance data: Sentry has them, open-desk will not.
- Your code is not on GitHub: tickets work, but nothing follows the fix.
- Members must not see every project: today everybody does.

## Documents

| You want to | Read |
| --- | --- |
| install, update, back up or restore a desk | [Install](docs/install.md) |
| turn the errors of a program into tickets, step by step | [Add your program](docs/adopt.md) |
| choose how errors arrive | [Error sources](docs/sources.md), [HTTP push](docs/http-push.md), [OpenTelemetry](docs/otlp.md) |
| connect an AI client and know its tools | [MCP](docs/mcp.md) |
| let issues and pull requests in | [GitHub](docs/github.md) |
| know what is hidden and what a model receives | [Privacy](docs/privacy.md), [The AI agent](docs/agent.md) |
| keep a project as one YAML file | [Project files](docs/project-file.md) |
| fix something that does not work | [Troubleshooting](docs/troubleshooting.md) |
| know what it cannot do | [Known limits](docs/troubleshooting.md#known-limits) |
| know what may come | [Roadmap](docs/roadmap.md) |
| change the code | [Contributing](CONTRIBUTING.md), [Design](docs/design.md), [Code of conduct](CODE_OF_CONDUCT.md) |
| report a hole in the security | [Security](SECURITY.md) |

## Change the code

open-desk is written in TypeScript and runs on Bun, with Hono, Drizzle and Postgres on the server and React 19 and
Tailwind 4 in the browser. [Contributing](CONTRIBUTING.md) is the short way in. [`CLAUDE.md`](CLAUDE.md) is the full
rule book, for people and for coding agents. Bun, Task, Node 22 and Docker are enough: `cp .env.example .env` and
`task dev` start the desk with stand-ins for GitHub and the log store.

The pictures show an invented shop. `task docs:images` makes them again, `task docs:cover` makes the cover.

## Licence

[MIT](LICENSE). The images also hold the licences of the libraries they use, in `/app/THIRD-PARTY-LICENSES.txt`. An
installation fetches MinIO, its file store, from the project's own registry; MinIO is under the AGPL.
