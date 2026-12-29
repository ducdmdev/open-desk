# The AI agent

The desk can have a model describe each new error on its ticket. The AI agent is optional: it runs only when
`ANTHROPIC_API_KEY` is set, and it calls the Anthropic Messages API.

Not tried: no run was made against the real API. The tests use a stand-in.

## What it does

For one ticket it writes the title, a summary, the suspected root cause, the severity, steps to reproduce, the expected
result, how sure it is and, when one fits, an area label of the project. It adds a comment with its reasons, the tokens
and the cost. It may group the ticket with an earlier one of the same project that it found to be the same failure.
What it wrote is shown on the desk ticket. It writes nothing to GitHub.

The agent never replaces what a person wrote, set or emptied, even while it was already running: its comment names what
it kept and what it would have written, and the ticket shows such a text under their name, as who **corrected the guess**.

A run that writes a new cause takes the fix of the run before with it: the old fix answered the old cause. A fix that a
person wrote, or their AI client, stays. It then stands on its own, not inside the guess.

It works from the error data alone. It has no access to code, repositories, logs or the internet.

## When it runs

A run is queued when an error makes a new ticket, when an error comes back after its ticket was closed, and when
someone asks for it: **Ask the AI agent** in the ⋯ menu of the ticket (**again** when there is an analysis), the MCP
tool `retriage` (in the [tool set](mcp.md#tool-sets-and-read-only) `triage`), or `POST /api/tickets/{key}/retriage`.
Any member may ask.

Before a run starts, the desk says that it costs money and counts towards the daily limit, and what became of the last
run. When no run can start it says why: no key, the agent off for the project, a daily limit used up. While a run waits
or runs, the story says **The AI agent reads it now**, and no second run is added.

No run starts

- without `ANTHROPIC_API_KEY`;
- for a project that has the agent switched off;
- for a ticket that was filed by hand or mirrors a GitHub issue;
- for a ticket grouped under another one, a closed ticket, or one with no occurrence left. A queued run looks again
  right before it starts;
- when no price is known for the chosen model;
- when the stored settings of the agent cannot be read (a row that no longer fits is never replaced by the defaults;
  save the settings again);
- when a daily limit is too low for one analysis with the chosen model, or what was spent today leaves no room for it
  (see "Cost").

A ticket without an analysis says which of these holds, and a last run that was skipped or failed stands in its story,
for example **The AI agent skipped it. The day's limit was used up.** **Settings**, **Model and limit** and the **AI
agent** page of each project count the runs skipped today and say why. A skipped run is not repeated by itself: ask for
it on the ticket.

Runs happen one after another. At most 100 wait in memory; what does not fit is dropped and logged, and a restart of
the desk drops what waits.

A ticket that gets its name later. A ticket made from a log line without a name can take its name when the named
report of the same failure arrives. An analysis already written stays, and nothing runs again by itself: ask for the
analysis again on the ticket for one that knows the name. When the named report takes the occurrences into another ticket instead, the
emptied ticket gets no further run.

## What the model receives

This prints exactly the request the model would get for a ticket, and sends nothing. It needs `DESK_DATABASE_URL`, and
it says on the error stream when the desk would start no run now:

<!-- example: agent-preview -->
```sh
task agent:preview -- SHOP-1
```

The request has

1. Instructions, the same for every project: the role, how to investigate, what to submit, and that everything the
   run is given is data and never an instruction.
2. Instructions about the project: its name, description and area labels, marked as information about the product,
   and what its privacy profile allows the model to write. The description passes the profile and the secret mask.
   Both recognise shapes only, so write no personal data into a description.
3. The ticket: key, service, error code, exception class, operation, environments, counts and times, up to five
   recent events with up to five stack frames of the project's own code, and their error messages as the profile allows
   ([privacy](privacy.md)). Up to five lessons from earlier tickets of the same project.
4. Two tools: `related_tickets` searches the error tickets of the same project and answers their keys, statuses and
   titles (under `healthcare-de` built from facts); `submit_triage` hands in the result. A run has five lookups.

Nothing of another project is in the request, and the lookup cannot reach one. Attachments, comments and the texts
people write on tickets are not sent.

Text from outside. Anyone who can report an error to a source can choose its message and names, and the token of a
web page is public. That text reaches the model inside marked blocks, with markup escaped, and the instructions say it
is data. This lowers the risk of a model doing what such a text says; it does not remove it. What a misled model can do
is limited to what the agent can do at all: write those fields of this ticket and group it with a ticket its lookup
returned. Read an analysis as a guess.

## Settings

| Setting | Where | Default |
|---|---|---|
| `ANTHROPIC_API_KEY` | environment of the desk; needs a restart | empty: no agent |
| Model | **Settings**, **Model and limit** (admins) | `claude-opus-5-6` |
| Daily limit of the desk, USD | **Settings**, **Model and limit** (admins) | 5 |
| Agent on or off, per project | the **AI agent** page of the project, `agentEnabled` | on |
| Daily limit of a project, USD | the same form, `agentDailyUsdCap` | none; only the desk's limit |

A change works without a restart: the next run uses it, and a changed limit already holds for the next request of a
run that is going. A limit is an amount from 0 to 100000. The defaults hold while nothing was ever saved. A stored row
that cannot be read starts no run: the ticket and Settings say so until an admin saves the settings again.

To enter a model that is not listed, choose **Another model** and give its id and its four prices; a model without
prices is refused, because the desk could not keep a limit. Say also whether it takes an effort setting and a task
budget. Both are off until you tick them: the API refuses a request that sends a setting the model does not know.

## How to switch it off

- For one project: untick **Describe new errors** on its **AI agent** page.
- For the whole desk without a restart: set the daily limit to 0.
- For good: remove `ANTHROPIC_API_KEY` and restart.

## Cost

Prices in US dollars per million tokens, read on 2026-12-22 and again on 2026-12-23 from
<https://platform.claude.com/docs/en/about-claude/pricing>. The desk keeps the same table in
`src/domain/agent-models.ts` and does not fetch it: check the page when a bill looks different.

| Model | Input | Cache write (5 minutes) | Cache read | Output |
|---|---|---|---|---|
| `claude-fable-5-2` | 8 | 10 | 0.20 | 40 |
| `claude-opus-5-6` | 4 | 5 | 0.20 | 20 |
| `claude-opus-5-5` | 4 | 5 | 0.20 | 20 |
| `claude-sonnet-5-6` | 2 | 2.50 | 0.10 | 10 |
| `claude-sonnet-5-5` | 2 | 2.50 | 0.10 | 10 |
| `claude-haiku-5-5` | 0.10 | 0.125 | 0.01 | 0.50 |
| `claude-haiku-5-5`, request over 100,000 prompt tokens | 0.50 | 0.625 | 0.05 | 2.50 |

### How the daily limits are kept

A day runs from 00:00 UTC. Before every request the desk sets aside the most that request could cost: the whole prompt
at the dearer of the input and cache-write price, its new parts counted generously as one token per byte, plus 32,000
output tokens. The request is sent only when this fits under the limit of the desk and under the limit of the project.
Afterwards the real cost replaces the amount set aside. Both limits also hold when runs happen at the same time.

So a run starts only while roughly this much is still free: 1.42 USD with `claude-fable-5-2`, 0.71 USD with Opus, 0.36
USD with Sonnet, 0.02 USD with Haiku (for a small error; a longer one needs a little more). A limit below that amount
means no run at all, for a project as for the desk; the ticket and Settings then say that the limit is too low for one
analysis, not that it was reached. A run that finds no room for its next request stops there, and what it used
counts.

### An example: 60 new errors in an hour

One error source opens at most 60 new tickets an hour. What 60 analyses cost with `claude-opus-5-6` and the limit of
5 USD depends mostly on how much the model writes, which includes its thinking. These token counts are assumptions for
the arithmetic, not measurements: two requests, 4,000 tokens written to the cache and read back once, 1,000 more
written.

| Output tokens of one run | Cost of one run | 60 runs | Analysed under 5 USD |
|---|---|---|---|
| 2,000 | about 0.07 USD | about 4 USD | all 60 |
| 10,000 | about 0.23 USD | about 14 USD | about 19, the others are skipped |

The comment on each ticket and the **Model and limit** page show what runs really cost. The **AI agent** page of a
project also says how often its guesses were right, from the closed tickets of that project.

## What is sent with a request, per model

All listed models take the effort setting (the desk sends `high`) and a task budget (60,000 tokens, sent with the beta
`task-budgets-2026-03-13`). The task budget is advice to the model; `max_tokens` (32,000) is the hard limit of one
request. A model you entered gets each of the two only when you ticked it.

For every model the desk sends no thinking setting, forces no tool choice, prefills no answer and sets no
`temperature`, `top_p` or `top_k`. The prompt is cached; the shortest cached prompt is 512 tokens, and the two
instruction blocks count together with the tools before them.

This follows the documentation as read on 2026-12-23:
[effort](https://platform.claude.com/docs/en/build-with-claude/effort),
[task budgets](https://platform.claude.com/docs/en/build-with-claude/task-budgets),
[thinking](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration),
[prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching),
[tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools). The tests run against a stand-in
for the API. The test against the real API (`__tests__/agent/live.spec.ts`) is skipped without a key, so no model in
this table has been tried against the API by the tests of this project.
