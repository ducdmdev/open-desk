# Contributing

[`CLAUDE.md`](CLAUDE.md) is the full rule book, for people and for coding agents. This page is the short way in.

The [roadmap](docs/roadmap.md) says what is wanted and what is not. Before a large change, open an issue and ask: it saves
you work we cannot take. Code written with an AI client is welcome when you have read it, and the same tests count.

## Set up

You need [Bun](https://bun.sh), [Task](https://taskfile.dev), Node 22 or newer and Docker.

<!-- example: contribute-setup -->
```sh
bun install
cp .env.example .env
task dev
```

`task dev` runs its containers in the Compose project `open-desk-dev`, an installed desk in `open-desk`, so one machine can
have both: stopping `task dev` removes only the containers and volumes of `open-desk-dev`. Their ports differ unless you
changed them.

## Checks

<!-- example: contribute-check -->
```sh
task check
task test
bun x playwright install chromium
task test:browser
```

`task check` runs the types, Biome, the layers, the code rules and the colour check. `task test`
needs Docker. Install Chromium once, before the first browser run. After a change in `deploy/`, also run `task test:demo`
and `task test:install`. GitHub runs all of them on every pull request.

A change needs a test that fails without it. Never skip or weaken a test to make a run pass.

## Pull requests and releases

The title of a pull request is a [Conventional Commit](https://www.conventionalcommits.org/en/v1.0.0/): `feat: …`,
`fix: …`, `docs: …`, `chore: …`, or `feat!: …` for a change that breaks an installation. A pull request is squashed
into one commit with that title, and the title decides the next version and the line in `CHANGELOG.md`. Until 1.0, a
`feat` or a `!` raises the second number and a `fix` the third.

Nobody tags by hand. Release Please keeps a pull request open that holds the next version and its changelog. Merging it
makes the release: the tag, the notes, the images on `ghcr.io` and the npm package.

## Layers

`http`, `mcp`, `scan`, `agent` and `github` use `domain`, `resources`, `utilities` and `database`. `domain` uses
`utilities` and `database`. `web/` uses nothing from `src/`. The check fails on a wrong import. See the folder map and
the layer table in [`CLAUDE.md`](CLAUDE.md#layers).

## Add a kind of source

One folder under `src/scan/adapters/` and one entry in `src/scan/adapters/kinds.ts`. The steps are in
[`CLAUDE.md`](CLAUDE.md#how-to-add-a-kind-of-source).

## Migrations

A change to a schema needs a migration:

<!-- example: contribute-migration -->
```sh
task db:generate NAME=add_something
```

The server applies migrations when it starts. A migration cannot be undone.

## Documents

One fact stands in one place; other pages link to it. Write short sentences with common words. Use bold only for words
that the web UI shows. `__tests__/docs/documents.spec.ts` checks links, files, settings, tasks, tools and bold words.
`task docs:images` makes the pictures again, from a running `task demo`. `task docs:cover` makes the cover of the README.
