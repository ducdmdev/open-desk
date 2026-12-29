# GitHub

The desk reads GitHub through one GitHub App: issues, pull requests with their checks, reviews and files, and the
comparison of a fix with a release tag. It writes nothing to GitHub and clones no code. One desk can read repositories
of several accounts and organisations. Which repositories it reads is set per project.

Not tried: everything on github.com itself. The desk is tested against a stand-in for the GitHub API, so names of
GitHub pages and permissions below come from its documentation.

## Sign-in

People sign in to the desk with their GitHub account, so an installed desk needs a client id and a client secret before
it starts. Either kind of app gives them:

- An *OAuth app*, when the desk need not read repositories: *Developer settings › OAuth Apps › New OAuth App*.
  Homepage URL: the address of the desk. Authorization callback URL:
  `<address of the desk>/api/auth/github/callback`, for example `https://desk.example.com/api/auth/github/callback`.
  Then *Generate a new client secret*.
- A *GitHub App*, for sign-in and for reading repositories: create it as below, enter the same address as its
  *Callback URL*, and take the client id and a new client secret from its page.

`deploy/setup.sh` asks for both and prints the callback URL of your address. The first admin is the login you name there;
everyone else is invited under **Settings**, **People**. Letting every member of an organisation sign in
(`DESK_GITHUB_ALLOW_MODE=org-or-list`, `DESK_GITHUB_ORG`) needs a GitHub App with the organisation permission
*Members: Read-only*, installed on that organisation.

## Create the app

1. On GitHub, in the settings of the account or organisation that owns the app: *Developer settings › GitHub Apps ›
   New GitHub App*.
2. Give it a name and a homepage URL (the address of your desk will do).
3. Under *Webhook*, clear *Active*. The desk reads on a timer and needs no webhook.
4. Under *Repository permissions*, set exactly these to *Read-only*:

   | Permission | What the desk reads with it |
   | --- | --- |
   | Metadata | that the repository exists (GitHub selects it for every app) |
   | Issues | the issues it mirrors, their state, and the search in their text |
   | Pull requests | pull requests, their reviews, changed files and the issues they close |
   | Contents | the comparison of a merged fix with a release tag |
   | Checks | check runs |
   | Commit statuses | commit statuses |

   Reading repositories needs no organisation or account permission (sign-in for a whole organisation does, above).
5. Under *Where can this GitHub App be installed?*: if the desk reads repositories of more than one account or
   organisation, choose "Any account", because a private app can only be installed on its owner. Strangers can then
   install it too, but they gain nothing: the desk reads only repositories that a project lists.
6. Create the app, note its *App ID* and generate a *private key*.
7. Install the app (its *Install App* page) on every owner whose repositories a project lists, for all repositories or
   for the ones you pick.

## Configure the desk

In `.env` (`deploy/.env` in an installation):

<!-- example: github-env -->
```sh
GITHUB_APP_ID=<App ID>
GITHUB_APP_PRIVATE_KEY=<the private key file on one line, each line break written as \n>
GITHUB_API_BASE_URL=https://api.github.com
```

There is no installation id to set: the desk asks GitHub for the installation of each repository. Without the two app
keys the desk reads nothing from GitHub; with only one of them it does not start. `DESK_ISSUE_SYNC_INTERVAL` sets how
often it reads.

## Choose the repositories

An admin adds them on the **Repositories** page of a project with **Add repository**, as `owner/name`. The first words of
each repository say which of its issues become tickets of the project, and open the 3 choices. A change applies to the
next pass, without a restart, and **Undo** takes it back.

| Choice on the page | `issues` | Which issues become tickets of the project |
| --- | --- | --- |
| **Every issue** | `all` | Every issue, unless a label sends it to another project. One project per repository. |
| **Issues with a label** | `labelled` | Issues with one of the project's issue labels. |
| **No issue** | `off` | None. The repository is there for pull requests, checks, fixes and environments. |

A repository that leaves a project keeps its tickets. When no project lists it any more, the desk reads nothing for it.
It can join another project later; its tickets do not move by themselves. A repository that a release environment uses
cannot be removed before the environment. A project without repositories works fully, without pull requests, checks and
mirrored issues.

## Several projects in one repository

Two products that live in one repository can be two projects. Both list the repository, and labels say where an issue
goes.

1. On the **Repositories** page of each project, add the repository. One project can take **Every issue**; the others
   take **Issues with a label** or **No issue**. A repository that another project already takes completely starts with
   **Issues with a label**.
2. Give each labelled project its issue labels on the same page, under the repositories. A label belongs to one project
   of the desk. The comparison ignores upper and lower case. These labels are not the area labels of the AI agent.

The desk then decides for each new issue:

1. Of the projects that list the repository with **Issues with a label** or **Every issue** and hold one of its labels,
   one takes it. If several do, the first project key in alphabetical order wins.
2. If none does, the project with **Every issue** takes it.
3. If there is none, the issue is not imported. It never goes to the default project by accident.

What this means in practice:

- The choice is made once, when the ticket is made. A later change of labels or settings moves no ticket.
- An issue that was not imported is imported when it gets a matching label.
- When a change makes the desk take more, the open issues it skipped before come in at the next pass. This is so for
  **No issue** or **Issues with a label** turned into **Every issue**, for a new issue label and for a new project.
  Nobody has to touch the issues on GitHub. Tickets that exist are not changed.
- When no project takes the issues of a repository any more, the desk stops reading them. Its tickets stay and no longer
  follow their issue. The page asks before it saves.
- Pull requests work for every project that lists the repository: a pull request that names a ticket key moves that
  ticket, and each project has its own release environments on the repository. An open pull request that closes an issue
  is linked when the issue is imported, also when the desk read the pull request first.
- The repository is read once in a pass, whatever the number of projects.

Errors and tickets filed by hand are not affected: an error goes to the project of its source.

### Split a repository that one project has

The issues of a repository were imported into one project, say `SHOP`, and some of them belong to `KIOSK`.

1. Make the project `KIOSK` if it does not exist yet.
2. On its **Repositories** page add the repository as **Issues with a label**. `SHOP` keeps **Every issue**.
3. Give `KIOSK` its issue labels on the same page. A project with **Issues with a label** and no label takes no issue;
   the page and the output of a project file say so.
4. On GitHub, make sure the issues of the kiosk carry one of the labels. The desk reads a new label at its next pass.
5. Still on that page, a line under the repositories says how many tickets of other projects belong here now, for example
   *5 tickets of Online shop belong here*. It appears when the page opens and after a save, when tickets match. Open it.
   Nothing has moved yet: the list shows each ticket with its key, status and people and which close on arrival. Its
   last line, such as *1 ticket stays*, names those whose project somebody chose.
6. To take the finished tickets along, choose **With finished tickets** behind the words *Without 2 finished tickets*.
7. Choose **Move** with the number of tickets. When tickets would be closed, the desk asks first and names them. When a
   ticket, a label or a setting changed since the list was made, nothing moves and the page shows the new list.

Over REST: `GET /api/projects/KIOSK/move-matching` is the list, `POST` to the same address with its `digest` (and
`includeFinished`, `closeTickets`) moves. Over MCP: the admin tool `move_matching_tickets`, which previews unless
`mode` is `move`.

The list also answers every ticket concerned, page by page, in `rows` (`total`, `offset`, `limit`, `tickets`): key,
title, project, status, assignees and `outcome`. `moves` and `closes` move, with the new status in `to`; `finished` stays
unless finished tickets go along; `chosen` stays because somebody chose its project, and `chosenBy` says who.
`?offset=` and `?limit=` (10 unless given, at most 200) turn the page, over MCP as arguments of the same names.

### What the move does

- Matching: a ticket made from a GitHub issue, in another project, for which the two rules above name this
  project today, by its stored labels and its repository. Error tickets and tickets filed by hand never match. A ticket
  whose project a person, or an AI client for a person, has chosen stays; the list counts it and says who chose.
- For each ticket the key stays. The history gets an entry under your name. The status follows the environments of the
  new project, as when you change one ticket's project. Relations stay; a grouping across projects ends. What a stricter
  [privacy profile](privacy.md#moving-a-ticket) asks for is done in the same step.
- Each person gets at most one notice for the whole move.
- While it runs, the desk goes on taking errors and the board stays usable; the move works in small batches. A
  ticket that changes so that it no longer matches, between the check and its batch, stays where it is and is named at
  the end. One move runs at a time.

## What the desk keeps

Of a mirrored issue: its title, unless a person changed it, its labels, the login of its author and when it was opened.
A ticket from before the desk kept the opening time gets it when the desk reads its issue again; until then it is
empty (`githubCreatedAt`).

Of a pull request that is open, or that a ticket links:

- its state and head commit, the tickets and issues it names and the issues it closes;
- its title (cut after 200 characters) and the login of its author, also once it is merged or closed;
- the counts of its checks and reviews, and the names of the failed checks: at most 10, each cut after 100
  characters, commit statuses and check runs together, without doubles. Results older than 30 minutes, or that could
  not be read, say `unknown`; `staleSince` is the time of the last good read and `staleReason` the code of the last
  failure.

A merged or closed pull request that no ticket links is not kept. Titles and check names pass the
[privacy profiles](privacy.md#which-profile-counts) before they are stored and again when they are shown. Somebody who
sees only some projects is told about a pull request only when one of their projects lists its repository; a link to any
other one stays as it was typed, without title, author, checks, reviews or state read from GitHub. Such a person also
gets the key of a ticket they cannot see as `(hidden)`, and somebody who was invited **without GitHub links** gets
none of this.

Each pass reads open and draft pull requests first. Merged and closed ones whose title the desk still lacks, such as
right after an update, keep one place in five of the pass.

The API gives them as `title`, `author` (`login`, and `person` when a user of the desk signed in with that login) and
`failing`; [AI clients](mcp.md#tickets) get them for open pull requests. In the history of a ticket and in the
activity, a change about a pull request carries `pull` with its repository, number, title and author.

## What the desk says about a repository

The **Repositories** page shows for each repository when it was read, or what is wrong and what to do. `GET
/api/projects/:key` and the MCP tool `list_projects` (in the [tool set](mcp.md#tool-sets-and-read-only) `workflow`)
answer the same in `repoStates`.

| State | On the page | Meaning | What to do |
| --- | --- | --- | --- |
| `connected` | **Read** 2 min ago | The desk reads it. | Nothing. |
| `not_read_yet` | **Not read yet** | Not read since the desk started. | Wait for the next pass. |
| `app_not_installed` | **Not seen by the GitHub App** | The app is not installed for this repository, or the installation is suspended. | Install it on the owner, or add the repository to the installation. The desk looks again after five minutes. |
| `permission_missing` | **The GitHub App may not read** what is named | GitHub refused a read. `permissions` names what is missing. | Add the permission to the app and accept it for the installation. The desk keeps a token for up to an hour; restart it if the state stays. |
| `rate_limited` | **GitHub lets the desk wait until** a time | GitHub limits the requests of this installation until `until`. | Nothing. |
| `not_found` | **Not found on GitHub** | GitHub does not find the repository. | Check the owner and the name, and which repositories the installation includes. |

The states are kept in memory, so a restart starts again at `not_read_yet`. A problem with one repository or owner stops
nothing else: each installation has its own rate limit, and the desk goes on with the other repositories.

A `503` of GitHub changes no state: the page keeps what it last knew, and the time of the last read says how old that is.
The desk reads again in its next pass. When it reads the issues or pull requests of a repository, a first `503` is a
warning in the log. A second one in a row is an error, written once until a read works again. Both carry the code
`http_503`.

## Locally

`task dev` runs with the app on, against the fake GitHub API, with a throwaway key it writes to `.github-app.local`
(ignored by git). The fake has two installations (`acme/shop` and `acme/kiosk`; `umbrella/portal`) and one owner
without the app (`initech/legacy`). Add them to a project in Settings to see the states. `GET
http://127.0.0.1:3597/__calls` lists the requests it received.
