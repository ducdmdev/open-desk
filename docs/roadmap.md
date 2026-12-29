# Roadmap

What open-desk is, what it is not, and what may come. Nothing here has a date. An idea belongs in an
[issue](https://github.com/ducdmdev/open-desk/issues), and a vote on it helps to choose.

## What it is for

A small team runs its own software. An error is one ticket from its first report until the fix runs in production. Most
of the work is done by AI clients over MCP; people open the web to look, to answer and to set up. Everything runs on the
team's own machine.

## What is decided

| Decision | Why |
|---|---|
| A ticket closes when production runs the fix, not when the pull request is merged. | A merged fix helps nobody yet. |
| GitHub is read, never written. | The desk can be tried on a real repository without a risk. |
| A ticket keeps its key for good, also when it moves to another project. | Links and pull requests stay right. |
| Only keys of known projects count in a pull request. | `UTF-8` and `SHA-256` look like tickets, too. |
| Errors are grouped after the strictest privacy rules, whatever the project uses. | Another profile never splits a ticket. |
| One workflow for all projects; each project has its own environments. | One board that everybody can read. |
| A kind of error source is one folder. | A new one changes nothing in the core. |
| The desk works without GitHub, without environments and without an AI key. | Each is a step for later, not a hurdle. |

## What may come

Wanted, roughly in this order:

1. **A real proof.** More installations on public addresses, with the real GitHub and a real AI key. Tell us how it went.
2. **More ways in.** The protocol of the Sentry SDKs, so a program that has one only changes an address. Loki as a store
   the desk reads. OTLP over gRPC.
3. **Source maps**, so an error of a web page shows the real file and line.
4. **Members who see only some projects.** The check is in one place already; the settings are missing.
5. **GitLab** beside GitHub, for sign-in, issues and merge requests.
6. **A notice outside the desk**: Slack, mail or a webhook.
7. **Closed tickets that go to the archive by themselves**, after a time you choose.

Not planned: performance monitoring, session replay, logs as a product of its own, and a workflow per project.

## Good first changes

- Stack traces of one more language: `src/utilities/` reads JavaScript, Python, Java, Kotlin, Go and .NET today.
- One more kind of error source, after the [steps](../CLAUDE.md#how-to-add-a-kind-of-source).
- One more detector for personal data or secrets, with samples that must pass and samples that must not.
- A sentence of these documents that you had to read twice.

What it cannot do today is in [known limits](troubleshooting.md#known-limits).
