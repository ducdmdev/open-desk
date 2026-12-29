# Privacy profiles

Each project has a privacy profile that says how personal data is handled: `standard` (the default), `healthcare-de`
or `off`. The web calls them **Standard**, **Healthcare (Germany)** and **Off**. An admin chooses one on the **Privacy**
page of the project, over `PATCH /api/projects/{key}` or with the MCP tool `update_project`
(`"privacy": "healthcare-de"`, in the [tool set](mcp.md#tool-sets-and-read-only) `admin`). A profile that hides less
than the current one is used [only after a yes](#changing-the-profile).

`off` means that personal data is not hidden. Secrets are hidden under every profile.

## What each profile does

| | `standard` | `healthcare-de` | `off` |
|---|---|---|---|
| Text of errors (message, exception message, operation, telemetry answers) | Hides e-mail addresses, phone numbers, IBANs, card numbers and secrets | Hides everything `standard` hides, plus names behind a salutation, a person field or a word such as "patient" or "customer", addresses, dates, long numbers, insurance numbers and quoted values | Hides secrets only |
| Text people and agents type (new ticket, ticket fields, comments, a comment of a move, a question of an AI client, link state, reason of a fix, lesson note, saved view, words searched on GitHub) | Refused for a secret, an IBAN or a card number | Refused for the same and for anything that looks like patient data | Refused for a secret |
| Attachment file names | Replaced by `attachment-<n>` when they hold a secret, an IBAN or a card number | Replaced by `attachment-<n>` when they would be refused as typed text | Replaced by `attachment-<n>` when they hold a secret |
| Titles and labels mirrored from GitHub, titles of pull requests and names of their failed checks | As error text | As error text | As error text |
| Attachments | No confirmation | Every upload is confirmed to hold no personal data | No confirmation |

A refusal names the field, the rule and a hint and says what to change. Nothing is stored when a text is refused.

### What hidden text looks like

An error with the message
`Delivery label failed for patient Erika Muster, erika@example.com, born 03.04.1961 (date of birth 1961-04-03)` is
stored like this, and the ticket page, `get_evidence` and `list_occurrences` show it:

| Profile | Stored message |
|---|---|
| `standard` | `Delivery label failed for patient Erika Muster, <email>, born 03.04.1961 (date of birth 1961-04-03)` |
| `healthcare-de` | `Delivery label failed for patient <name>, <email>, born <dob> (date of birth <date>)` |
| `off` | as sent |

### Names of things under `healthcare-de`

A free name could hold patient data. So under `healthcare-de` the MCP tools `search_errors` and `get_error` and the
facts for the AI agent give names only in fixed technical forms: a service in lower case, an operation as a lower-case
route or a dotted name (`/orders/new`, `nightly.backup`), an error code in capitals (`PAY_DECLINED`), an exception
class that ends in `Error` or `Exception`. Anything else, such as `POST /checkout` or `BackupFailed`, is empty there and
missing from their titles. The ticket page, `get_ticket`, `get_evidence` and `list_occurrences` show the stored names.
Under `standard` and `off` all of them show the same.

The `headline` of a [ticket over MCP](mcp.md#names) follows the same line. It is the first line of the error message,
hidden as above; in `search_errors` and `get_error` a code or class in front of a short message comes in its fixed form
too. A source that sends no messages gives no headline. A title somebody typed stands in `headline` with the same parts
hidden.

### What is checked, and when

- In the web UI, over REST and over MCP alike: a new ticket, every text field of an existing ticket (title, summary,
  labels, environments, component, suspected root cause, reproduction, suggested fix, expected result, acceptance
  criteria), a new or edited comment, a question of an AI client, the comment of a move, the state of a link and the
  reason why a fix is not required.
- The address of a link is checked for secrets only, under every profile: an address holds numbers and names by nature.
- A change is checked where it adds or changes something. What the ticket already holds is not checked again, so an
  old text never blocks an edit of another field; a list is checked for the entries that are new.
- A ticket that moves to another project is checked by the stricter profile of the two.
- Text the desk itself writes or copies is not refused: GitHub titles and labels, pull request titles and check names
  are cleaned by the profile as error text, and the answer of the AI agent is cleaned by the profile of the ticket
  before it is stored.

### How things are recognised

- Secrets: private keys, passwords inside URLs, `Bearer` and `Basic` tokens, JSON web tokens, the token formats of
  many services (among them GitHub, GitLab, Anthropic, OpenAI, Slack, Stripe, Square, AWS, Azure, Google, Cloudflare,
  Vault, Grafana, New Relic, Sentry, Linear, Notion, 1Password, npm, RubyGems and the desk), long random strings, and
  the value behind a key such as `password`, `token` or `api_key` and behind `AccountKey=`. A word that only describes
  the value (`password: required`, `token: expired`) stays. The token formats were compared with the public rules of
  [gitleaks](https://github.com/gitleaks/gitleaks) (`config/gitleaks.toml`, MIT licence). The desk does not run
  gitleaks and is no secret scanner: a token in a format that is not listed is hidden only when it looks random.
- IBAN: the check digits must be right.
- Card number: 13 to 19 digits with the prefix of a card issuer and a valid Luhn sum.
- E-mail and phone: an address shape; a number written the way phone numbers are written.

Under `standard`, names, quoted text, dates, order numbers, ids, IP addresses, ports, versions, hashes, timestamps and
paths stay readable.

## Which profile counts

- An error: the project of its error source.
- A ticket and everything on it: the project of the ticket.
- A mirrored GitHub issue: the project of its ticket. Labels choose that project when the ticket is made, and every
  later refresh uses the project the ticket is in at that time, also after a move to a stricter one.
- A telemetry answer: the project of the error source.
- A text of an admin that the desk quotes in a comment or a notice (the note and labels of a release rule and the status
  such a rule closes into, the name of an error source, the environment of a release notice): the project of the ticket.
  What the profile would hide is hidden in the quote; the setting keeps it.
- The field names a version address answers with when the version field is missing: the project of the environment. Only
  names its profile leaves untouched are kept and shown; the rest count as "more".
- A saved board view: the strictest profile among the projects it covers (`off` < `standard` < `healthcare-de`).
- Anything for a repository or a pull request as a whole: the strictest profile of all projects that list the
  repository. Of a pull request the desk keeps the title and the names of the failed checks, cleaned with that profile
  before they are stored. Each time they are shown or sent, the profile of the ticket's project cleans them once more.
  When a project that lists the repository gets a stricter profile, or a stricter project joins it, the kept ones are
  cleaned again. Words searched on GitHub are sent to a repository only when that profile accepts them.

When no project can be told, the strictest profile applies.

A collector learns the profile of its project from the answer to its heartbeat and applies it before it sends
anything. It reads nothing before the first accepted heartbeat. The desk applies the profile again on arrival.

## Moving a ticket

A ticket can change its project, one at a time or with [the tickets that belong
there](github.md#split-a-repository-that-one-project-has) on the Repositories page. When the new project has a
**stricter** profile, the desk cleans in the same step what it took from GitHub:

| Stored text | What the move does |
| --- | --- |
| Title of a mirrored issue that no person changed | Cleaned again with the new profile; search no longer finds what was hidden |
| GitHub labels | Cleaned again |
| Title of a fix pull request kept with a lesson | Kept only when the new profile allows it |
| Title and names of failed checks of a pull request the ticket links | Cleaned again with the new profile |
| Earlier titles from GitHub in the history | Hidden when the history is shown. The history can only be added to, so the stored entries keep the text |

Everything else stays as it is: titles, summaries, other fields, comments and attachments that people wrote; what came
from error reports or the AI agent (title, summary, evidence, error events, analysis); comments the desk wrote; the
GitHub login of the issue's author. Before such a move the web asks on the page and says that texts from GitHub are
cleaned for good. The list of a bulk move also says that what people wrote stays. A move to a weaker or equal profile
rewrites nothing. From the next read of GitHub on, the profile of the new project applies.

## Changing the profile

A profile that hides less than the one the project has (`healthcare-de` → `standard` → `off`) needs a yes, whoever
sends it:

| Who | The yes |
|---|---|
| **Privacy** page | It asks before it saves. |
| REST | `"weakenPrivacy": true` in the `PATCH` body. Without it the answer is 409 `privacy_weaker` with `from` and `to`. |
| MCP | `weakenPrivacy: true` on `update_project`, after the person agreed. Without it the refusal is `privacy_weaker`. |
| Project file | `--weaken-privacy` ([project file](project-file.md#privacy)). |

A stronger profile, the same profile and the profile of a new project need no yes.

A new profile applies to new data only. What is already stored stays as it is, so moving a project to a stricter profile
does not clean old records; titles and check names of [pull requests](#which-profile-counts) are the exception. A running
collector follows the change with its next heartbeat. Every change is written to the desk's log with the project, the old
and the new profile and the person.

A change of profile never splits tickets: errors are grouped by a fingerprint that is always built from the text as the
`healthcare-de` rules leave it, whatever the project uses. The same is true for the template stored with the
fingerprint.

## What goes to the AI model

The [AI agent](agent.md) is optional. It gets the name, description and area labels of the ticket's project,
facts about one ticket (service, error code, exception class, operation, environments, counts, times, own-code stack
frames as `path:line`), the keys and titles of related tickets of the same project, and earlier lessons of that
project. Under `healthcare-de` the [names](#names-of-things-under-healthcare-de) come in fixed forms only, and the
titles of related tickets are built from those facts. On top of that:

| | `standard` | `healthcare-de` | `off` |
|---|---|---|---|
| Error message | In its stored `standard` form | Never | In its stored `off` form |
| Project name and description | Cleaned as error text | Cleaned as error text | Secrets masked |
| Lesson notes and fix pull request titles | Cleaned as error text | Only when they pass the strict check | Secrets masked |
| What the model is told it may write | May quote a message and name a file of a frame; no personal data | No log content, no data values, no code locations | May quote a message and name a file of a frame |

Secrets are masked in everything that goes to the model, under every profile. Hex runs of 32 characters or more and
long random strings are masked there too, so a full commit hash inside a message reaches the model as `<secret>`.

The description of a project is written by an admin and is not checked when it is saved. What the profile cannot
recognise in it (a bare name, for one) reaches the model, so write no personal data there.

The model's answer is cleaned by the ticket's profile before it is stored.

## What the profiles cannot do

- They recognise shapes, not meaning. A bare name ("Miller could not save") can pass, also under `healthcare-de`, and so
  can personal data written in an unusual way or in another script.
- Attachments are never looked into. A screenshot with a name on it is stored as it is; the confirmation of
  `healthcare-de` is a promise by the person who uploads.
- A secret is recognised by its shape or by the word in front of it (see "How things are recognised"). One that has
  neither, such as a short password inside a sentence, is stored and shown under every profile.
- What an AI client reads over MCP may reach the provider of its model. The desk controls only its own AI agent.

The structured payload of a `collector` error source (`settings.payload: structured`) is a separate choice per source
and works with every profile.
