# Add your program to a desk

This guide goes from "I have a program" to "its errors become tickets, and the tickets move with the fix". Each step
ends with a way to see that it worked.

You need a running desk ([install](install.md)) and an admin account on it. Words used here:

| Word | Meaning |
| --- | --- |
| Project | One product. It has its own ticket keys (`SHOP-1`, `SHOP-2`), error sources and settings. |
| Error source | One place errors come from. It belongs to one project. |
| Ticket | One failure. It counts how often the failure happened. |
| Environment | Where the program runs, for example staging or production. |

The examples use a shop with the key `SHOP` on `https://desk.example.com`.

## 1. Choose how errors arrive

[Error sources](sources.md#which-kind-fits) has the table. In short: a script or any program uses HTTP push; a
program with OpenTelemetry uses **OTLP**; logs in VictoriaLogs are read by the desk or by a collector.

## 2. Make the project

There are two ways. They give the same result.

In the browser: **Settings**, **Projects**, **New project**, for the first project and for every further one. The key
follows the name; change it now if you like (2 to 10 capital letters and digits). It cannot change later. Choose what the
desk hides before the first error arrives. On a desk without any error or ticket an admin sees first steps in place of
Today (**Name your project**, **Connect a program**, **See the first error**, **Connect your AI client**); they set up 1
project and 1 source, and the first project takes the place of the untouched start project.

As a file. Save this as `shop.yaml`. It also makes the error source of step 3.

<!-- example: adopt-yaml -->
```yaml
version: 1

project:
  key: SHOP
  name: Online shop
  privacy: standard

sources:
  - key: shop-web
    name: Shop web
    kind: http
    environment: production
```

See what would change, then apply it. In a Docker installation, run this in `deploy/`:

<!-- example: adopt-apply-docker -->
```sh
docker compose exec -T server bun project.js apply - --dry-run < shop.yaml
docker compose exec -T server bun project.js apply - < shop.yaml
```

In a checkout with a `.env` that reaches the database, use `task project:apply -- shop.yaml --dry-run`, then the same
without `--dry-run`. A dry run that finds changes ends with exit code 2 (`task` prints `task: Failed to run task`):
that is not an error, but it stops a script with `set -e`. [Project files](project-file.md) has every field and the
[exit codes](project-file.md#commands).

You see that it worked when `SHOP` is listed under **Settings**, **Projects**.

## 3. Connect the source

In the browser: on the **Error sources** page of the project, choose **Add error source**, what you have, then
**Add error source**. From a file: the source exists already. It has no token yet.

For `http` and `otlp`, the source needs a token. The desk shows it **once**. If you made the source from a file, choose
**Make token** on the source. Keep the token in a variable or a secret store, never in your code repository.

The page shows the lines for your kind. Run them, or choose **Send test error**. A first error with `curl`:

<!-- example: adopt-curl -->
```sh
export DESK_URL='https://desk.example.com'
export DESK_SOURCE_TOKEN='dsp_...'
curl -sS -X POST "$DESK_URL/api/ingest/errors" \
  -H "Authorization: Bearer $DESK_SOURCE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Basket total failed","type":"BasketError","operation":"checkout.total"}'
```

The answer counts what the desk took: `{"accepted":1,"duplicates":0,"ignored":0,"rejected":[]}`.

You see that it worked when Today shows a ticket such as `SHOP-1` and the source says **Last error** with a time (the
page updates by itself). If not, see [no ticket comes](troubleshooting.md#no-ticket-comes).

Then send real errors from your program: [HTTP push](http-push.md#examples), [OpenTelemetry](otlp.md) or
[the stores](sources.md#victorialogs-and-victoriatraces).

## 4. Repository

This step is optional. With a repository the desk mirrors its GitHub issues, and pull requests move tickets.

First connect the desk to GitHub once ([GitHub](github.md)). Then open the **Repositories** page of the project and add
`owner/name` with **Add repository**. In a project file it is `project.repositories`.

For each repository you choose which issues become tickets: **Every issue**, **Issues with a label** or **No issue**.
When one repository holds two products, both projects add it and
[issue labels say where an issue goes](github.md#several-projects-in-one-repository). Tickets that were imported before
stay where they are until you
[move the matching ones](github.md#split-a-repository-that-one-project-has).

A pull request names a ticket by its key:

| Where the key stands | What happens |
| --- | --- |
| `Fixes SHOP-1` in the text, `SHOP-1` in the title or in the branch name | Open: the ticket moves to **In review**. Merged: the fix is recorded. |
| `refs SHOP-1`, or the key only in the text | The pull request is linked. Nothing moves. |

You see that it worked when the repository says **Read** and how long ago on that page.

The numbers and links of issues and pull requests are shown to the first admin, members of the GitHub organisation and
everyone invited **with GitHub links**, as the invitation says unless you change it. Invite somebody from outside, for
example a customer, **without GitHub links**: they see how many links are hidden, and nothing of them. To change it
later, choose **Hide GitHub links** or **Show GitHub links** in the ⋯ menu of the person under **Settings**,
**People**.

Over REST, `GET /api/users` says for each person when they were last seen (`lastSeenAt`), when in a browser
(`lastBrowserAt`), and when an AI client or a token of theirs was last used (`lastClientAt`, with
`lastClientName`).

## 5. Environments and releases

This step is optional and needs step 4. With environments, a ticket stays open until the fix runs where it matters.

For each environment the desk asks an address of your program. It answers JSON with the running version:

```json
{ "appVersion": "1.4.0" }
```

`1.4.0` must be the release tag `v1.4.0` in your repository. The desk compares that tag with the merged fix.

On the **Environments** page of a project without any, **Follow a fix to production** asks for the address of production,
and of staging and dev if you have them. Later, **Add environment** adds one, and **Edit** opens one. Under
**Field and timing** stand the field and the times.

| On the **Environments** page | In a file | Meaning |
| --- | --- | --- |
| **Address of its version** | `version.url` | The address above. No sign-in is sent. |
| **Field with the version** | `version.field` | The JSON field, `appVersion` unless you change it |
| **Repository it runs** | `repository` | The repository this environment runs, asked when the project has several. An enabled environment needs one. |
| **When a fix runs here, tickets move to** | `status` | The column a ticket gets when the fix runs here, for example **Ready on staging** |
| the status that closes, shown as **Closes tickets** | `closing` | Usually production. It closes the ticket. |
| **Pause** and **Switch on** in its menu | `enabled` | The desk asks the address only while it is not paused |

Use the same key for the environment and for the `environment` of your error sources. Then an error that comes back
there after the fix opens the ticket again.

Add this to `shop.yaml` and apply it again:

<!-- example: adopt-yaml-environments -->
```yaml
version: 1

project:
  key: SHOP
  repositories: [acme/shop]

environments:
  - key: staging
    name: Staging
    status: ready-on-staging
    repository: acme/shop
    version:
      url: https://staging.shop.example.com/version
    enabled: true
  - key: production
    name: Production
    closing: true
    repository: acme/shop
    version:
      url: https://shop.example.com/version
    enabled: true
```

The path of a ticket is then: **In review** (pull request open), **Fix merged**, **Ready on staging** (staging runs the
fix), **Closed** (production runs it). A project without environments closes a ticket when its fix is merged.

A ticket that waits for its fix to go live follows its project: move it to another project, and it takes the status the
deployments recorded there give it, **Fix merged** if none, or **Closed** if no environment that is switched on there
deploys its fix.

Pausing an environment keeps its tickets waiting: once it is on again the desk takes them further. Saving environments
closes waiting tickets in two cases: no environment of the project, on or off, names the repository of their fix any
more, or the environment that now closes has the fix already. The desk then names them and closes them only after you
confirm. A [project file](project-file.md) you apply is that confirmation. An environment in which tickets have a
recorded fix cannot be removed: the desk says how many, names them and offers to pause it.

The desk asks each address once in a while. When it cannot read a version, the environment says why, and where the field
is missing it names the field and the ones the answer has. To ask one at once, an admin chooses **Read now** on the page
of the environment, or sends `POST /api/projects/SHOP/environments/staging/read-now`: the desk reads it as it always
does, records what it says and moves no ticket.

When the desk closes a ticket whose release is not followed, it writes a comment that says why.

A new desk has nine statuses: **Backlog**, **To do**, **In progress**, **In review**, **Fix merged**, **Ready on dev**,
**Ready on staging**, **Closed** and **Archived**. The board shows the first eight in four groups. **Archived** is for
finished tickets you no longer want to see there: the **Archive** page lists the closed ones, each with **Archive**, and
keeps what was archived. Nothing moves there by itself. An admin changes the statuses under **Settings**, **Workflow**.

You see that it worked when the **Environments** page shows a version for each environment, not
**Not read yet.**

## 6. Privacy

Errors can carry personal data. Choose the profile on the **Privacy** page: **Standard** (the default) hides e-mail
addresses, phone numbers, bank and card numbers; **Healthcare (Germany)** is strict, for German patient data; **Off**
hides no personal data. All three hide secrets. A project file names them `standard`, `healthcare-de` and `off`. Choose
before you connect real errors: a change applies to new data only. [Privacy](privacy.md) says what the profiles cannot
do.

You see that it worked when an e-mail address in a test error shows as hidden on the ticket.

## 7. Ignore rules

An ignore rule drops errors nobody needs a ticket for. Open the **Ignore rules** page, or choose
**Ignore errors like this…** in the ⋯ menu of a ticket. A rule names a service, an operation, a message or an environment.
`*` stands for any text. The page counts by itself what the rule would have dropped in the last 14 days, and names
the tickets. Over REST, `POST /api/projects/SHOP/ignore-rules/preview` also answers `total`, the errors it looked at,
and `examples`: at most 10 tickets with their headline, those losing most first. Errors an earlier rule dropped are not
stored and not counted. A pattern that holds a secret or text the privacy profile hides is refused, as when saving.
`GET /api/projects/SHOP/ignore-rules` also lists `deskRules`, rules that hold for every project; the page marks them
**For the whole desk**. Such a rule is made in the database. An admin switches it off, on again or deletes it in its
menu on any project's page, or with `PATCH` and `DELETE` on the same routes, and that counts for every project.

<!-- example: adopt-yaml-ignore -->
```yaml
version: 1

project:
  key: SHOP

ignore:
  - message: "*ResizeObserver loop*"
    reason: Browser noise
```

You see that it worked when the counter of the rule grows and no new ticket appears.

## 8. AI agent

This step is optional. With `ANTHROPIC_API_KEY` set on the desk, a model describes each new error: title, summary,
likely cause, severity and steps to reproduce. It costs money. Set the daily limit under **Settings**, **Model and
limit**, and switch it off per project on the **AI agent** page. [The AI agent](agent.md) says what it receives.

You see that it worked when a new ticket shows an **AI guess** in its story.

## 9. Connect an AI client

An AI client such as Claude Code or Codex reads tickets and errors over MCP. Give each code repository its own
connection, limited to its project. Put this in `.mcp.json` of the repository:

<!-- example: adopt-mcp-json -->
```json
{
  "mcpServers": {
    "desk": {
      "type": "http",
      "url": "https://desk.example.com/mcp?project=SHOP",
      "headers": { "Authorization": "Bearer ${DESK_MCP_TOKEN}" }
    }
  }
}
```

Each person makes a personal token under **Connect an AI client** in the account menu and sets `DESK_MCP_TOKEN`. That
page also writes this file. [MCP](mcp.md) has the other clients and the sign-in without a token. The client lists the
tools for working a ticket or an error; [tool sets and read-only](mcp.md#tool-sets-and-read-only) says how to get the
others, or a connection that changes nothing.

You see that it worked when `/mcp` in Claude Code says `desk` is connected, and the client can answer "which
errors are open?".

## 10. The first week

- Day 1. Expect many tickets. Every new kind of error is one. Add ignore rules for noise. For one error that is real
  but shall stay quiet, open its ticket and choose **Mute** in the ⋯ menu: it still counts.
- Day 2. Look for tickets that are one failure. On one of them choose **Link to a ticket** in the ⋯ menu, then **Same
  failure as…**. If one program makes too many, give its errors a code or a type: they are grouped by these.
- Day 3. Name a ticket key in a pull request and watch the ticket move.
- Day 5. Check the sources under **Error sources**, the cost of the AI agent, and that a backup runs
  ([install](install.md#back-up-and-restore)).

Something is wrong? [Troubleshooting](troubleshooting.md) starts from what you see.
