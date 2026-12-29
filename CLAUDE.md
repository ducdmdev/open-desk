# open-desk

A ticket desk that finds errors in running systems, groups them into tickets by fingerprint, and follows each fix
until it is live. People work in the web UI, agents over MCP. GitHub is read, never written for tickets: issues are
mirrored in and pull requests that name a ticket key move it. An optional AI agent (Anthropic) describes new
errors. `AGENTS.md` points to this file.

What is decided, what is missing and what may come is in `docs/roadmap.md`. The MCP tools and their rules are in `docs/mcp.md`.
The privacy profiles are described in `docs/privacy.md`, the AI agent in `docs/agent.md`.
The look of the web UI (tokens, accent, theme, parts, do and don't) is in [`docs/design.md`](docs/design.md); every change in
`web/` follows it.

## Processes

| Entry point | What it is |
|---|---|
| `src/main.ts` | The desk: REST API, MCP and OTLP endpoints, scanning, GitHub watching, AI agent. Migrates and seeds on start. |
| `src/collector-main.ts` | A collector that runs next to a remote log store and sends structured events to a desk. |
| `src/web-main.ts` | A static server for the built web UI (`dist/web`). |

## Folder map

| Path | Content |
|---|---|
| `src/domain/` | Business rules and every transaction: tickets, workflow, releases, ingest, error sources, sign-in, attachments. |
| `src/http/` | Hono apps and routes (`routes/`), auth middleware, static files. |
| `src/mcp/` | MCP server and its tools. |
| `src/scan/` | Source adapters (`adapters/`, one folder per kind), scanner, collector loop, release watch, background sweeps. |
| `src/github/` | Issue mirror and sync, pull request links and evidence, lessons harvest, body search. |
| `src/agent/` | AI agent: prompt, tools, budget, runs. |
| `src/resources/` | The outside world as atoms: database client, HTTP transports, file stores, timers. |
| `src/database/` | Drizzle schemas (`schemas/`), migrations, seed. |
| `src/utilities/` | Small helpers without project knowledge of the layers above: date, id, log, redaction, gates. |
| `src/*config.ts` | Environment parsing with Zod, one file per process. |
| `web/src/` | React 19 and Tailwind 4: `routes/`, `components/`, own UI parts in `ui/`, tokens and theme in `theme/`, logic in `*-model.ts`. |
| `scripts/` | Migration, demo data, tokens, attachment upkeep, settings checks, project files, local fakes; `lint/` holds the project checks. |
| `examples/` | Project files (`docs/project-file.md`): `minimal.yaml`, `full.yaml`, and `dev.yaml`, which `task dev` applies. |
| `deploy/` | What an installation runs: `Dockerfile`, `compose.yml` (own proxy and collector beside it), the entry's `Caddyfile`, `setup.sh`, `backup.sh`, `restore.sh`, example settings (`docs/install.md`). |
| `npm/` | The package `open-desk`: `npx open-desk` starts the demo image of the same version. |
| `__tests__/` | Vitest specs in folders named like `src/`; `foundation.ts` (test databases), `fixtures/`. |
| `web/__tests__/` | Browser specs (headless Chromium). |

## Layers

`scripts/lint/layers.ts` fails on a wrong import. Same layer is always allowed.

| From | May import |
|---|---|
| entry points (`main.ts`, `collector-main.ts`, `web-main.ts`, `collector-config.ts`, `web-config.ts`) | everything in `src/` |
| `http`, `mcp`, `scan`, `agent`, `github` | `domain`, `resources`, `utilities`, `database` |
| `domain` | `utilities`, `database` |
| `resources` | `utilities`, `config`, `database` |
| `database`, `utilities`, `config` | nothing of the others |
| `web/` | nothing from `src/` |

A new folder under `src/` needs a layer in that script.

## Conventions

- Bun, strict TypeScript, Hono, Drizzle on Postgres, React 19, Vitest. Wiring uses `@pumped-fn/lite` (atoms, tags,
  `createScope`); only entry points and scripts resolve a scope by hand.
- No code comments, no `any`, no `as` casts except `as const` and `satisfies never`, no `enum`, no barrel files,
  `type` instead of `interface`, no nested ternaries.
- Relative imports carry their extension and never start with `../`; use `@desk/`, `@web/`, `@tests/`, `@scripts/`.
- Time comes from `src/utilities/date.ts`, ids from `src/utilities/id.ts`.
- Zod: `.nonempty()` and `.nullish()`; no `.default()` for environment values.
- `process.env` is read by entry points, config files and scripts, never by utilities.
- A change to a schema needs a migration: `task db:generate NAME=<snake_case>`.
- Transactions that lock take, in this order: the workflow lock, the release tracking rules lock, the ticket row.
  Creating a ticket takes the projects lock (shared; project edits take it exclusively) and, as its last lock before
  the insert, the project row that holds the next ticket number.
- Ingest locks in this order and no other (`storeInTx` in `src/domain/ingest.ts`): the trace; the service in its project
  (`lockService`: shared while the trace has no other report of it, so the report writes only its own fingerprint and
  ticket; exclusive otherwise); only when exclusive, the workflow lock and then every ticket the report can reach, in id
  order (`lockTicketsInReach`); the failure of its hash; fingerprint, alias and ticket rows; the new-ticket limit of its
  source; the projects lock and the project row. A new write that can touch a second fingerprint or ticket belongs to the
  exclusive path, and its tickets to `lockTicketsInReach`. Ticket rows are locked `for no key update`, never
  `for update` (the foreign-key check of another row must not wait for them), and a writer that locks several takes them
  in id order, their canonical tickets with them (`lockWithCanonicals`). Ingest holds at most `INGEST_CONNECTIONS` (6)
  of a process's 10 database connections, so what waits for a lock never takes the whole pool. A transaction that Postgres aborts for a
  conflict runs again (`inRetriedTransaction`): whatever it gathers outside the database is made inside the callback.
- Product texts use the installation name setting, not a fixed product name.
- Every text of the web keeps the voice of `docs/design.md`. `__tests__/web/say.spec.ts` reads every string of `web/src`,
  and an exception there states its reason.

The mechanical rules live in `.ast-grep/rules/` and in `@pumped-fn/lite-lint` (run by `scripts/lint/pumped-lint.ts`
over `src/`, `__tests__/`, `web/__tests__/` and `package.json`). A new ast-grep rule needs a sample that fires it in
`__tests__/scripts/code-rules.spec.ts`. Sample data comes from the `acme` shop world.

## Commands

| Command | What it does |
|---|---|
| `task check` | Types (server and web), Biome, layers, code rules, colours. |
| `task test` | The test suite; needs Docker. `task test -- <file>` runs one spec. |
| `task test:browser` | Browser specs and the checks on the built UI (`__tests__/**/*.paint.ts`); once: `bun x playwright install chromium`. |
| `task test:all` | Both test commands. |
| `task lint:fix` | Lets Biome fix what it can. |
| `task demo`, `task test:demo` | The demo image; ship its fix and see its ticket close. |
| `task test:install` | Build the images, then install, back up, restore and restart a desk. |
| `task dev` | Postgres, file store, fake services, server and web UI with reload. Needs `.env`. |
| `task web:build`, `task web:bundle` | Production web UI and web server. |
| `task db:migrate`, `task seed:demo` | Migrate a database; add demo tickets to a local one. |
| `task project:apply -- <file>`, `task project:export -- <KEY>` | Apply a project file (`--dry-run`, `--prune`); write a project as one. |
| `task agent:preview -- <key>` | Print the request the AI agent would send for a ticket, without sending it. |
| `task token:mint -- --login <login>` | Personal token for the API and MCP. |

`task --list` shows the rest.

## How a change is tested

1. New behaviour gets a test that fails without it. Run that spec alone, then `task check` and `task test`; run
   `task test:browser` after a change in `web/`.
2. Database tests use a real Postgres in a container: `createTestDatabase('seeded')` from `__tests__/foundation.ts`
   clones a template. Always dispose the scope and the database in `finally`.
3. Outside boundaries are swapped with `preset(atom, fake)`. No `vi.mock`, no `vi.spyOn`.
4. Tests are mostly `test.concurrent`. There, take `expect` from the test context (`async ({ expect }) => …`) for
   `expect.poll`: the global one fails at random with "must be called inside a test".
5. A test that holds a lock open must release it before `finally`, or the dispose waits for ever and the run shows a
   timeout instead of the real error.
6. No test depends on how fast the machine is: use a fixed clock for time arithmetic (`movableClock` with a frozen
   start, or `mutableClock`), and wait for a state, not for a duration.
7. Never skip, weaken or delete a test to make a run pass.
8. A browser spec looks for a message of the bar with `barSays` (`web/__tests__/settings-desk-parts.ts`), never on the
   whole page: the panel may say the same words a moment later. After a change of address it waits for what it needs on
   the new page before it calls `.element()`, and before it lets a held answer through: the address changes before the
   page does. A spec that needs a finger instead of a mouse is a `*.touch.test.tsx`: it
   runs in a browser of its own, because Chromium on Linux does not get its mouse back.

## How to add a kind of source

A kind the desk reads is one folder under `src/scan/adapters/` and one entry in `src/scan/adapters/kinds.ts`; the core
does not change. `__tests__/fixtures/outbox-kind/adapter.ts` is a small complete one. What the core treats differently
per kind is a trait the adapter states, never a check of the kind's name: `heartbeat` (it reports that it is alive, can
fall silent, and signs in with a collector token of its source), `sourceTokens` (its sources issue tokens), `protocol`
(what such a token sends: `http` for `POST /api/ingest/errors`, `otlp` for `/otlp/v1/…`) and `environmentByEvent` (the
environment of each event counts for the lifecycle, not the one of the source). The web decides by these traits and the
field names what a source's page shows (lines for a new token, `Read now`, the collector file), never by the kind.

1. Write a strict Zod object for the `settings` only this kind needs (key, name, project, environment, services and
   enabled are columns). A refinement names its own code and field: `{ message: 'lower_case_code', path: [...] }`.
2. Call `pullAdapter` with `kind`, `label` (a short name: a row of the source list shows it; `labelOf` when the settings
   decide it), `offer` (the sentence the web lets a new admin choose by: what they have), `offerHint` (a short sentence
   below it: what they get), `fields` (the web form is built from them; a dotted name nests; `advanced: true` folds one
   away; each of `choices` has a `label` and a `hint` below it), `settings`, `summary` (what agents see: no address, no
   secret), `environmentTag`, `traceViewerUrl`, `streams` (short lower-case names) and `reader`; add `telemetry` only
   when the store can be asked on demand.
3. The reader is an async generator over one window (`replayFrom`, `from`, `to`). It reads with `deps.fetch` and
   `deps.clock`, maps to `ErrorEvent` (OpenTelemetry records through `src/domain/otel-events.ts`), gives every event a
   stable `naturalKey` and yields pages: `coveredUntil` is how far the cursor may move, and
   `{ status: 'error', error: '<code>' }` ends the read. Windows, cursors, duplicates, privacy, back-off, the time limit
   and health belong to the core; `deps.signal` aborts at the time limit.
4. Test settings that do not fit, a read that moves the cursor and a failing read, as in `__tests__/scan/added-kind.spec.ts`.

A kind that something else sends to the desk uses `senderAdapter`, like `collector` (heartbeat, collector tokens of its
source: the web and the API keep at most two working, `task token:mint` only warns), `http` (source tokens, allowed web
origins, no heartbeat; `docs/http-push.md`) and `otlp` (the same traits, protocol `otlp`; `docs/otlp.md`). The routes
of both protocols share one gate (`src/http/routes/sender.ts`): token, origin, minute budgets, switched-off and broken
sources.

A new field of `settings` also gets a row under its kind in `docs/project-file.md`, and the JSON schema is written
again (`bun run ./scripts/project-schema.ts`).

## A project as a file

- What Settings holds of a project is in the file (`src/domain/project-file-schema.ts`). A new setting of a project is a
  field there, in the plan (`project-file-*.ts`), in the export and in the property test
  (`__tests__/domain/project-file-export.spec.ts`), with `doc`, `fallback`, `limit` and `example`; then run
  `bun run ./scripts/project-schema.ts`, which writes the tables of `docs/project-file.md` and the JSON schema.
- A part or field the file leaves out is left alone on something that exists.
- Applying goes through the domain functions Settings uses, in one transaction: the workflow lock and the release
  tracking rules lock (only when the file has `environments`), then the projects lock, exclusive. A dry run is the same
  run, rolled back. There is no second set of rules: a limit or a check belongs into the domain function, and the file's
  words for it into `src/domain/project-file-messages.ts`.
- No secret goes into a file or out of it.

## The deployment

- An installation pulls the images of one release: `deploy/compose.yml` and `compose.collector.yml` name it, so `git pull`
  moves settings and images together. Releases are made by release-please (`release-please-config.json`) from
  Conventional Commits: a PR title is one (`.github/workflows/pr-title.yml`), as it becomes the squashed commit. The
  release PR raises the number in `package.json`, `npm/package.json` and every image line marked
  `x-release-please-version` (`__tests__/deploy/release.spec.ts`); merging it tags `v<number>`, and the same run of
  `.github/workflows/release.yml` builds the images and publishes npm. Never change the number by hand.
- `ci.yml` runs on pull requests only. A commit on `main` is checked once, by `release.yml`, which calls it.
- The file store is MinIO (AGPL): its image comes from its own registry and never goes into one of ours.
- The images hold bundles only: `deploy/Dockerfile` builds one file per entry point, and `.dockerignore` lets in only
  what a build needs. A new script an installation runs is added to both. Base images are pinned by version and digest.
  No file of the checkout is mounted into a service: a running container would not see an update of it.
- A path the server serves goes into `@server` of `deploy/Caddyfile` and into the nginx example of `docs/install.md`;
  `__tests__/deploy/entry-routes.spec.ts` fails otherwise.
- A setting an installation must give goes into `deploy/compose.yml`, `deploy/.env.example`, `deploy/setup.sh` and
  `scripts/check-deployment.ts`, which the start runs before anything else. A value in `<angle brackets>` is a
  placeholder and is refused.
- The server migrates the database itself, under an advisory lock, before it serves. A migration cannot be undone.

## Project access

One place says which projects a person sees: the `projectAccess` port of the app (`src/main.ts` passes `everyProject`).

- A domain function that reads or changes something of a project takes a `ProjectAccess` as a required argument, never
  optional and never with a default. Put the helper of `src/domain/project-access.ts` into the query's `where`
  (`visibleTickets`, `visibleProjects`, `visibleRecords`, `ofVisibleTicket`, `ofVisibleSource`) or ask `canSee`.
- A route gets it with `scoped(c, ports)`, an MCP tool from the `tickets` of its request, a background job passes
  `SYSTEM_ACCESS`. Wiring holds ports (`Omit<…, 'access'>`), so a forgotten access does not compile.
- What a person may not see answers like something unknown: no count, total, suggestion or error message names it.
- A new route or tool needs a step in `__tests__/http/project-access.spec.ts`, or that walk fails. The walk also runs
  over a connection limited to one project.
- `/mcp?project=KEY` limits an MCP connection (`src/mcp/connection.ts`). The limit is a narrower `ProjectAccess`, so a
  tool that takes its access from the request needs nothing more. A tool that lists or searches across projects also
  takes `project` (`projectField`, `chosenProject`) and names it in each row. A tool text shows the connection's example
  key, never a fixed one, and a description has at most 250 characters.
- Every MCP tool has one tool set in `TOOLSET_OF` (`src/mcp/toolsets.ts`) and is registered through the registrar there,
  never on the server itself: that is what keeps it out of a read-only connection (`?read_only=true`), so its
  `readOnlyHint` is true only when it changes nothing. The parameters of the MCP address are read in
  `src/domain/mcp-address.ts` and nowhere else. A new tool also gets a row in the table of sets in `docs/mcp.md`, and
  an instructions sentence names only tools that are listed.

## Things that are easy to get wrong

- Where a ticket stands and what comes next is said by `web/src/next-step-model.ts` only: the first rule of `RULES`
  that fits counts. Every list, card, panel and page takes it from there. A new case is a rule there, with a case in
  `__tests__/web/next-step-model.spec.ts`.
- What happened is `ticket_history`, which only grows; each change says who and how (`via`: `ui`, `mcp`, `api`, `job`,
  `github`). `web/src/change-model.ts` says it in the web ("Bob's AI" for `mcp`), `src/domain/activity-feed.ts` to AI
  clients. Words for a new field or value go there.
- An error ticket the desk titled is called by the first line of its message (`src/domain/ticket-headline.ts`): a
  `headline` in the web and, where it differs from `title`, in the MCP answers. It passes the privacy rules of the
  ticket's project. Show the headline, else the title.
- A move that was taken back (`src/domain/take-back.ts`) restores what it had changed: closing time, time in the status,
  release tracking, dropped fixes, and what the release watch saw meanwhile. Whatever a move newly changes is restored
  there too. Whoever reads status changes to learn who closed a ticket or where it came from asks `stillCounts`.
- A question is a comment of the kind `question` (`src/domain/questions.ts`, the tool `ask_person`). It is open while no
  comment answers it and its ticket is not done, a ticket holds at most 5, and the first answer closes it.
- Who is told what is `src/domain/notifications.ts`; the web says it in `notifications-model.ts`. A page calls them
  notices.
- A page puts its words into the panel (`<Panel>`, `web/src/ui/voice.tsx`) and never draws the navigation. Whatever was
  done or failed is said in the one bar (`web/src/bar.ts`); no page has a second toast.
- Nothing closes tickets without a yes: release tracking rules, the workflow and environments save nothing and answer
  `closes_tickets` until `closeTickets` is true, and the web asks in the bar (`use-closing-question.ts`). A privacy
  profile that hides less needs `weakenPrivacy` the same way.
- A settings page is a route under `web/src/routes/settings/` inside `SettingsLayout`. It is a `SettingsPage`, loads its
  script on demand (`onDemand` in `routes.tsx`) and only what it needs, saves on its own with `useSettingsForm` or
  `changeAtOnce`, and holds leaving with `useUnsaved`; a router takes one blocker, so only `UnsavedGuard` uses it. In
  the settings it also holds a change of the query (`queryViews`: the source pages are `?source=` and `?add=`), and
  `useUnsaved(changed, question)` asks its own question.
  Old `/settings#…` links go through `legacySettingsPath` (`web/src/settings-pages-model.ts`). The first-run guide
  ticks its steps from `GET /api/setup`, never from a stored flag; only "close for good" is stored.
- A new page needs a case in `web/__tests__/every-page.browser.test.tsx` (axe and sideways scroll); its first test
  fails while a route of `web/src/app.tsx` is missing there.
- An ignore rule's pattern is plain text with `*`, never a regular expression: `src/utilities/glob.ts` matches it in
  linear time, and the preview turns the same pattern into `ILIKE`. Dropped errors are counted in memory
  (`src/domain/ignore-tally.ts`) and written in batches, never with a write per event.
- A ticket key is `<PROJECT KEY>-<number>`; `src/domain/ticket-key.ts` and `web/src/ticket-key.ts` know its form. Only
  `createTicket` writes `tickets.key` and `tickets.number`, from the project row. A ticket that moves keeps its key,
  so `number` says nothing about order or identity: page by `id`, sort by `createdAt`, and use `ticketKeyOrder` only
  where people look for a key.
- Sign-in, tickets and the workflow are always on; the desk refuses to start without the sign-in settings.
  `DESK_FEATURE_TELEMETRY_TOOLS` is the one switch: it decides whether agents may read logs and traces.
- Every ticket belongs to one project (`tickets.project_id` is not null). A project key is permanent and never free
  again; projects are written one at a time, with a revision, under the projects lock.
- Release environments belong to a project; the workflow is shared. An environment points to the status a ticket gets
  (`release_environments.status_id`, a status with the role `deployed`), not the other way round. Whatever asks for
  the environments of a ticket passes the ticket's project to `listReleaseEnvironments`; only what shows or polls every
  project's (the release watch, the settings overview, the Workflow page and `list_release_environments`) reads them
  all. Saving a project's environments takes the workflow lock, the rules lock, then the projects lock, and raises the
  project's revision.
- A ticket in Fix merged or a Deployed status stands where the environments of its project put it
  (`src/domain/release-follow.ts`). A new way to change a ticket's project calls `followProjectInTx`, with the workflow,
  rules and projects locks taken before the ticket rows; environments are changed through `replaceReleaseEnvironments`
  only. A switched-off environment only pauses a save: it closes waiting tickets when no environment, on or off, holds
  their repository, or the closing one already has the fix, and only with `closeTickets`. A move counts enabled ones.
- One error source opens at most 60 new tickets an hour (`src/domain/new-ticket-limit.ts`). `ingestEvents` answers
  such an event as `limited` and stores nothing of it, so whoever sends or reads must keep it: a reader does not move
  its cursor past it, a sender is told to send it again.
- A source token (`src/domain/source-tokens.ts`) reports errors into its own source and nothing else. `/api/ingest` and
  `/otlp` are mounted before the sign-in middleware for those routes; their answers never name anything of the desk.
- One failure reports several times over OTLP (a log, a span, its parents, often in separate requests). Spans of one
  request are collapsed by `src/domain/otel-events.ts`; across requests `src/domain/same-failure.ts` pairs the reports
  of one trace and service, under a lock per trace, and counts each kind of report on its own. A span joins a span only
  on one line of parents (`covered_span_ids`, `ancestor_span_ids`, which only OTLP fills).
- A hidden failure is worse than one ticket too many: a report that names its exception or code never lands in a ticket
  of another name, by any path (the name is `fingerprints.error_code` and `exception_type`, taken over the whole group).
  A report without a name never decides where a named one goes; it moves along (`error_events.counted` says whether its
  count moves too). `fingerprint_aliases` maps a hash, or the text of a nameless log, to a fingerprint; a null
  `fingerprint_id` means several failures use that text. Ask `homeOf` where a hash goes, never the hash alone.
  `__tests__/domain/same-failure-names.spec.ts` walks every order of arrival; a new path into a ticket needs a case.
- An OTLP request is read by `src/utilities/otlp.ts`, which takes only the attributes of `OTLP_KEYS`. Attributes may
  hold personal data, so a new one is added there on purpose. The decoder has limits on the work one body can cause;
  `src/utilities/gunzip.ts` stops while unpacking.
- Every error source belongs to one project (`error_sources.project_id` is not null), and its errors land there.
  Fingerprints are unique per project and hash, so look one up with the project, never by the hash alone, and keep
  whatever builds on fingerprints inside a project. A short `ed-` ref can name tickets of two projects: that is
  `ambiguous`, not a first match. The `environment` of a source takes part in the release lifecycle only for a ticket
  of the same project. Name it "error source"; the bare word "source" already means `tickets.source` and a stream of
  an error source (`error_events.source`, cursors, scan reports), a short name such as `logs` or `traces`.
- An error source has a revision. A change or a removal names the one it was made on, else `error_source_changed`; only
  what changes the source moves it on, never a token, a counter or a read. Collector tokens are `api_tokens` that name the
  source; the source's token routes manage them (`src/domain/collector-tokens.ts`).
- What a kind of error source is gets decided in its adapter only. The core asks the kind (`openSource`) and never
  reads a kind's `settings` itself; `domain`, `http` and `mcp` get the list of kinds passed in (`sourceKinds`),
  because they may not import `scan`. A row whose settings no longer fit is broken: show it, skip it, stop nothing.
- Logs, error events and typed text can carry personal data. Each project has a privacy profile (`projects.privacy`:
  `off`, `standard`, `healthcare-de`). Take the rules with `redact.forProfile(…)` (or `strictestOf`) and let the
  project decide through `src/domain/privacy.ts`; no caller checks a profile name. What is stored or sent to a model
  passes them first, and secrets are masked in everything a model gets. A missing profile means the strictest one.
- Fingerprints and their `key_parts` are always built from the event as the strictest rules leave it, twice applied
  (`strictestForm` in `src/domain/ingest.ts`), so a change of profile never splits a ticket. A test of the
  patient-data rules gives its project the profile: `createTestDatabase('seeded', 'healthcare-de')`.
- The AI agent sends two instruction blocks. Tools and the first block are byte-identical for every project;
  whatever depends on a project or its privacy profile goes into the second (`src/agent/prompt.ts`). Text from outside
  goes into a tagged block with markup escaped, never into the instructions. A run counts against the project in
  `triage_runs.project_id`. The model and the limits are settings read from the database, never environment values;
  the price table is `src/domain/agent-models.ts` and the same table is in `docs/agent.md`.
- Several projects can list one repository (`projects.repos`; `repo_issues` holds every choice but `all`, which one
  project per repository has). Which project an issue goes to is `projectOfIssue` (`src/domain/repo-routing.ts`) and
  nothing else, asked only when the ticket is made. Text for a ticket takes the profile of the ticket's project
  (`privacyOfTicket`); what is for a repository as a whole takes the strictest of all that list it (`privacyOfRepo`).
  A change that makes the desk take more issues restarts that repository's issue cursor (`restartIssueIntake`). A
  repository is still read once per pass.
- A ticket changes its project in two places only: `updateFields` and `src/domain/project-move.ts` (the tickets that
  belong to a project, moved from its Repositories page). Both clean what the desk took from GitHub when the new project
  is stricter (`src/domain/moved-text.ts`). `ticket_history` can only be added to, so earlier GitHub titles are hidden
  when the history is read, not rewritten. The bulk move runs in batches, each re-checked under row locks; a status change
  weighs far more than a move alone (`FOLLOW_WEIGHT`), so keep a batch well under a second.
- Bun closes an idle request after 10 seconds. A request that can take longer is listed in `src/http/long-requests.ts`.
- The desk has no repository of its own: which repositories GitHub is read for comes from the projects, at the start of
  every pass (`src/github/repos.ts`). The app's installation is looked up per repository; a token and a rate limit
  belong to one installation. A pass records the failure of one repository and goes on, and shares its budget between
  repositories (`turnPerRepo` in `src/domain/repo-queries.ts`). A test of a pass uses two owners
  (`__tests__/github/owners.spec.ts`).
