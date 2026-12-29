# Error sources

An error source is one place where errors come from. Often it is one program, or the logs of one environment of a
product. It belongs to one project. Its errors become tickets of that project.

To add one, open **Settings**, your project, **Error sources** and choose **Add error source**. The page asks
**What do you have?** You can also put a source in a [project file](project-file.md).

## Which kind fits

| You have | Kind | In the list you choose | Guide |
| --- | --- | --- | --- |
| A program or script that can send an HTTP request | `http` | My program can send an HTTP request | [HTTP push](http-push.md) |
| A program with OpenTelemetry, or an OpenTelemetry Collector | `otlp` | My program uses OpenTelemetry | [OpenTelemetry](otlp.md) |
| VictoriaLogs or VictoriaTraces that the desk can reach | `victoria` | I have VictoriaLogs or VictoriaTraces | [below](#victorialogs-and-victoriatraces) |
| VictoriaLogs or VictoriaTraces that the desk cannot reach | `collector` | A collector runs next to my logs | [below](#collector) |

If you have none of these, start with `http`. It needs no library.

## What every kind has

- A **key**. It is unique in the desk and is never free again, also after you delete the source.
- An **environment**, for example `production`. When a [release environment](adopt.md#5-environments-and-releases) of
  the project has the same key, the desk can follow fixes there.
- The [privacy profile](privacy.md) and the [ignore rules](adopt.md#7-ignore-rules) of its project.
- One ticket per failure in a project. The desk builds a fingerprint from service, error code or exception type,
  operation and message. The same failure in two environments is one ticket. The same failure in two projects is two
  tickets.
- At most 60 new tickets an hour. Above that, errors that match a ticket still count. New kinds of error are not
  stored.

## What each kind keeps and drops

| Kind | Keeps | Drops |
| --- | --- | --- |
| `http` | What you send with level `error` or `fatal` | Lower levels |
| `otlp` | Log records at ERROR or higher, spans with status ERROR, a short list of attributes | All other records, attributes and metrics |
| `victoria` | Log lines with level or severity `error` or `fatal`, spans with an error | All other lines and spans |
| `collector` | The same as `victoria`, cleaned before it leaves your network | The same, and message text when the payload is `structured` |

Ignore rules drop errors of every kind.

## Limits

| Kind | Limit |
| --- | --- |
| `http` | 1 MB and 100 errors in one request, 600 requests and 6,000 errors a minute |
| `otlp` | 4 MB in one request (20 MB unpacked), 600 requests and 6,000 errors a minute |
| `victoria`, `collector` | One read takes at most 5,000 log lines; the rest comes with later reads |
| `victoria`, `collector` | A source that was not read for a long time catches up 7 days, not more |
| `http`, `otlp` | An error older than 7 days, or more than 5 minutes in the future, is refused |

## Health words

**Error sources** shows 1 sentence for each source. The panel says the worst of them.

![The error sources of a project: one has no error yet, one had its last error an hour ago](images/sources.png)

| It says | Meaning | What to do |
| --- | --- | --- |
| **Nothing can send to it** | No token of an `http`, `otlp` or `collector` source works: none, all revoked, all ended, or its collector is locked out. | **Make token**, or let the collector in under **People**. |
| **No error yet** | No program has sent to this source. | Check the address and the token. See [troubleshooting](troubleshooting.md#no-ticket-comes). |
| **Not read yet** | The desk has not read the store yet. | Wait one scan interval, or **Read now**. |
| **The collector has not reported yet** | No collector has reported. | Start the collector and read its log. |
| **Last error** 2 min ago | Reports arrive or the store is read. The sentence tells when the last error was stored. It does not say that every report was stored. | Nothing. |
| **A rule** dropped 12 reports, or reports that **had a level below error** | The newest report was dropped on purpose: an ignore rule, or a level below `error`. The number counts every report the source dropped. | See [no ticket comes](troubleshooting.md#no-ticket-comes). |
| **Not read for** 2 h, **Never read** or **Silent for** 2 h | A read failed, or the collector is silent. | The rest of the sentence says why. |
| **60 new tickets in 1 hour** | The limit of new tickets is reached. | Find the noise; add an ignore rule. |
| Its setting **does not fit** | The stored settings do not fit. The desk takes nothing from the source. | **Correct it**. |
| **Nobody can tell** | The desk does not read stores, for example because scanning is off. | Check `DESK_SCAN_ENABLED`. |
| **Switched off** | The source takes no errors. | **Switch on**. |

A row also says when a token ends within 14 days. When no release environment of the project has the name of the
source's environment, it says that **Fixes are not followed there**. An `http` or `otlp` source never fails because no
error arrived. No error is good news.

## The page of a source

A click on a source opens its page. It holds the settings, the tokens with their last use and end, and at the end
**Switch off or delete**. A store has **Read now**, which says for each store what it read, or why it failed. **Make
token** makes a token for 30 days, 90 days, 1 year, or until you revoke it. A new token is shown once, inside the lines
to copy, until you choose **I have stored it**. **How to send errors** shows the lines again, without the token.

## VictoriaLogs and VictoriaTraces

The desk reads the two stores itself, every `DESK_SCAN_INTERVAL` (60 seconds in an installation). The first read of a
new source looks back `DESK_SCAN_BACKFILL` (24 hours).

| Field in the desk | In a project file | What to enter |
| --- | --- | --- |
| **VictoriaLogs address** | `logsUrl` | For example `http://victoria-logs:9428`, as the desk reaches it |
| **VictoriaTraces address** | `tracesUrl` | For example `http://victoria-traces:10428` |
| **Environment tag** | `environmentTag` | The value of `deployment.environment` to read |
| **Services** | `services` | The `service.name` values to read. Empty: all of the environment |

At least one of the two addresses is needed. An address holds no user name, password or token. So put the stores on a
network that only the desk can reach, or use a [collector](#collector).

**Read now** reads once and says what it found. The other fields add links to your trace viewer and to Grafana;
[project files](project-file.md#source-settings) lists them.

Two sources of different projects that read the same store with the same environment tag and services see the same
lines. Give each source its own `services`.

With `DESK_FEATURE_TELEMETRY_TOOLS=true`, AI clients can read the logs and traces around an error
([MCP](mcp.md#logs-and-traces)) when their address asks for the [tool set](mcp.md#tool-sets-and-read-only)
`telemetry`. Only `victoria` sources offer this.

## Collector

A collector is a small program next to your stores. It reads them and sends events to the desk. The stores stay closed
to the outside; the collector needs to reach the desk, not the other way round.

1. In the desk, add an error source and choose **A collector runs next to my logs**. Under **What it sends** choose
   **Messages** (`redacted`: cleaned messages) or **No messages** (`structured`: no message text at all). Then
   **Add error source**.
2. The desk shows the token of the new source once, already inside the settings file, with the command that starts
   the collector. To make another one later, choose **Make token** on the page of the source, or run this on the machine
   of the desk, in `deploy/`:

   <!-- example: collector-token -->
   ```sh
   docker compose exec server bun token.js --collector <source-key>
   ```

3. On the machine next to the stores, take a checkout of the desk. Copy `deploy/collector.env.example` to
   `deploy/collector.env`, fill it in, and start it:

   <!-- example: collector-start -->
   ```sh
   cd deploy
   cp collector.env.example collector.env
   chmod 600 collector.env
   docker compose -f compose.collector.yml up -d
   ```

4. Check it:

   <!-- example: collector-logs -->
   ```sh
   docker compose -f compose.collector.yml logs collector
   ```

You see that it works when the source says **Last error** with a time, or **No error yet**. A store in another
Compose project is reached over its network; add that network in a file of your own. In a container, `localhost` is the
container itself, so a collector started like this cannot reach a trial desk on `http://localhost:…`. Use a desk with an
`https` address.

The settings of `collector.env`:

| Key | Value |
| --- | --- |
| `DESK_CENTRAL_URL` | The address of the desk: `https`, or `http` only for `localhost` |
| `DESK_COLLECTOR_TOKEN` | The token from step 2 |
| `DESK_ERROR_SOURCE` | The key of the source |
| `DESK_COLLECTOR_ENVIRONMENT_TAG` | The `deployment.environment` value to read |
| `DESK_COLLECTOR_PAYLOAD` | `redacted` or `structured`, the same as the source |
| `DESK_COLLECTOR_LOGS_URL`, `DESK_COLLECTOR_TRACES_URL` | The stores; at least one |
| `DESK_SCAN_INTERVAL`, `DESK_SCAN_BACKFILL` | How often it reads, and how far back the first read goes |
| `DESK_COLLECTOR_SERVICES` | Optional: services to read, with commas between |
| `DESK_DEPLOYMENT` | Optional: a name for the log lines of the collector |

The collector asks the desk for the privacy profile of the project and reads nothing before it has the answer.

A collector token ends after a year at most. Two tokens of a source can work at once, so a collector changes over
without a gap: make the new one, give it to the collector, revoke the old one. The page and the API make no third one;
the command of step 2 only warns. Admins see each token of the source by its first characters, with its last use and
its end. **Make token** replaces one that no program used yet. Deleting the source, or changing its kind, ends its
tokens.
