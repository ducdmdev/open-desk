# A project as a file

One YAML file can describe a project: what the desk calls it, where it runs, where its errors come from and which of
them are dropped. The desk says what applying the file would change, applies it, and applying it again changes
nothing. The file says what Settings shows, and `export` writes it back.

Files to start from are in `examples/`: [`minimal.yaml`](../examples/minimal.yaml) (one source that programs send
to), [`full.yaml`](../examples/full.yaml) (a web shop with everything) and [`dev.yaml`](../examples/dev.yaml) (what
`task dev` applies). For [two products in one repository](github.md#several-projects-in-one-repository) there is a pair,
[`monorepo-shop.yaml`](../examples/monorepo-shop.yaml) and [`monorepo-kiosk.yaml`](../examples/monorepo-kiosk.yaml):
one project per file. Each takes its own issues and follows its own releases.

<!-- example: file-yaml -->
```yaml
# yaml-language-server: $schema=./project-file.schema.json
version: 1

project:
  key: SHOP
  name: Online shop

environments:
  - key: production
    name: Production

sources:
  - key: shop-web
    name: Shop web
    kind: http
    environment: production

ignore:
  - message: "*ResizeObserver loop*"
    reason: Browser noise
```

The first line lets an editor with a YAML language server complete and check the file against
[`project-file.schema.json`](project-file.schema.json). Point it at wherever you keep that file.

## Commands

<!-- example: file-task -->
```sh
task project:apply -- project.yaml --dry-run     # what would change; writes nothing
task project:apply -- project.yaml
task project:export -- SHOP > project.yaml
```

In a Docker installation, run this in `deploy/`. The file is given over standard input (`-`):

<!-- example: file-docker -->
```sh
docker compose exec -T server bun project.js apply - --dry-run < project.yaml
docker compose exec -T server bun project.js apply - < project.yaml
docker compose exec -T server bun project.js export SHOP > project.yaml
```

The task commands need `DESK_DATABASE_URL` (`.env`). Like the server they migrate the database and set up an empty one
first; the desk may be running or not, and picks a change up by itself.

| Option | Meaning |
|---|---|
| `--dry-run` | Does everything and undoes it at the end, so it says exactly what the real run would do. |
| `--prune` | Also removes what a list in the file does not name (see below). |
| `--weaken-privacy` | Allows a privacy profile that hides less than the one the project has. |
| `--as <login>` | The admin the changes are recorded under, as in Settings. Default: the first admin of the desk. |
| `--json` | The result for a program: `status`, `project`, `changes`, `kept`, `warnings`, `problems`, `dryRun`, `actor`. |

| Exit code | Meaning |
|---|---|
| 0 | Done, or nothing to do. |
| 1 | Refused. Nothing was written. |
| 2 | A dry run found changes (useful in CI). |

A dry run that finds changes ends with 2 also through `docker compose exec`: a script with `set -e` stops there unless
it expects that code, for example with `|| [ $? -eq 2 ]` after the command. `task` shows 201 for every code that is not
0, with the line `task: Failed to run task`. To get the codes above, run `task -x project:apply -- …`. After a dry run
that found changes, that line is not an error.

One line per change: `+` added, `~` changed (old → new), `-` removed. A new line shows in brackets what matters most of
the entry: of an environment its status, `closing` and version address; of a source its kind, environment, services and
`off`; of an ignore rule its reason. **Settings** shows the rest. After the changes: what stays although the file does
not name it, and notes. A note says for example which source has no token yet and where to make one, or how many
tickets that wait for a release the new environments close, with the first ten keys (in a dry run too; applying the file
closes them without a further question). Two notes are about issues: a repository taken as `labelled` by a project with
no issue label brings in no issue, and tickets of other projects that match the project now are counted. A file moves no
ticket: [move them on the Repositories page](github.md#split-a-repository-that-one-project-has). The log line of the run
goes to standard error, so with `--json` standard output holds the JSON only.

A file is applied as a whole or not at all: one mistake in the last source changes nothing. All mistakes are named at
once, each with its place (`sources[1].settings.logsUrl, line 23`).

## What a file means

- One file is one project. `project.key` says which. The key is permanent: a file with another key makes a new
  project. The key of a removed project is never free again.
- A line without a value (`name:`) is the same as leaving it out, except for the fields whose type below says
  "or null" and for `settings`: there it clears the field. A list never stands without a value: an empty one is `[]`.
- A part or field that is not in the file is left alone. On something new, an absent field has the default of
  Settings (the "Default" column below); on something that exists, it stays as it is. The one exception is named there:
  marking an environment as closing takes the mark off the others.
- A list in the file is the whole list: `repositories`, `areaLabels`, `environments`, `sources` and `ignore`: what
  the desk has in addition is reported and stays, and goes only with `--prune`. `[]` with `--prune` empties a list.
- `services` of a source and `origins` of its settings are values of one field: the file's value replaces the desk's.
- The `settings` of a source are merged field by field on an existing source: a field left out stays, `null` clears it.
  With another `kind`, the settings in the file replace the old ones.
- An ignore rule is known by its field and pattern. Another pattern is another rule. A pattern that starts with `*`
  needs quotes (`"*timeout*"`): without them YAML reads it as a reference.
- No secret belongs into the file. Text that looks like one is refused, as in Settings. Tokens of sources are never
  in a file and are never shown: they are made on the **Error sources** page, and for a collector
  with `task token:mint -- --collector <source key>`.

### What `--prune` does

It removes as Settings does:

| Removed | What happens |
|---|---|
| Environment | Refused when tickets have recorded fixes there, as in Settings. |
| Error source | Its tickets stay, its tokens stop working, and its key is never free again. The plan says how many tickets. |
| Repository | Refused while an environment deploys from it. |
| Area label | Tickets that have it keep it. |
| Ignore rule | Errors it dropped make tickets again. |

A source never moves to another project: its key stays taken. To move where errors go, remove the source from one
project and add one with a new key to the other; the new one needs a new token.

### Privacy

A profile that hides less than the project's current one (`healthcare-de` → `standard` → `off`) is refused without
`--weaken-privacy`. It applies to new data only; [`privacy.md`](privacy.md) says what each profile hides.

### Changes made at the same time

The whole file is applied in one transaction. A person who saves the same project in Settings meanwhile is either
first, and the output shows their value as the old one, or second, and is told that the project changed. Two applies run
one after the other.

## Fields

The tables are written from the code (`bun run ./scripts/project-schema.ts`, checked by a test), and so is
[`project-file.schema.json`](project-file.schema.json).

<!-- fields:start -->

### The file

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `version` | The format of the file. | number | none, always needed | 1 | `1` |
| `project` | The project. One file is one project. | block | none, always needed | the fields below | `{"key":"SHOP","name":"Online shop"}` |
| `environments` | Where the project runs, in order, first to closing. | list of blocks | left alone | 20 environments | `[{"key":"production","name":"Production","closing":true}]` |
| `sources` | Where errors come from. | list of blocks | left alone | no limit of its own | `[{"key":"shop-web","name":"Shop web","kind":"http","environment":"production"}]` |
| `ignore` | Errors that are dropped before they make a ticket. | list of blocks | left alone | 100 rules | `[{"message":"*ResizeObserver loop*","reason":"Browser noise"}]` |

### `project`

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `project.key` | Names the project and starts its ticket keys (SHOP-1). Permanent: a file with another key makes a new project. | string | none, always needed | 2 to 10 capital letters and digits, starting with a letter | `"SHOP"` |
| `project.name` | What people see. Unique in the desk, ignoring case. | string | needed for a new one | 1 to 64 characters on one line | `"Online shop"` |
| `project.description` | What this product is, for people and for the AI agent. null or empty clears it. | string or null | null | 1000 characters | `"The web shop: catalogue, cart and checkout."` |
| `project.default` | true: this project takes the tickets nothing else claims. Exactly one project is the default, so it is moved by naming another one, never switched off. | boolean | false | true or false | `false` |
| `project.privacy` | How personal data in new error text is handled (docs/privacy.md). A weaker profile than the project has needs --weaken-privacy. | string | standard | off, standard, healthcare-de | `"standard"` |
| `project.repositories` | GitHub repositories: owner/name, or { name: owner/name, issues: all, labelled or off }. The name alone is issues: all. all: every issue, unless a label sends it to another project; only one project per repository takes all. labelled: only issues with one of issueLabels. off: no issue, only pull requests, checks, fixes and environments. | list of string or blocks | [] | 100 repositories | `["acme/shop",{"name":"acme/tools","issues":"labelled"}]` |
| `project.issueLabels` | GitHub labels, compared in lower case, that bring an issue of a listed repository to this project. A label belongs to one project of the desk. These are not the area labels. | list of strings | [] | 30 labels without a comma | `["shop"]` |
| `project.areaLabels` | Labels the AI agent may pick from. Empty: it sets none. | list of strings | [] | 30 labels in lower case | `["cart","checkout"]` |
| `project.workRules` | How work is done in this project, read by agents. null or empty: the general rules. | string or null | null | 4000 characters | `"Write a test first. Name the ticket key in the pull request title."` |
| `project.agent` | The AI agent of this project. | block | enabled, no limit of its own | the fields below | `{"enabled":true,"dailyLimitUsd":2}` |
| `project.agent.enabled` | false: the AI agent analyses no error of this project. | boolean | true | true or false | `true` |
| `project.agent.dailyLimitUsd` | The most the AI agent may spend a day (UTC) on this project, in USD. null: only the limit of the desk. | number or null | null | 0 to 100000 | `2.5` |

### `environments`

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `environments[].key` | Names the environment inside the project. Sources point to it with their environment. | string | none, always needed | lower case letters, digits and single dashes, 64 characters | `"production"` |
| `environments[].name` | What people see. | string | needed for a new one | 1 to 64 characters | `"Production"` |
| `environments[].status` | The workflow status (key or name) a ticket gets when its fix is live here. It must mean Deployed; of the statuses a new desk has, those are Ready on dev and Ready on staging. null: tickets do not move. The closing environment has none. | string or null | null | a status of this desk | `"Ready on staging"` |
| `environments[].version` | Where the running version is read. | block | no address | the fields below | `{"url":"https://shop.example.com/version","field":"version"}` |
| `environments[].version.url` | The address that says which version runs, as JSON. null: none. | string or null | null | http or https, no user name or password, 2048 characters | `"https://shop.example.com/version"` |
| `environments[].version.field` | The field of that JSON that holds the version. | string | appVersion | 1 to 64 characters | `"version"` |
| `environments[].version.everyMinutes` | How often the address is asked. | number | 5 | 1 to 1440 minutes | `5` |
| `environments[].version.graceMinutes` | How long after a new version an error still counts as the old one. | number | 10 | 0 to 1440 minutes | `10` |
| `environments[].repository` | The repository that is deployed here; one of the repositories of the project. Empty: none. | string | the one of the environment listed before it, else empty | owner/name | `"acme/shop"` |
| `environments[].closing` | true: a fix that is live here closes the ticket. One environment at most; marking one takes the mark off the others. | boolean | false | true or false | `true` |
| `environments[].enabled` | true: the desk asks the version address and moves tickets. It needs an address, a repository and an enabled closing environment. | boolean | false | true or false | `true` |

### `sources`

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `sources[].key` | Names the error source in the whole desk. Never free again once used. | string | none, always needed | lower case letters, digits and dashes, 63 characters | `"shop-web"` |
| `sources[].name` | What people see. | string | needed for a new one | 1 to 120 characters | `"Shop web"` |
| `sources[].kind` | How errors arrive. A change of kind ends the tokens of the source. | string | needed for a new one | a kind of this desk (see "Source settings") | `"http"` |
| `sources[].environment` | The environment the errors come from. When it is the key of an environment of the project, releases are followed. | string | needed for a new one | letters, digits, dots, colons, dashes, underscores; 120 characters | `"production"` |
| `sources[].services` | The service names to read. Empty: every service. | list of strings | [] | 20 names | `["shop-backend"]` |
| `sources[].enabled` | false: the source is switched off. | boolean | true | true or false | `true` |
| `sources[].settings` | What only one kind needs. On an existing source a field that is left out stays, and null clears it. | block | {} | see "Source settings" | `{"origins":["https://shop.example.com"]}` |

### `ignore`

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `ignore[].service` | Errors of this service are dropped. | string | one of service, operation, message, environment is needed | 500 characters, the whole text, * stands for anything | `"healthcheck-*"` |
| `ignore[].operation` | Errors of this operation are dropped. | string | one of service, operation, message, environment is needed | 500 characters, the whole text, * stands for anything | `"GET /ping"` |
| `ignore[].message` | Errors with this message are dropped. | string | one of service, operation, message, environment is needed | 500 characters, the whole text, * stands for anything | `"*ResizeObserver loop*"` |
| `ignore[].environment` | Errors from this environment are dropped. | string | one of service, operation, message, environment is needed | 500 characters, the whole text, * stands for anything | `"load-test"` |
| `ignore[].reason` | Why these errors are not wanted. | string | needed for a new one | 500 characters | `"Browser noise, no effect for people"` |
| `ignore[].enabled` | false: the rule is kept and drops nothing. | boolean | true | true or false | `true` |

<!-- fields:end -->

## Source settings

`sources[].settings` depends on `sources[].kind`. An address holds no user name, password or token.

### `http`: a program sends each error with an HTTP request

See [`http-push.md`](http-push.md). Nothing is needed.

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `origins` | Web origins whose pages may send errors; the token is then public and can only report errors. | list of strings | none: browsers are refused | 20 origins without a path | `["https://shop.example.com"]` |

### `otlp`: a program or an OpenTelemetry Collector exports over OTLP

See [`otlp.md`](otlp.md). Nothing is needed.

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `origins` | Web origins whose pages may send errors. | list of strings | none: browsers are refused | 20 origins without a path | `["https://shop.example.com"]` |

### `collector`: a collector next to a remote store sends the events

`environmentTag` and `payload` are needed.

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `environmentTag` | The `deployment.environment` value the collector reads. | string | none, needed | letters, digits, `. : - _`; 120 characters | `production` |
| `payload` | What the collector sends: redacted events, or structured fields only. | string | none, needed | `redacted` or `structured` | `redacted` |
| `tracesUiUrl` | Address of a trace viewer; adds a link to a trace. | string or null | no link | http or https, 500 characters | `https://traces.example.com` |

### `victoria`: the desk reads VictoriaLogs and VictoriaTraces

`environmentTag` and at least one of `logsUrl` and `tracesUrl` are needed. The three `grafana` fields come together.

| Field | What it is | Type | Default | Limit | Example |
|---|---|---|---|---|---|
| `logsUrl` | VictoriaLogs address. | string or null | none | http or https, no query, 500 characters | `http://victoria-logs:9428` |
| `tracesUrl` | VictoriaTraces address. | string or null | none | http or https, no query, 500 characters | `http://victoria-traces:10428` |
| `environmentTag` | The `deployment.environment` value this source reads. | string | none, needed | letters, digits, `. : - _`; 120 characters | `production` |
| `tracesUiUrl` | Address of a trace viewer; adds a link to a trace. | string or null | no link | http or https, 500 characters | `https://traces.example.com` |
| `grafana.url` | Grafana address; adds Grafana links to what agents read. | string | no Grafana links | https, no query, 500 characters | `https://grafana.example.com` |
| `grafana.logsDatasourceUid` | Grafana UID of the logs. | string | no Grafana links | letters, digits, `. _ -`; 100 characters | `victoria-logs` |
| `grafana.tracesDatasourceUid` | Grafana UID of the traces. | string | no Grafana links | letters, digits, `. _ -`; 100 characters | `victoria-traces` |

## What is not in the file

Workflow, people, release tracking rules, the settings of the desk and of the AI agent's model, and the source tokens.
The file cannot be applied from the browser or from GitHub.
