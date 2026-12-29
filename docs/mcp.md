# MCP

The desk is an MCP server at `<address of the desk>/mcp`, over Streamable HTTP. An AI client such as Claude Code or
Codex reads errors and works on tickets there. Changes to tickets are recorded under your name, with `via: mcp`; a
bulk move shows `via: job`, and what `sync_issue_now` brings in from GitHub is not recorded as yours. Other changes,
such as to projects, ignore rules or release tracking rules, keep no history. The pages show what your client did as
"Your AI" to you and as "Alice's AI" to others: in the story of a ticket, on Today and in the notices. On a local stack
(`task dev`) the address is `http://localhost:5185/mcp`, as the page writes it. The server is always named `desk`.

The desk writes nothing to GitHub. It reads GitHub: an issue that people open becomes a ticket, and a pull request that
names a ticket key moves the ticket.

## Connect

The desk has a page for this: **Connect an AI client** in the account menu, or **Settings**, **Your AI clients**. Choose
your client there, copy its lines and run them. A sentence below the lines changes the address at once: what the client
can do, the project it sees when the desk has several, and, for Claude Code, whether it is added for this folder or for
**every folder**. The page waits for the client you copied the lines of and says when it is connected. Below, it lists
your clients and tokens under **Connected**, each with its last use and end.

### Sign in from your client

This needs no token. It needs the web UI, where you allow the client. Claude Code takes the first two lines, Codex the
last one.

<!-- example: mcp-signin -->
```sh
claude mcp add --transport http desk https://desk.example.com/mcp
claude mcp login desk
codex mcp add desk --url https://desk.example.com/mcp
```

Claude Code needs the second line, or `/mcp` inside a session. Codex opens the browser by itself on `add`. We tried
these lines on 26 December 2026 with Claude Code 2.1.358 and Codex 0.177.4 on Linux: each added the server, signed in
after we allowed it in the browser, and said it was connected. Claude Desktop with `mcp-remote` was not tried.

**every folder** adds the server to all your work on this computer:

<!-- example: mcp-everywhere -->
```sh
claude mcp add --transport http --scope user desk https://desk.example.com/mcp
claude mcp login desk
```

The browser asks you to **Allow** or **Deny** the client. The page says who asks (a program on this computer, a website
or an app on this device), the name the client gave itself, the whole address the sign-in goes to, what the client may
do, how long the sign-in lasts and until when you can answer. A website gets a warning. Allow only a sign-in that you
started yourself.

An address with `?project=` or `?read_only=true` is said too: "It asks for Online shop only." and "At this address it
can change nothing. Your sign-in could do more." The desk keeps both with the sign-in and shows them under
**Connected** as "Set up for Online shop" and "Only reads". They describe the address the client asked for. They are not
a right: the sign-in covers every project and everything you may do, and the same sign-in on `/mcp` is not limited.

- The client acts as you, with your role. It can open `/mcp` and nothing else.
- The sign-in ends after 30 days without use, and after 90 days at the latest. Then run `claude mcp login desk` (Codex:
  `codex mcp login desk`) again. **Connect an AI client** says that it has to sign in again and gives that line.
- Two programs must not share one sign-in: the desk takes the second renewal as theft and ends it.
- To end it, open **Connect an AI client** in the account menu and choose **End it**. Logging out in the client only
  makes the client forget.
- A sign-in link works for 10 minutes, in the browser that opened it, and once.

### What a client's name does

A client names itself when it signs in. Claude Code calls itself "Claude Code (desk)", and the desk shows it as "Claude
Code". The name also decides which line the page gives when the sign-in has run out, and which client the page takes for
the one you are connecting. A token carries the name you give it. A name is no proof, as a program can call itself
anything: before you allow one, check the address its sign-in goes to.

### With a personal token

Use a token when the client cannot open a browser, and for scripts and CI. On the page, choose **Use a token**; for
Claude Desktop it is open at once. The name of the client is filled in, and a token lasts 90 days unless you choose 1
to 365. An admin can tick **Only member rights**; otherwise the token carries admin rights. **Make token** shows the
token once, inside the lines to copy. An operator can make one on the server:

<!-- example: mcp-mint -->
```sh
task token:mint -- --login alice --name laptop --ttl-days 90
task token:mint -- --list --login alice
task token:mint -- --revoke <prefix>
```

A new login becomes a member; `--role admin` makes the first admin. In a Docker installation the command is
`docker compose exec server bun token.js` with the same options.

Keep the token in a variable, never in a file you commit. The lines below are those of the page, with `dsk_...` in place
of the token.

Claude Code (`claude mcp list` then shows whether it connected):

<!-- example: mcp-claude -->
```sh
export DESK_MCP_TOKEN=dsk_...
claude mcp add --transport http desk https://desk.example.com/mcp --header "Authorization: Bearer ${DESK_MCP_TOKEN}"
```

Codex, which needs the first line in every new terminal:

<!-- example: mcp-codex -->
```sh
export DESK_MCP_TOKEN=dsk_...
codex mcp add desk --url https://desk.example.com/mcp --bearer-token-env-var DESK_MCP_TOKEN
```

**Claude Desktop** starts local servers only, so it goes through `mcp-remote`. Put this into
`claude_desktop_config.json`, then restart Claude Desktop:

<!-- example: mcp-desktop -->
```json
{
  "mcpServers": {
    "desk": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote@0.15.2", "https://desk.example.com/mcp",
        "--header", "Authorization:${AUTH_HEADER}"
      ],
      "env": { "AUTH_HEADER": "Bearer dsk_..." }
    }
  }
}
```

Keep `Authorization:${AUTH_HEADER}` without a space. The token sits in this file: keep it to yourself.

**Another one**: the address and the header to send.

<!-- example: mcp-other -->
```text
https://desk.example.com/mcp
Authorization: Bearer dsk_...
```

A request must accept both `application/json` and `text/event-stream`. To try it by hand:

<!-- example: mcp-curl -->
```sh
curl -s https://desk.example.com/mcp \
  -H "Authorization: Bearer ${DESK_MCP_TOKEN}" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

**One file for a whole team** is a `.mcp.json` in the root of a repository. It reads the variable, so it holds no secret
and is safe to commit:

<!-- example: mcp-json -->
```json
{
  "mcpServers": {
    "desk": {
      "type": "http",
      "url": "https://desk.example.com/mcp",
      "headers": { "Authorization": "Bearer ${DESK_MCP_TOKEN}" }
    }
  }
}
```

### One project per connection

Add `?project=<KEY>` to the address. Put it in the `.mcp.json` of the repository that belongs to the project:

<!-- example: mcp-project -->
```text
https://desk.example.com/mcp?project=SHOP
```

The connection then behaves like a person who sees only that project. A key or an error of another project answers like
an unknown one. `create_ticket` files into the project. The workflow, the release tracking rules and the people are
shared by all projects: they can be read, and changes to the first two are refused as `forbidden`. This limit is not a
permission of the token: the same token on `/mcp` sees everything you see. In a shell, put the address in quotes.

`project` goes together with `toolsets` and `read_only`, in any order: `?project=SHOP&toolsets=all`. No set of tools
widens the project limit.

A wrong address is refused with `400` and a sentence that says what is allowed: an unknown project, another parameter,
a parameter sent twice, an unknown tool set or one named twice, `all` next to other sets, or a value of `read_only`
other than `true` and `false`.

### Tool sets and read-only

An AI client loads the list of tools before its first call, and a long list costs context on every conversation. So
every tool belongs to one set, and the address says which sets are listed. Without `toolsets` the list holds `core`,
`errors` and `attachments`: what it takes to work a ticket or an error. That is less than half of the whole list.

| Set | Listed by default | Tools |
| --- | --- | --- |
| `core` | yes | `whoami`, `list_statuses`, `search_tickets`, `get_ticket`, `get_ticket_history`, `get_work_context`, `get_implementation_brief`, `my_queue`, `list_activity`, `update_ticket_status`, `add_comment`, `ask_person`, `link_pr` |
| `errors` | yes | `search_errors`, `get_error`, `list_occurrences`, `get_evidence`, `list_triage_runs`, `group_ticket`, `ungroup_ticket` |
| `attachments` | yes | `add_attachment`, `list_attachments`, `get_attachment`, `remove_attachment` |
| `workflow` | no | `list_projects`, `list_release_tracking_rules`, `list_ticket_templates`, `list_people`, `list_assignable_users`, `create_ticket`, `update_ticket_fields`, `set_ticket_assignees`, `edit_comment`, `link_ticket`, `add_ticket_relation`, `remove_ticket_relation` |
| `triage` | no | `mute_fingerprint`, `retriage`, `triage_feedback`, `lessons_stats`, `list_error_sources`, `get_error_source_status` |
| `releases` | no | `list_release_environments`, `set_fix_required` |
| `telemetry` | no | `query_logs`, `search_traces`, `get_trace` |
| `admin` | no | `set_workflow`, `delete_workflow_status`, `set_release_tracking_rules`, `create_project`, `update_project`, `remove_project`, `move_matching_tickets`, `list_ignore_rules`, `create_ignore_rule`, `delete_ignore_rule`, `sync_issue_now` |

`toolsets` takes names separated by commas, or `all`. The names replace the default, so name `core` too if you still
want it. In a shell, put the address in quotes.

<!-- example: mcp-toolsets -->
```text
https://desk.example.com/mcp?toolsets=all
https://desk.example.com/mcp?toolsets=core,errors,attachments,workflow
https://desk.example.com/mcp?read_only=true
```

The sentence on the page offers three of these: **works on tickets** (no parameter), **does everything you may**
(`?toolsets=all`) and **only reads** (`?read_only=true`).

A set only shortens the list. A tool that is not listed still runs when it is called by its name, with the same rights.
So a set is no permission, and it gives none: a member who asks for `admin` gets no admin tool.

`?read_only=true` is different. The connection lists and runs only the tools whose annotations say that they only read.
Any other call answers like an unknown tool and changes nothing. It goes together with `toolsets`:
`?toolsets=all&read_only=true` lists every tool that reads. It is a setting of this address, not of the token or of the
sign-in: the same token on `/mcp` can write.

## Work on an error

1. `search_errors` finds errors. Each row has the ticket key (`SHOP-12`), a ref (`ed-` and 16 hex characters) and the
   project.
2. `get_error` gives the facts and what the AI agent wrote. `get_evidence` gives the message, the stack frames and the
   trace ids. `list_occurrences` gives the stored reports one by one.
3. If the desk allows it, `query_logs`, `search_traces` and `get_trace` show what happened around the error. Ask for
   their [set](#tool-sets-and-read-only) with `?toolsets=core,errors,attachments,telemetry`.
4. Fix it, and name the ticket key in the pull request (`Fixes SHOP-12`).

Evidence can hold personal data. Do not paste it into GitHub, a commit message or a chat outside the team.
Describe the failure in your own words and cite code as `path:line`. A file you read with `get_attachment` goes to your
model provider.

## Keys

A ticket key is `<PROJECT>-<number>`, in any letter case. The ref `ed-…` comes from the fingerprint and is the same on
every desk. Two projects with the same failure have two tickets with the same ref. A tool given that ref answers
`ambiguous_ref` with the keys; call again with a key.

`get_error`, `list_occurrences`, `get_evidence`, `mute_fingerprint`, `retriage`, `group_ticket`, `ungroup_ticket`,
`list_triage_runs` and `triage_feedback` take a key or a ref. All other tools take a key only.

Tools that list or search across projects take `project`: `search_errors`, `search_tickets`, `my_queue`,
`list_activity`, `lessons_stats`, `list_error_sources`, `get_error_source_status`, `list_release_environments`, `list_ignore_rules`,
`query_logs`, `search_traces` and `get_trace`. An unknown project is `unknown_project` with `keys`.

## Names

A ticket has a `title`. The pages call an error ticket the desk has titled by the first line of its message: "Order
confirmation mail could not be sent" for the title `mail.confirmation: MailError`. Wherever a tool names a ticket or an
error, the answer carries that name too, as `headline`, when it differs from `title`: `search_tickets`, `get_ticket`
(its relations too), `my_queue` (its questions too), `list_activity`, `get_implementation_brief`,
`get_work_context`, `search_errors`, `get_error` and the answers of `update_ticket_status`, `update_ticket_fields` and
`set_ticket_assignees`. The instructions of the server tell the client to call a ticket by its `headline`, else its
`title`, when it writes to a person. The heading of the `markdown` of `get_ticket` is that same name.

A title somebody wrote needs no second name, and a source that sends no messages gives none. The headline passes the
[privacy profile](privacy.md) of the ticket's project, as it does on the pages. Under `healthcare-de`, `title` in
`search_errors` and `get_error` is made of [facts only](privacy.md#names-of-things-under-healthcare-de): there `headline`
is the message with names and dates hidden, or the title somebody wrote.

## Tools

Arguments with `?` are optional. Unknown arguments are refused. Each tool says in its annotations whether it only reads,
replaces data or can be repeated. [Tool sets](#tool-sets-and-read-only) says which of them are listed.

### Errors

| Tool | What it does | Arguments |
| --- | --- | --- |
| `whoami` | Your user, role and projects. | none |
| `search_errors` | One row per error: facts, environments, count, state. Newest first; with `text`, the best match first. `closed` means done, or the fix is merged or on its way. With `environment` and `since`: errors seen there since then. See [searching errors](#searching-errors). | `project?`, `environment?`, `service?`, `state?` (`open` default, `closed`, `all`), `text?`, `since?`, `limit?` (1–100, 25) |
| `get_error` | Facts, status, the analysis of the AI agent and its last run. | `key` |
| `list_occurrences` | Recent stored reports with message, frames, version and trace ids. One failure can have several, such as a log record and a span, so there can be more than the ticket counts. | `key`, `limit?` (1–100, 20) |
| `get_evidence` | Message template, excerpt, frames and up to 10 trace ids. | `key` |
| `mute_fingerprint` | Mute or unmute: it still counts, but never opens or reopens. | `key`, `muted?` (default `true`) |
| `group_ticket` | Declare one error a duplicate of another. | `key` (the duplicate), `under` |
| `ungroup_ticket` | Take it out of the group again. | `key` |
| `retriage` | Ask the AI agent to analyse again. | `key` |
| `triage_feedback` | Say whether the analysis of a closed error was right. | `key`, `verdict` (`correct`, `partly`, `wrong`), `note?` |
| `lessons_stats` | How often the analysis was right, per month and project. | `months?` (1–36, 12), `project?` |
| `list_triage_runs` | Runs of the AI agent: status, model, tokens, cost. | `key` |

#### Searching errors

`text` takes words, as in `search_tickets`. Every word must be somewhere in the error: its ticket key, its ref, its title,
message, operation, exception, code, service, component or labels, and also whatever else `search_tickets` reads, such
as the summary and the names of its people. A quoted part stands as it is; case and accents make no difference. So
`confirmation mail`, `/checkout` and `ed-1bc1b35dd3f6c153` each find their error. The best matches come first: the key or
the ref itself, a key or ref that begins so, words in the title or the message, then the last seen. The summary the
desk writes into a new error (`Created by ingest from …`) is not searched, here or in `search_tickets`.

Without `state` the search looks at open errors. When none matches and closed ones do, the answer says how many, so that
`count: 0` alone is not read as an unknown error:

```json
{ "errors": [], "count": 0, "closedMatches": 2, "hint": "Call again with state: all." }
```

### Tickets

| Tool | What it does | Arguments |
| --- | --- | --- |
| `search_tickets` | Ticket rows that match the filters, with `total`. With `text`, every word must be somewhere in the ticket (a quoted part as it stands; case and accents make no difference): key, title, error message, summary, operation, exception, code, service, component, labels, the names and logins of its people, and the numbers of its pull requests and issue. The best matches come first (the key itself, a key that begins so, words in title or message), then the newest change; another `sort` keeps its order. Only for people who see GitHub links are those numbers searched, and the text of mirrored GitHub issues too: GitHub gets each word on its own (a quoted part as one phrase), at most 6 of them; `githubBodySearch` says how far that reached, `partial` when words were left out. | `status[]`, `severity[]` (`S1`–`S4`), `priority[]`, `state?`, `source?` (`error`, `github`, `desk`), `project?`, `repo?`, `label?`, `environment?`, `assignee?` (`me`, `none`, user id), `text?`, `releaseTracked?`, `boardVisibility?` (`column`, `archive`), `updatedSince?`, `sort?`, `direction?`, `limit?` (1–200, 25), `offset?` |
| `get_ticket` | Every field, the newest comments, history, links with pull request checks, relations, [questions](#questions), the release state and the `url` of the ticket. | `key`, `compact?`, `commentLimit?` (0–500, 20) |
| `get_ticket_history` | The whole history, oldest first, in pages. | `key`, `limit?` (1–500, 50), `offset?` |
| `get_work_context` | Before you start: repository, pull requests, fixes, what each environment runs, project and work rules. | `key` (or `owner/repo#n`) |
| `get_implementation_brief` | Everything to build a ticket in one read: fields, template sections, links, work context, newest 50 comments, [questions](#questions), the `url` of the ticket and the `repositories` of its project. | `key`, `commentsSince?` |
| `my_queue` | Your open tickets: `assigned` to you, and `filedByMe` that others have; [questions](#questions) for you and answered ones of yours. Each with its `url`. | `project?`, `limit?` |
| `list_activity` | [What happened](#what-happened) on tickets since a moment, newest ticket first. | `since?`, `project?`, `by?` (`me`, `clients`, user id), `limit?` (1–100, 50), `cursor?` |
| `list_ticket_templates` | The templates `bug`, `feature`, `task` and their sections. | none |
| `create_ticket` | File a ticket from a template; answers it with its `url`. | `type`, `title`, the sections, `priority?`, `assignees?[]` or `assigneeUserId?`, `labels?[]`, `project?` |
| `update_ticket_status` | Move a ticket, with an optional comment. `force` is for admins. `takeBack` [takes your last move back](#taking-a-move-back). | `key`, `status`, `comment?`, `force?`, `takeBack?` |
| `update_ticket_fields` | Change fields; `null` clears one; `project` moves the ticket, which keeps its key; a merged ticket takes the status of its new project (see [releases](adopt.md#5-environments-and-releases)). `addLabels` and `removeLabels` [change single labels](#labels-and-people). | `key`, `patch` |
| `set_ticket_assignees` | [Add and remove people](#labels-and-people), or replace the whole list. The first person is the primary. | `key`, `add?[]` and `remove?[]`, or `assignees[]` (0–10) |
| `list_assignable_users` | Who can be assigned. | none |
| `list_people` | Id, handle, name and role of every enabled person. | `text?`, `limit?` |
| `list_statuses` | The workflow: statuses, allowed moves and its `revision`. | none |

`get_ticket` and `get_implementation_brief` say on each comment how it was written, in `via`: `ui` is a person in the
web, `mcp` an AI client, `api` a script, `github` GitHub and `job` the desk. So one AI client does not take the words of
another for those of a person. `get_ticket_history` says the same for every change.

For an open pull request, the links of `get_ticket` and `get_implementation_brief` carry in `evidence` its `title`, its
`author` (`login`, and `person` when a user of the desk signed in with that login) and `failing`, the names of the failed
checks: what somebody needs to repair it. Title and names pass the [privacy profile](privacy.md#which-profile-counts) of
the ticket's project.

### Taking a move back

A client that moved a ticket by mistake calls `update_ticket_status` again with `takeBack` and the status the ticket was
in before. Alice's client reopens the closed SHOP-12 by mistake, then calls:

```json
{ "key": "SHOP-12", "status": "closed", "takeBack": true }
```

The answer, its ticket cut down here:

```json
{ "ticket": { "key": "SHOP-12", "status": { "key": "closed" } }, "forced": false, "unchanged": false, "comment": null }
```

The ticket is as it was before the move: it has its old closing time, the fixes the move dropped count again, it has
stood in the status since then, and its release is followed as before. A release the desk saw meanwhile is seen again
at its next check, so a fix that went live in between still closes a ticket. Both moves stay in `get_ticket_history`.

Only the ticket's last move can be taken back, and only when it was yours, made in the web or through a client. There is
no time limit, and a take back is not taken back again. `takeBack` never moves a ticket otherwise: a call that has
nothing to take back changes nothing and is refused with the status the ticket is in, for example after Bob moved it to
Backlog:

```json
{ "error": "nothing_to_take_back", "status": "backlog" }
```

A ticket that is in that status already answers `unchanged`. `force` is needed as for any move.

### Labels and people

Add and remove by default. The desk applies such a change to what the ticket holds at that moment, so two AI clients
that each add a label both keep it. A whole list drops what somebody else added since you read the ticket: write one
only to put things in order, such as who is first, or to start over.

Add and remove labels (`update_ticket_fields`):

```json
{ "key": "SHOP-12", "patch": { "addLabels": ["flaky"], "removeLabels": ["new"] } }
```

Add and remove people (`set_ticket_assignees`):

```json
{ "key": "SHOP-12", "add": ["farah"], "remove": ["bob"] }
```

- `patch.labels` is the whole list of labels and does not go with `addLabels` or `removeLabels`. Upper and lower case
  are two labels, and a ticket holds at most 50 (`too_many_labels`). Removing a label that is not there changes nothing.
  Labels and the other fields of a call change together or not at all.
- `assignees` is the whole list of people and does not go with `add` or `remove`. `add` takes what `assignees` takes.
  `remove` takes the id, handle or GitHub login of somebody on the ticket, also of a person who is locked out; a
  person of the desk who is not on the ticket changes nothing. The others keep their order, and the next one becomes
  the primary when the primary goes. A name that fits nobody is refused as `assignee_invalid`, with its `list` and
  `index`.

### Comments, links, relations, files

| Tool | What it does | Arguments |
| --- | --- | --- |
| `add_comment` | Add a comment; `answers` answers a [question](#questions). | `key`, `body`, `kind?` (`comment`, `feedback`), `answers?` |
| `ask_person` | Ask a person to decide something on a ticket. | `key`, `question` (at most 2,000 characters), `person?` |
| `edit_comment` | Change your own comment, until somebody else writes after it. A question is not edited. | `key`, `commentId`, `body` |
| `link_pr` | Link a pull request by its URL. | `key`, `url`, `number?`, `state?` |
| `link_ticket` | Link an issue, a commit or a trace by URL. | `key`, `kind` (`issue`, `commit`, `trace`), `url` |
| `set_fix_required` | Say whether a fix pull request must be live before the ticket is fixed. | `key`, `url`, `required`, `reason?` (needed with `false`) |
| `add_ticket_relation` | `parent`: `relatedKey` is the parent of `key`. `blocked_by`: it blocks `key`. A second parent is refused unless `replace` is true; then the old one is taken away in the same step. | `key`, `kind`, `relatedKey`, `replace?` |
| `remove_ticket_relation` | Remove that relation. | the same |
| `add_attachment` | Attach one file. | `key`, `fileName`, `contentBase64`, `confirmNoPersonalData?` |
| `list_attachments` | The files of a ticket and the limits. | `key` |
| `get_attachment` | One file, as an image or embedded resource. | `key`, `attachmentId` |
| `remove_attachment` | Delete a file for good. | `key`, `attachmentId` |

### Projects, error sources, environments

| Tool | What it does | Arguments |
| --- | --- | --- |
| `list_projects` | Projects with settings, `revision` and the state of each repository. | none |
| `list_error_sources` | Error sources: key, kind, environment, services, `lastErrorAt`, what was `ignored` (count, last time, reason). No addresses. | `project?` |
| `get_error_source_status` | Is a source reporting? `state` is `waiting`, `healthy`, `failing`, `limited`, `off`, `broken`, `unknown` or `no_token` (no token of the source works), with cursors and collector heartbeat. `problem` is why the desk cannot read it, as the pages say it (`code`, `stream`, `since`), else `null`; a `healthy` source can have one when its last read failed. While no read has ever worked it also has `neverRead: true`, and `since` is when the source was made. | `key?`, `project?` |
| `list_release_environments` | Environments with version address, status and last poll. | `project?` |
| `list_release_tracking_rules` | Which tickets the release lifecycle follows. | none |

### Logs and traces

These three exist only with `DESK_FEATURE_TELEMETRY_TOOLS=true`. They read `victoria` sources. They are the set
`telemetry`, which is listed only when the address asks for it.

| Tool | What it does | Arguments |
| --- | --- | --- |
| `query_logs` | Log lines of a source in a window. | `errorSource`, `from` and `to` or `lookbackMinutes`, `traceId?`, `service?`, `levels?` (`error` default, `warn`, `info`), `errorCode?`, `operation?`, `limit?` (1–200, 50), `order?` |
| `search_traces` | Traces of one service. Only failed ones unless `errorsOnly` is `false`. | `errorSource`, window, `service`, `operation?`, `errorsOnly?`, `minDurationMs?`, `limit?` (1–50, 20) |
| `get_trace` | One trace as a list of spans. | `errorSource`, `traceId` (32 hex digits) |

The window is the last 60 minutes unless you say otherwise, and at most 24 hours. There is no free-text search. The desk
limits every query to the services and environment of the source, hides data by the privacy profile, keeps only a short
list of span attributes, cuts long texts and returns at most 500 spans (`truncated`). Refusals:
`error_source_not_found`, `error_source_not_queryable` (with `reason`), `service_not_in_error_source`, `invalid_window`,
`window_too_long`, `invalid_filter`, `trace_not_found`, `victoria_error`.

### Admins only

These eleven are the set `admin`. An admin sees them with `?toolsets=admin` next to other sets, or with `all`. A member's
token is never offered them.

| Tool | What it does | Arguments |
| --- | --- | --- |
| `create_project` | Create a project. | `key`, `name`, `description?`, `repos?`, `areaLabels?`, `workRules?`, `privacy?`, `agentEnabled?`, `agentDailyUsdCap?`, `isDefault?` |
| `update_project` | Change a project. A list replaces the whole list. A profile that hides less [needs a yes](#projects). | `key`, `revision`, then the fields, `weakenPrivacy?` |
| `remove_project` | Remove an empty project. | `key`, `revision` |
| `move_matching_tickets` | Bring the GitHub issue tickets of other projects that this project takes now. `preview` is the default and changes nothing; `rows` lists every ticket concerned, page by page. | `project`, `mode?` (`preview`, `move`), `includeFinished?`, `digest?`, `closeTickets?`, `offset?`, `limit?` |
| `list_ignore_rules` | The ignore rules and how much each dropped. Those that hold for every project are in `deskRules`. | `project?` |
| `create_ignore_rule` | Drop errors that match. | `project`, `field` (`service`, `operation`, `message`, `environment`), `pattern`, `reason` |
| `delete_ignore_rule` | Delete a rule, one for every project too, unless the connection is limited to one project. | `id` |
| `set_workflow` | Replace the whole workflow. A save that lets tickets be closed [needs a yes](#workflow). | `revision`, `statuses[]`, `transitions[]`, `closeTickets?` |
| `delete_workflow_status` | Delete a status; its tickets move to `moveTo`. | `key`, `moveTo?`, `revision` |
| `set_release_tracking_rules` | Replace the rules (at most 50). Rules that close tickets [need a yes](#releases); `preview` only lists them. | `revision`, `rules[]`, `closeTickets?`, `preview?` |
| `sync_issue_now` | Read the GitHub issue of a mirrored ticket now. | `key` |

## Questions

An AI client that cannot decide something from the ticket, the code and the errors asks a person with `ask_person`, and
says what it does without an answer. The question stands on the ticket as a comment of the kind `question`. Without
`person` it is for the person whose client asks; `person` takes the same forms as an assignee. Somebody unknown, locked
out or without sight of the ticket is `person_unknown`. Somebody who is locked out later leaves the question to the
person whose client asked, and when that one is locked out too, to nobody.

The person asked sees it in the web: a notice reads "Your AI has a question", or "Alice's AI has a question" for the
client of somebody else; Today lists the ticket under **Needs a person** with **Answer**; and the ticket shows the
question in place of its next step. When somebody answers, the person whose client asked reads "Alice Novak answered
your AI" in their notices.

A person answers in the web, or through their AI client with `add_comment` and the id of the question in `answers`.
The first comment that answers closes the question, whoever wrote it, an AI client that found the answer itself too; a
later one is stored and answered with `alreadyAnswered`. A question is open while no comment answers it and its ticket
is not done; a ticket that is opened again brings it back. A ticket holds at most 5 unanswered questions: the next is
`too_many_questions` with them. A question is not edited; answer it and ask again.

`get_ticket` and `get_implementation_brief` carry `questions`: the open ones and the 5 answered last, with their
answers, newest first. `my_queue` carries `questions.forYou`, open ones for you, oldest first, and
`questions.answered`, the ones your clients asked that were answered in the last 14 days on tickets that are not done.
Each list has its `total` and is cut at `limit`. A list row of the web and a ticket carry the oldest open question
for the reader, else the oldest one (`question`, its text cut after 300 characters), and `openQuestions`.

Alice's client works on SHOP-9 and calls `ask_person` with:

```json
{ "key": "SHOP-9", "question": "The mail server refuses a plus sign. Should the shop refuse it too? Without an answer I change the server." }
```

The desk answers:

```json
{
  "id": "019b4c2e-8f3a-7b51-9c1d-2a6e4f7b8c9d",
  "key": "SHOP-9",
  "for": { "userId": "019a1f00-1111-7000-8000-0000000000a1", "handle": "alice", "name": "Alice Novak" },
  "url": "https://desk.example.com/tickets/SHOP-9",
  "answerIn": "questions of get_ticket SHOP-9, and my_queue"
}
```

Alice answers on the ticket. The next `my_queue` of her client has it, cut down here:

```json
{
  "questions": {
    "forYou": { "total": 0, "questions": [] },
    "answered": {
      "total": 1,
      "questions": [
        {
          "key": "SHOP-9",
          "id": "019b4c2e-8f3a-7b51-9c1d-2a6e4f7b8c9d",
          "text": "The mail server refuses a plus sign. Should the shop refuse it too? Without an answer I change the server.",
          "url": "https://desk.example.com/tickets/SHOP-9",
          "answers": [{ "text": "Change the mail server.", "by": { "name": "Alice Novak" }, "via": "ui" }]
        }
      ]
    }
  }
}
```

## What happened

`list_activity` answers what somebody, an AI client, GitHub or the desk did on tickets: moves, comments, files,
assignees, fields, links and pull requests, relations, grouping, muting, errors that came back and fixes that went
live. Bookkeeping of the desk is left out.

- `since` defaults to the end of your last visit in the web, else 24 hours ago. A visit ends 4 hours after your last
  request from the web; requests of AI clients, of tokens and of a page nobody touched for 5 minutes do not count. A
  `since` more than 35 days back is `since_too_old`, and the default is never further back than that.
- `by` is `me` (what you did, your AI client included), `clients` (everything through AI clients) or a user id.
- Tickets come newest change first, their changes oldest first, at most the newest 20 per ticket; `omitted` counts the
  rest. `totals` (`changes`, `throughClients`, `tickets`) count everything in the span and `project`, whatever `by`.
- `nextCursor` reads the next tickets of the same span, so changes made in between do not move them. Send it back
  with the same `project` and `by`; `since` is not needed with it.
- A row is short: the time, who, how (`via`) and the field, `from` and `to` cut after 80 characters, a comment's text
  cut after 300 (`textCut`), a file's name. `get_ticket_history` has the rest.
- A [question](#questions) is a change of its own, `field` `question`, with its text and `questionId`; an answer says
  which question in `answers`.
- A change about a pull request (its link, its state, a fix) carries `pull` with `number` and `author`, so that a client
  can say whose pull request it is. The desk does not know who merged it.

The same answer is `GET /api/activity` for members and admins, with whole values, the id of each change, the actor's
kind, user id and name, and in `pull` also `repo` and `title`.

## Filing a ticket

`list_ticket_templates` and `create_ticket` are in the set `workflow`, which is not
[listed by default](#tool-sets-and-read-only).

| Type | Required sections | Optional |
| --- | --- | --- |
| `bug` | `summary`, `reproduction`, `expectedResult` | `environments`, `component`, `severity` |
| `feature` | `summary`, `expectedResult`, `acceptanceCriteria` | `component` |
| `task` | `summary`, `acceptanceCriteria` | `component` |

Refusals: `template_section_missing`, `template_section_unknown`, `text_refused`, `assignee_invalid`, `unknown_project`,
`project_required` (you see several projects and named none), `no_initial_status`. Nothing is created after a refusal.
The AI agent does not analyse tickets filed by hand.

An assignee is a user id, `id:<user id>`, a handle or a GitHub login. `assignee_invalid` names the position and the
reason: `unknown`, `ambiguous` or `both_fields`. A login that nobody confirmed by signing in is shown as `null`.

## Projects

A project has: `key` (2–10 capitals and digits, permanent, never free again), `name`, `description`, `isDefault`,
`repos`, `issueLabels`, `areaLabels`, `workRules`, `privacy`, `agentEnabled` and `agentDailyUsdCap`. There are at most
50 projects. A change carries the `revision` you read; a stale one is `project_changed`, with the `project` as it is,
`changedBy` (who saved last, or `null`) and `changedAt`. A project's `workRules` take the place of the 5 general work
rules in `get_work_context`; over REST, `GET /api/projects/work-rules` answers those 5 to an admin.

`repos` answers one entry per repository with what happens to its issues:

```json
[{ "repo": "acme/shop", "issues": "all" }, { "repo": "acme/kiosk", "issues": "labelled" }]
```

`issues` is `all` (one project per repository), `labelled` or `off`. A change takes the same entries; a plain string is
short for `all`. `issueLabels` are up to 30 GitHub labels of at most 50 characters, without a comma, and each belongs to
one project. They are not the `areaLabels`. [Several projects in one repository](github.md#several-projects-in-one-repository)
says which issue goes where.

Refusals:

| Code | Meaning |
| --- | --- |
| `repo_issues_taken` | Another project takes every issue of a repository you set to `all`. |
| `label_in_other_project` | An issue label belongs to another project. |
| `invalid_project`, `key_taken`, `name_taken`, `project_not_found`, `default_project`, `repo_in_use`, `project_in_use`, `project_has_error_sources` | As the words say. |

A refusal names the other project only when you may see it.

A profile that hides less than the one the project has (`healthcare-de` → `standard` → `off`) is refused as
`privacy_weaker`, with `from` and `to`, and nothing is changed. Ask the person, and send the same call with
`weakenPrivacy: true` only after their yes. A stale `revision` is answered first. A stronger profile and the profile
of a new project need no yes. [`privacy.md`](privacy.md#changing-the-profile) says more. Over REST `PATCH
/api/projects/{key}` takes the same field and answers 409.

A mirrored issue goes to the project its labels and repository choose, or nowhere; an error goes to the project of its
source; everything else to the default project.

## Pull requests find a ticket by its key

A pull request that names a ticket key in its title, text or branch is linked to the ticket. Only keys of projects of
this desk count, so `UTF-8` is not a ticket.

- A fix reference is `Fixes`, `Closes` or `Resolves` before the key, the key in the title, or the key in the
  branch name (`shop-12-fix-login`). `refs SHOP-12` only links.
- Open (not a draft): the ticket moves to In review.
- Merged with a fix reference: the fix is recorded. The ticket moves to Fix merged if the project follows releases for
  that repository, else it is done. Merged without one: a ticket that this pull request put in review goes back.
- A pull request never moves a finished ticket.

## Releases

With release environments, a fix is followed until the closing environment runs it. `get_ticket` shows this in
`lifecycle`, and `get_work_context` in `release`. A ticket is complete on an environment when it runs every required fix.
A move back to before Fix merged marks the fixes as not holding.

Which tickets are followed (`releaseTracked`): first the ticket's own `releaseTracking` (`tracked`, `untracked`,
`auto`), then the first matching rule, else tracked. A rule has an `outcome` and up to four lists: `labels`, `sources`,
`types`, `repos`, and a `note` that says why. `releaseTracked` names the rule (`rulePosition`, `ruleSummary`) and, when
it does not follow the ticket, its `note`. A ticket that becomes untracked while it waits for a release is closed. An
untracked ticket that a person moves into the lifecycle becomes tracked.

`set_release_tracking_rules` saves nothing when its rules would close such tickets. It answers `closes_tickets` with
their `count` and the first ten keys (`tickets`). Tell the person which tickets close and that nothing reopens them by
itself, and send the same call with `closeTickets: true` only after their yes. The answer then lists `closed` and
`failed`. A workflow without a status to close into closes nothing, so nothing is asked. Over REST
`PUT /api/release-tracking/rules` takes the same field and answers 409.

`preview: true` saves nothing. After the same checks as a save it answers `count` and the first ten keys (`tickets`) that
saving these rules would close, over REST too.

A save carries the `revision` of the rules you read. A stale one is `rules_changed`, with the `rules` and `revision` as
they are, `changedBy` (who saved last, or `null`) and `changedAt`.

A `note` that holds a secret is refused as `text_refused`, under every privacy profile: `fields` names the rule by its
place in `rules` (`rules.1.note` is the second one). Personal data in a note is not checked. A preview is not refused.

## Workflow

`set_workflow` replaces all statuses and moves. A status that is left out is refused (`status_removed`); delete it with
`delete_workflow_status`. Each status has `key`, `name`, `category` (`open`, `active`, `done`), `color`, `isInitial`,
`isTerminal`, `lifecycleRole` (`in_review`, `fix_merged`, `deployed`, `released` or `null`) and `boardVisibility`
(`column` or `archive`). A stale `revision` is `workflow_changed`, with `changedBy` (who saved last, or `null`) and
`changedAt`. Other refusals name the rule that the new workflow breaks: `invalid_workflow` with `reason`,
`unknown_status`, `status_in_use` (`uses` names each environment and its project by key and by name),
`role_on_occupied_status`, `role_on_untracked_tickets`. A status that is new or
renamed may not have the name of another one, upper and lower case alike (`reason`: `duplicate_name`). Transitions limit
what people can do without `force`. The desk itself moves tickets anyway.

A move has a `name`. One sent without a name keeps the name it has; a new one, or one that still has the name of its
status, is named after the status.

A workflow without a status to close into that gets one lets the desk close the waiting tickets nobody follows. When such
tickets wait, nothing is saved and the answer is `closes_tickets` with `count` and `tickets`: tell the person, and send
`closeTickets: true` only after their yes. Over REST `PUT /api/workflow` takes the same field and answers 409.

A status that is added with the `key` of a deleted one comes back with its history. Over REST `GET /api/workflow` also
lists the deleted statuses (`deleted`, each with `key` and `name`).

## Grouping duplicates

The desk groups the log and span reports of one failure by itself. `group_ticket` does it by hand, for errors of one
project. Grouping points one ticket at the other; counts are not added up and no status changes: new errors of the
grouped ticket still count on it. Refusals: `ticket_not_found`, `under_not_found`, `not_an_error_ticket`,
`under_not_an_error_ticket`, `cannot_group_with_self`, `would_create_cycle`, `different_project`, `under_is_grouped`,
`already_grouped`. `ungroup_ticket` answers `not_grouped` when there is nothing to undo. A person does the same on the
ticket page.

## Attachments

PNG, JPEG, GIF, WEBP, PDF, Markdown (`.md`), HTML and A2UI prototypes (`.a2ui.json`), at most 10 MiB and 20 files per
ticket unless the desk says otherwise. The content decides, not the name. A `healthcare-de` project asks for
`confirmNoPersonalData: true`. Markdown, HTML and A2UI files over 256 KiB are not returned inline. Without a file store
every tool answers `attachments_disabled`. A busy desk answers `attachments_busy`: try again.

An A2UI prototype is a JSON array of [A2UI](https://a2ui.org) v1.0 messages with components of the basic catalog only.
The desk refuses one that would not render, as `attachment_malformed` with the problems:

```json
[
  { "version": "1.0", "createSurface": { "surfaceId": "pay", "catalogId": "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json" } },
  { "version": "1.0", "updateComponents": { "surfaceId": "pay", "components": [
    { "id": "root", "component": "Text", "text": "Checkout" } ] } }
]
```

## Text you write

The desk checks what you type by the [privacy profile](privacy.md) of the project: ticket titles and fields, comments,
link states, fix reasons and feedback notes. A refused text is not stored:

```json
{ "error": "text_refused", "fields": [{ "field": "title", "rule": "proper_noun", "hint": "…" }] }
```

`off` refuses secrets. `standard` also refuses bank account and card numbers. `healthcare-de` also refuses what looks
like patient data: names and other capitalised words that are not technical terms, quoted text, dates, long digit runs,
ids, e-mail addresses, and 4 words in a row that repeat the evidence. Write in sentence case, put code names in
backticks and write pull request numbers as `PR 12 and 13`. The check reads patterns, so some personal data can pass.
Never copy evidence into a ticket.

## Who sees GitHub details

Numbers and links of GitHub issues and pull requests are shown only to some people: the first admin, members of the
GitHub organisation, and everyone invited unless the admin chose **without GitHub links**. **Settings**, **People**
says who **Sees no GitHub links**. Others see them empty or as `(hidden)`. Where links are left out, `get_ticket`,
`get_work_context` and `get_implementation_brief` (and their REST answers) say so in `hiddenLinks`: `count`, and
`why` with whom to ask. So an empty list means there is none. `list_activity` leaves the same numbers and addresses
out of its rows.

## Limits and errors

- 240 requests a minute per token and 600 per client address; above that `429` with `Retry-After`.
- A missing, ended or revoked token is `401`. A collector token is `403`.
- A tool that refuses answers `isError: true` with `{"error":"<code>"}` and fields that help.
- A status that does not exist is refused with `statuses`, the keys of the workflow in board order: `unknown_status` of
  `search_tickets`, `update_ticket_status` and `set_workflow` (there the keys you sent), `status_not_found` and
  `move_target_invalid` of `delete_workflow_status`.
- An argument that does not fit the schema is a plain-text `Input validation error`.
- A tool you cannot use (admin only, switched off, or a writing tool on a read-only connection) is the JSON-RPC error
  `-32602`.
- A crash is `internal_error`, with no detail.

For operators: each call writes one log line, `desk mcp tool call`, with the tool, the outcome, the status, the duration
and the size of the answer. It holds no arguments.

## What is not a tool

Tokens, people and invitations, the name and accent of the installation, and changes to error sources and release
environments are in the web UI and the REST API only.
