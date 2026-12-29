# Design

Every change in `web/` reads this page. It holds what a builder must know to decide. What a page does step by step is
checked by its specs, which are named here.

## Principles

The desk is a work tool that people look at all day next to an editor and a terminal. Most of the work reaches it over
MCP, so a page is for a look and a decision.

1. **Put what needs a person first.** A page says how things stand in one sentence, then leads on.
2. **Change a thing where it is read.** A word in a sentence is the control; there is no block of controls.
3. **One place answers.** Whatever was done is said in the bar, with "Undo" where one step back is allowed. The desk
   asks only where something else changes or cannot be taken back.
4. **Nothing is lost and nothing is silent.** Typed text stays. What somebody else changed is shown, never overwritten
   without a word.
5. **Nothing moves under the pointer.** News from others waits behind a line that shows them.
6. **The address holds what the page shows**, so a filtered page can be reloaded and sent.
7. **One rule in one place.** Where a ticket stands comes from `next-step-model.ts`, what happened from
   `change-model.ts`, general words from `say.ts`. A component draws what a `*-model.ts` says.
8. **Everybody can use it.** Contrast is computed, everything works with the keyboard, a touch screen has targets of
   44 px, and a phone has every function.

Words follow Voice, looks follow Tokens.

Shapes are large, round and calm. One typeface writes words, one writes code. Every colour comes from one accent per
installation, light and dark. The neutrals carry a breath of it, and the panel is its deep tone in both themes.
`/ui` (development only) shows every part in every state.

## Tokens

All colours, sizes, weights, radii, shadows, layers and durations are in `web/src/theme/tokens.css`. A token name says
the role, never the colour. Each colour is one declaration with `light-dark()`; `color-scheme` picks the side.

| Group | Tokens | Use |
|---|---|---|
| Surfaces | `surface-page`, `-sunken`, `surface`, `-raised`, `-active`, `-selected` | page; fields, wells, hovered entries; cards and what floats; pressed and soft buttons; chosen |
| Text | `ink-strong`, `ink`, `ink-quiet`, `ink-disabled` | titles and keys, body, hints, disabled only |
| Lines | `line`, `line-control` | separators; the edge of fields, checkboxes and radio buttons (3:1) |
| Panel | `deep`, `-sunken`, `-lift`, `-line`, `-quiet`, `-word`, `-paper`, `-ink`, `-on`, `-danger`, `-warning`, `-success` | the ground, wells and hover, quiet edge and text, the underline of a word, the filled button and its text, white text, the 3 marks |
| Accent | `accent-solid` (`-hover`, `-active`), `-on`, `-ink`, `-tint`, `-line`, `-focus` | main action, links, the current place, selection, focus |
| State | `danger`, `warning`, `success`, each `-tint` and `-ink`; `danger-line`, `-solid` (`-hover`), `-on`; `success-solid`, `-on` | meaning only |

**Accent.** `deriveAccent` (`web/src/theme/accent.ts`) turns the one stored hex colour into the accent tokens of both
modes; `deriveNeutrals` (`neutrals.ts`) tones the neutrals and the panel with its hue, never with more chroma than it
has, so a grey accent gives grey neutrals. Each tone moves in lightness until what stands on it holds: text 4.5:1,
lines, marks and focus 3:1, for any accent. `applyAccent` sets both once the installation is loaded. `tokens.css` holds
the result for the default `#0b7285`. The state colours and the 3 marks of the panel never change. The accent is never a
state. **Settings**, **Name and accent** shows the result as 2 small desks and says where a colour was changed to stay
readable; the 9 colours it offers are in `swatches.ts`. A status colour is data: `StatusDot` shows it through
`readableMark`, always beside the status name.

**Theme.** `system` (default), `light` or `dark`, kept in the browser (`desk.theme`). `web/public/theme-boot.js`
applies it before the first paint, `theme.ts` changes it. Foreign documents (HTML files) stay on `foreign-paper`. The
panel is deep in both themes: put `data-tone="deep"` and `bg-deep` on it, and words, text buttons, waiting lines and
the focus ring follow (`on-deep:`). A menu opened from there stands on the raised surface of the page.

**Type.** Schibsted Grotesk for everything; Spline Sans Mono for keys, fingerprints, versions, paths, codes, stack
traces and lines to copy. Both are served by the desk. Weights: `font-normal` 420, `-medium` 550, `-semibold` 650,
`-bold` 700. Figures are proportional; only a column or counter of whole numbers takes `tabular-nums`.

| Size | px | For |
|---|---|---|
| `text-2xs`, `-xs` | 12, 13 | pills and key hints; the hint of a menu entry |
| `text-sm`, `-base`, `-md` | 14, 15, 16 | tables and notes; the body; a lead in a part |
| `text-lg`, `-xl`, `-2xl` | 17.5, 19, 23 | a row title; the quiet sentence of the panel; the heading of a part and dialog |
| `text-say`, `-say-ticket`, `-say-phone` | 26-34, 23-30, 23 | what the panel says; a ticket title there; the panel on a phone |
| `text-door`, `-door-ask`, `-door-more` | 31-86, 27-52, 18-23 | the pages before the desk; on a phone `-door-phone` and `-door-ask-phone` follow the width, so no word breaks |

**Space, shape, motion.** A 4 px grid. `h-control` 40 px, `h-control-compact` 34 px, `h-row` 37 px (a menu entry),
`target` 44 px on a coarse pointer. `rounded-check` 3, `-mark` 6 (levels, badges), `-entry` 10 (menu entry),
`-control` 14 (fields, lines to copy), `-surface` 18 (rows, menus, cards), `-sheet` 24 (dialogs); `rounded-full` for
buttons, faces and pills. Shadows only on what floats (`shadow-float`, `-dialog`, `-drag`, `-lift`). Layers:
`z-sticky`, `z-overlay`, `z-popover`, `z-bar`. Motion says that something opens, is done or is waited for, and none
runs with reduced motion.

## Parts

Use a part before writing another. A new one stands in `web/src/ui/`, or in `web/src/components/` when it knows about
tickets; it gets its states at `/ui` and a case in `web/__tests__/parts.browser.test.tsx`.

| Part | For |
|---|---|
| `Button` | see Buttons |
| `Word` | a word of a sentence that is also a control: it says the value and opens the choices; a screen reader hears "‹word›, change ‹what›" |
| `DropdownMenu`, `Popover`, `Dialog` | what floats; a menu entry may carry a hint, a count and a check mark, a group a label, and `Under` is a menu inside a menu (in place on a phone) |
| `Field`, `Input`, `Textarea`, `Select`, `Checkbox`, `RadioGroup`, `SegmentedControl` | typing and choosing; a textarea grows with its text; `large` chooses what the whole page is about; `Field hideLabel` for a control the sentence names |
| `Tick`, `Options`, `SaveBar` | a checkbox with hint; answers with their consequence; the bar that stands only while something changed |
| `Rows`, `Row`, `Heading`, `Fold` | a list, one thing in it (keyboard focus rings it), a heading with its action, something rare behind its name |
| `Kbd`, `CopyBlock`, `ScriptLines`, `CopyScript` | a key; lines to copy (ringed when secret); `CopyScript` has 1 button and selects the lines when the browser refuses |
| `Hint`, `Alert`, `Awaits`, `Spinner`, `Skeleton`, `Wait` | one line that explains, warns or refuses; what the page waits for |
| `Face`, `Faces`, `When` | initials ("you" in the deep tone, the desk quiet); how long ago, with the exact time as title |
| `Level` | S1 to S4, its meaning as title |

**Rows.** A `Row` has, in this order: the grip where the list can be ordered, the level, the title as the link of the
whole row, its sentences, a quiet line, and the actions at the right. Actions without a fill (`ghost`) stay quiet until
somebody goes to the row (`theme.spec.ts` keeps 3:1); on a phone words keep a soft fill and icons are at full
strength, and words move under the text. A title that is a link is cut after 3 lines, another stands whole.

### Buttons

| Variant | For |
|---|---|
| `default` | the main action; at most 1 in view |
| `outline` | a further action: soft grey, no edge |
| `ghost` | actions inside rows, menus and toolbars |
| `destructive` | removes or switches off: tint and edge, always with its own word and icon |
| `destructive-solid` | the confirm button of a dialog, nowhere else |
| `text` | an action inside text, written as a link |
| `deep`, `deep-outline` | the main and a further action on the panel |

All are round. A destructive action differs from the main one without colour (tint against fill), so it stays apart
when the accent is red. A link that looks like a button takes `linkButtonStyle`. A `Button` sends a form only when it
says `type="submit"`, and a form names exactly one (`__tests__/web/forms.spec.ts`).

### The bar

The bar is `web/src/bar.ts`, drawn by `AnswerBar` (`__tests__/web/bar.spec.ts`).

| Call | Stays |
|---|---|
| `done(text, undo?)` | 5 s, with "Undo" 10 s, longer while the pointer or focus is on it |
| `busy(text)` | until what comes next |
| `failed(text, ...acts)` | until answered or closed |
| `ask(text, ...acts)` | until answered or the reader leaves the page |
| `insist(text, lapse, ...acts)` | until answered; what else is said waits, and closing it or another question runs `lapse` |

What comes next takes its place, but waits behind `insist`. An act marked `escape` is what Escape, the close button and
being replaced stand for, and `inTurn` runs a change after the one on its way. The bar speaks for copying, sign-out,
leaving with unsaved text, every change of a ticket and every save of the settings. After "Remove", "Delete", "Revoke"
or "End it" the focus goes to the next row, else the heading of the list (`focus-after-removal.ts`).

It stands clear of a save bar, the comment box, whatever has `data-foot`, the pill that names new lines and the foot of
an open dialog or side sheet (`measuredDialogFoot`, on every `DialogFooter`), and never covers the field being typed in.

It never takes the focus out of such a field, whatever it asks: the question is read out and typing goes on. The next
Tab goes to the question itself, which shows a ring; letters, space and Enter do nothing there. A second Tab goes to its
first answer, Shift+Tab goes back to the field, Escape closes it (`bar-while-typing.browser.test.tsx`). A question that
comes while nobody types puts the focus on its main answer.

A save that would close tickets asks there, on Workflow, Release tracking and Environments alike
(`use-closing-question.ts`). A question belongs to the values it was asked about: it leaves when they change, are
discarded or are saved by somebody else, and a late yes asks again (`useQuestionAbout`).

## Voice

1. One fact per sentence, at most 9 words.
2. Digits for every number.
3. Only what is special. No default, no "not set".
4. Never what the button beside it already says.
5. One word for one thing: error, unassigned, fix, live, silent. "AI client" is the program somebody connects; "Bob's
   AI" is who did something through it; "the AI agent" is the desk's own.
6. Missing data never reads like good news.
7. They/them for a person. No em dashes. No exclamation marks.
8. Beside a "Try again" button the reason does not say "Try again" too (`besideTryAgain` in `say.ts`; the bar does it
   for its own button).

Also one word each: "notice", "desk" (not server), "Try again" (never "Retry"), "Allow" and "Deny", "End it" (an AI
client or token), "Make token", "Invite", "Lock out" and "Let in again", "Discard". An environment is written as its
project names it. A text about the desk itself takes the installation name, never a fixed product name.

Numbers, counts, lists, spans and moments come from `web/src/say.ts`, with the time given by the caller.
`__tests__/web/say.spec.ts` holds every text written in `web/src` to these rules and to one word for one thing; an
exception stands there with its reason.

## The frame

Every page of the desk stands in one frame: at the left the **panel** in the deep tone, which says what the page has to
tell and leads everywhere else; beside it the page (`main`). The layout route (`AppShell`) stays mounted between pages;
a page never draws the navigation. Only the pages before the desk stand outside it (`shell.browser.test.tsx`,
`access.browser.test.tsx`).

| Window | Frame |
|---|---|
| from 1241 px (`wide`) | panel 30%, at least 390 px; both halves scroll on their own |
| 981 to 1240 px (`desk`) | panel 35%, at least 350 px |
| up to 980 px | the panel on top, the page scrolls as one |
| up to 760 px (`tablet`) | the phone: places in a row of their own, "New ticket" as an icon |

The board puts its panel across the top as a band and fills the rest of the window.

The panel holds, from the top: "Skip to the page" (first stop of Tab), mark and name (to Today), the places **Today**,
**Board**, **Archive** and **Settings** (admins) with the current one marked, the notices and the account, the words of
the page, and at the foot "Find ⌘K" ("Ctrl K" off Apple) beside "New ticket" (icons at the top on a phone and where a
page has its own foot). A page puts its words there with `<Panel>` (`components/panel.tsx`, parts in `ui/voice.tsx`).
Until it has them, waiting lines stand there.

| Part | For |
|---|---|
| `Say` | the one `h1` of the page, at most 2 short sentences |
| `Sub` | what belongs to it, quieter |
| `Lines`, `Line` | short sentences that open something; the pressed one stands on paper |
| `Warn` | something is wrong with the desk or with what the page shows, ruled off, with a triangle; what can appear later stands in `Warnings`, so a screen reader says it once |
| `Scope` | the project as a word that opens the choices |

- **Project.** `Scope` stands on Today, Board and Archive ("All projects" or one; a field from 8 projects on, `p` opens
  it; nothing with 1 project). The address comes first (`?project=SHOP` or `all`), else the last choice of this browser.
  A key in small letters works; one nobody knows shows all projects and says so (`project-scope-model.spec.ts`). Where
  every row is of the chosen project, rows do not name it.
- **Notices** (the bell, with the number of unread ones): unread first, each with who did what and how long ago. "Bob's
  AI" is what came through a client; "The desk" is what the desk did (`notifications-model.spec.ts`).
- **Account**: name, "Admin", theme, "Connect an AI client", "Keyboard shortcuts", "Sign out" and the version.
- **Dead ends** (`DeadEnd`): the panel says what happened and one way out, also for an address the open app cannot
  read (`address.ts`); one typed by hand with a broken `%` gets the server's plain answer. A page that breaks leaves
  the frame and offers "Load it again", also when a newer desk has no script of an older one. Settings pages and the
  first steps load their script when first shown (`built-desk.paint.ts`).
- **Failures** never show a status code. A gateway answer, or a read with nothing for 20 s, means the desk does not
  answer. An open page keeps what it shows and says "As of 23:23. The desk does not answer." in the panel; a page that
  never loaded says what could not be loaded, why, and "Try again" (`LoadFailure`). Before the first answer, grey lines
  stand at once; after 5 s the panel says so and tries every 5 s, with the desk's name of the last visit.
- **Session ended**: only the notice says so, "You are signed out. What you typed is still here." with "Sign in again";
  a change that could not be sent opens a dialog; once the session is back, what said so goes, and a count that
  failed is made again.
- **Titles.** The tab names page and installation. The browser bar and the favicon have the colour of the panel.
- **Focus and place.** After a change of page the heading has the focus unless the page took it. A page opens at its
  top; Today and Archive come back as they were left, and the way back from a ticket brings the board back with its
  folds and scroll places. Menus and dialogs close with Escape and give the focus back. Where the control that had the
  focus goes away, the focus goes near: the next row, the first new entry, else the heading; after "Undo" on a ticket
  the status word. A group heading of the board gets no ring after the pointer.

### Shortcuts

`g` `h`, `g` `b`, `g` `a` go to Today, the board and the archive; `j` `k` walk rows, on a ticket those of the list it
was opened from; `y` copies a ticket's prompt; `c` new ticket; `/` Find; `p` project (left out with 1 project); `?` the
list. They do nothing while typing, with a dialog, menu or question open, with Ctrl, Alt or Command, or on the number
pad; a tick in the list switches them off. A new one goes into `SHORTCUTS` (`shortcuts-model.ts`), which also writes the
list. ⌘K or Ctrl K opens Find everywhere, also while typing and over a dialog, with single keys off.

## Pages, in the order somebody meets them

### Before the desk

Sign in, allow an AI client and "signed in again" are whole pages in the deep tone (`Door`): mark and name, one large
sentence, one thing to do, at most 1 quiet line at the foot. A failed page or a silent desk looks the same, and an
answer takes the focus. The pages the server renders itself look alike, in the default accent. Sign in is one sentence
whose word is the button; it names the goal or why it was refused (`login-model.spec.ts`). Allowing shows who asks,
the name the client gave, always in quotes and cleaned (`client-names.ts`), the whole address, what it may do and how
long; Allow and Deny look alike and neither is chosen; a website gets a warning (`authorize.browser.test.tsx`).

### First steps

On a desk with no error and no ticket, an admin's Today holds 4 steps instead: a project, a program, its first error, an
AI client. Which comes next is read from `GET /api/setup`, never from a stored flag, every 2 seconds. It stays until the
admin leaves it or puts it away (asked: "Close this for every admin?"), and what is still missing stays above Today's
lists as "Still to add". Everybody else reads whom to ask (`first-run.browser.test.tsx`, `first-run.paint.ts`).

### Today

`/today` is where the desk opens. The panel says one headline: the open S1 with the most errors in 24 hours; else the
sources that take in nothing; else how many S1 are open; else how many errors of the last 24 hours have no severity, or
"No S1 errors in 24 hours." once a source has reported; else that the desk does not know. Below it one line per pile
(yours, to review, unassigned, with others, on the way), each left out at 0, and what changed since the last visit. The
overview shows "Needs a person" (questions for the reader, then S1 nobody has, then what needs a review), "Since
yesterday", "Your tickets" and, with several projects, "Projects". Long lists stop after 6 rows. The pile and the news are in the address (`show=`). A row has 1 button (review on GitHub,
copy the prompt of `prompt-model.ts`, or "Answer" for a question) and a menu; what the reader did counts at once and is
never news. A page nobody touched for 5 minutes is not a visit, so it does not move "since yesterday"
(`today.browser.test.tsx`, `today-model.spec.ts`).

**The next step** (`next-step-model.ts`) says for every ticket whose turn it is, what comes next, the same in 2 or 3
words for a card, a tone and whether a list may leave it out. The first rule that fits counts: grouped, muted,
finished, asked by an AI client, fix gone, some of the fixes, moved by hand, on the way, pull request, in review,
blocked, came back, unassigned, not started (`next-step-model.spec.ts`). Every place that says where a ticket stands
takes it from there. A question is said on a ticket that is not finished, muted or grouped, and the turn is the person
asked. **Changes** are said by `change-model.ts` ("took the ticket"; "You", "Bob", "Bob's AI", "The desk", "GitHub").

### Ticket

The page tells the story of a ticket: at the left (the panel) what it is, who has it and what comes next; at the right
what happened, oldest first, ending with which version runs where. `story-model.ts`, `now-model.ts` and
`ticket-panel-model.ts` say it (`ticket-story.browser.test.tsx`, `story-model.spec.ts`).

- **Panel**: the way back to the list it was opened from, the key (a press copies it) and "3 of 23"; the headline; facts
  only when there is something to say (status, severity, priority, people, errors, part of, blocked by); the next step;
  "Copy prompt", the one button that fits the step (review the pull request, take it, unmute, archive, bring back) and
  the menu. A question stands in place of the next step, with "Answer" as the strong button.
- **Story**: the first error with its own code frames, what was filed, AI guess, comments, questions and answers, files,
  pull requests, releases, what changed (quiet). A move by the desk stands beside what caused it. Errors per day are a
  chart of 14 days with a table for screen readers. Over 13 lines the middle folds; over 8, "Everything" offers who
  wrote. What is on screen stays; new lines come at the end. "New since yesterday" marks the last visit. A pill that
  leads to new lines leaves once the newest has been on screen or lies above the reader (`use-seen.ts`). The line at
  the top of the window stays where it is when lines arrive or a guess shrinks, also without scroll anchoring, never
  while the reader scrolls or types (`reading-place.tsx`, `ticket-walk-again.browser.test.tsx`).
- **Now**: for each environment, the closing one first, its version, whether it has the fix and the errors of the
  running version; errors elsewhere as "Not followed". Without environments it says that a merged fix closes the ticket
  (`now-model.spec.ts`).
- **Changes**: words in the panel open choices with only what is allowed, the menu holds each entry only where it works,
  and linking uses the field and rows of Find (`find-sheet.tsx`), on a phone with its question above the field. A
  change shows at once, "Saving" after 400 ms; a refused one goes back and says why; somebody else first shows the
  newer value and who was faster: whoever last changed that field, "Your AI" for the reader's own AI client, nobody
  for the reader's own change by hand. Questions only where something else changes: a move to another project, never
  release on a waiting ticket, a run of the AI agent, removing a file (`ticket-actions.browser.test.tsx`).
- **Comment box** at the foot, always in view; Ctrl or ⌘ with Enter sends. A draft per ticket and person survives
  reload, leaving, ended session and refusal; signing out asks while text is unsent. A text refused for what it says (a
  secret, patient data) is never written into the browser's store. With an open question for the reader there are 2
  buttons, "Comment" and "Answer"; a comment never becomes an answer by itself (`questions.browser.test.tsx`,
  `typing-kept.browser.test.tsx`).
- **Files**: the paperclip, a drop anywhere or paste; size, number and kind are checked at once, each file has its own
  line, and the bar only counts. A project with patient data asks before files go up; left unanswered, they stay as
  lines whose "Try again" asks again. A removed file gives the focus to the next one, else the paperclip. A desk
  without a file store has no paperclip (`files-people.browser.test.tsx`).
- **Below the story**: folded lists of linked tickets and "Details". Somebody locked out keeps name and face everywhere
  and is offered only where already chosen. What fails to load says so in its place with "Try again".

### New ticket

A dialog of 600 px (the whole window on a phone): a deep head with type and project as words and the title, the
questions of `GET /api/ticket-templates` (the web holds no list of them), "More", and a foot with "Unassigned, no
severity." and "File ticket". Escape asks nothing: 1 draft per person stays until it is filed or the person signs out.
Mistakes stand at their fields. A filed ticket opens and the bar says so (`new-ticket-dialog.browser.test.tsx`,
`new-ticket-model.spec.ts`).

### Board

- **The band is the filter**: one sentence whose words are the choices ("12 of 46 tickets at S2, with you, only
  errors."), the order as a word too, "Filter" for saved views and more choices, "Keep view" and "Show all". The whole
  filter is in the address (`board-filter-model.ts`, `board-views-model.ts`); a choice that would show nothing is left
  out.
- **More than 2,000 tickets**: the board holds the 2,000 changed last. A filter asks the desk for what fits, the menu
  offers what exists by the desk's word, and Find does the same; "new", "failing" and "blocked" are looked for in the
  2,000 only, and the band says so (`board-server-model.ts`, `board-beyond.browser.test.tsx`).
- **Groups**: Waiting, In work, On the way, Done, their statuses in workflow order. A status shows 10 cards (4 when its
  group is busy and on a phone), then 50 more. From 1200 px the 4 stand beside each other and scroll on their own, below
  they scroll sideways, on a phone they stack.
- **A card** is one link: headline (3 lines), level, key, errors in 24 h, the short next step, faces; "Move" on its
  lower edge, under the pointer or with keyboard focus, over nothing one can press. Dragging frames the allowed
  statuses; "Move" does the same for keyboard and touch. A card moves once the
  desk answered; the bar says so with "Undo" (`board.browser.test.tsx`, `board-page.browser.test.tsx`).

### Find

One field for everything (`find.tsx`, answers in `find-model.ts`), a combobox over a listbox: arrows move, Enter opens,
the focus stays. It offers examples when empty; words are all needed and may become filters ("unassigned S1 errors").
It lists tickets, views, pages, ignore rules and actions, then what the server finds, and nothing moves when it arrives.
The texts of GitHub issues are searched only on a click (`find.browser.test.tsx`, `find-model.spec.ts`).

### Archive

The panel says how many tickets are archived, of which kind. The closed tickets still on the board come first, each
with "Archive", and "Archive all" for up to 200; then "Archived", each with "Bring back". Both lists show 20 and then
more; a field from 9 on. The page asks for these two lists, never for the board's
(`archive-model.ts`, `archive.browser.test.tsx`).

### Connect an AI client

`/connect`, "Your AI clients" in the settings. The panel says who acts as the reader and what a client may do. The page
has one thing to do: choose the client, copy its lines (`client-lines.ts`, a test keeps [the guide](mcp.md) equal to
them), and it waits and says who connected. "Use a token" shows a new token once; leaving before it is copied asks.
"Connected" lists clients and tokens with their last use and end, and "End it"; a name the desk does not know stands in
quotes (`connect.browser.test.tsx`).

### Settings

An index at the foot of the panel holds "This desk" (Projects, Name and accent, Workflow, Release tracking, Model and
limit, People, Your AI clients) and the chosen project with its pages; on a phone 2 selects. One setting has one place.
The panel says the state of the page in 1 or 2 sentences, never its name, and warns only when something needs doing.
Forms stay 640 px wide, lists up to 824 px (`settings-frame.browser.test.tsx`).

- **One page, one save.** One switch or choice saves at once, with "Undo". What belongs together is saved as one:
  `SaveBar` stands only while something changed, with "Discard". Leaving with changes asks (`useUnsaved`).
- **Somebody else first**: "Farah saved this first." with "Save mine" and "Take theirs". "Undo" and "Try again" never
  overwrite what somebody chose since. A form stays while something is typed in it, and leads on only while it is still
  there (`useStillHere`).
- **Refused**: the reason stands under its field and the first gets the focus; what fits no field goes to the bar, or
  beside the button where something new is made.
- **Adding** asks only what cannot be suggested; the rest has a sensible value that one sentence names.
- **State** is a sentence, never a code.

Build a page from these:

| Part | For |
|---|---|
| `SettingsPage` | the panel (`say`, `sub`, `warnings`, `warn`), heading with its action, tab title; `wide` for a list; `title`, `note` and `back` for one thing |
| `SettingsWait`, `SettingsFailed` | grey lines; "‹Page› could not be loaded." with why and "Try again" |
| `ProjectPage` | loads the project of the address, hands `stale`, `reload` and `adopt`, says when it is gone |
| `useSettingsData` | what a page reads, and `stale` while the rows stay |
| `useSettingsForm` with `SaveBar` | typed `values`, `errors` and `theirs` per field; `save` answers `saved`, `stale`, `refused`, `failed` or `held`; no "Undo" where the old values cannot be saved again |
| `changeAtOnce` | one switch or choice: `done`, `stale`, `failed` or `held` |

The words of a save are in `settings-save-model.ts` ("Web pages saved.", from 3 fields "Saved."). A list is `Rows` with
a `RowMenu` for what is rare or removes; an entry that asks runs after the menu closed (`useAfterClose`). A sentence
with blanks, to add something, is `Blanks`. One thing of a list keeps the route and names it in the query
(`?environment=staging`, `?add=1`). A list whose order counts (statuses, rules, environments) uses `useListOrder`: the
handle drags with mouse or finger and takes the arrow keys, and the new place is read out.

- **Error sources**: one address with 3 views, the list, `?add` and `?source=`. A row says its health in 1 sentence and
  has the button that helps now. A new token stays inside the lines to copy until "I have stored it" and is never in an
  address or storage. The web decides nothing by the name of a kind, only by its traits and field names
  (`error-sources.browser.test.tsx`).
- **Repositories**: a row per repository, its sentence of choices, when it was read or what is wrong and what to do.
  Nothing moves before the list of what moves was seen.
- **Environments**: rows in the order of the way to production; only one closes tickets. A version that cannot be read
  says why. Without a GitHub App nothing promises that tickets move (`environments-model.spec.ts`).
- **Privacy** shows 1 error as stored under the chosen profile, hidden and readable parts marked and said; a weaker
  profile asks first, on every way to it.
- **Ignore rules**: a new one counts by itself what it would have dropped, and can only be made once counted.
- **Workflow**: the statuses of all projects, saved as one. The panel says the effect of unsaved changes with numbers
  of tickets; a choice that would break a rule is not made, and says why at that status. Deleting asks where the
  tickets go (`workflow-closing.browser.test.tsx`, `settings-workflow.browser.test.tsx`).
- **Release tracking**: exceptions as sentences in the order they are tried; a preview that saves nothing names what
  would close, and saving asks first (`settings-tracking.browser.test.tsx`).
- **People**: rows with what is special only; role, GitHub links and locking out are in the ⋯ menu; a role and a lock
  ask first. An invitation is a sentence with blanks. Inviting somebody who has been here changes nothing about them
  and says they are here; only the role an admin confirmed is set.
- **AI agent** and **Model and limit** say why no run can start and who can change that.

## Do and don't

- Do tell a state or severity with words or an icon as well as colour.
- Do give every new text and surface combination a row in `__tests__/web/theme.spec.ts`. `contrast`, `theme` and
  `access` browser specs check both modes and focus, `built-desk.paint.ts` targets, widths and requests.
- Do give every new page a case in `web/__tests__/every-page.browser.test.tsx`, which fails while a route is missing
  (axe and sideways scroll, with `axe-checks.ts`).
- Don't write a colour or palette class outside `web/src/theme/`; `task lint:colors` refuses it.
- Don't dim text with opacity; use `ink-quiet`. Only disabled controls are faded.
- Don't put a card inside a card, a badge on every value or capitals with wide spacing as labels.
- Don't use gradients or glows. The one fade lies under a bar that stays at the foot (`SaveBar`).
- Don't load anything from another host.
