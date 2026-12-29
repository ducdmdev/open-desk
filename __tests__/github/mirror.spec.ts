import { githubMirrorCursors } from '@desk/database/schemas/github-mirror-cursors.ts';
import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { MIRROR_LINK_FIELD, saveMirrorCursorError } from '@desk/domain/issue-mirror.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { updateFields } from '@desk/domain/tickets.ts';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { CORPUS_TEXTS } from '@tests/fixtures/external-prose.ts';
import { holdIssue } from '@tests/fixtures/held-issue.ts';
import { corpusHits } from '@tests/fixtures/phi-corpus.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { insertUser } from '@tests/foundation.ts';
import { appTransports, REPO, SHOP_AND_KIOSK_REPOS, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SLUG = 'acme/shop';
const KIOSK_SLUG = 'acme/kiosk';
const MINUTE_MS = 60_000;
const INTERVAL_MS = 60_000;
const PAGE = 100;
const BULK_MIRROR_TIMEOUT_MS = 90_000;

async function mirroredTickets(h: WatcherHarness) {
  return h.db
    .select({
      id: tickets.id,
      key: tickets.key,
      title: tickets.title,
      source: tickets.source,
      status: workflowStatuses.key,
      category: workflowStatuses.category,
      githubRepo: tickets.githubRepo,
      githubIssueNumber: tickets.githubIssueNumber,
      githubIssueUrl: tickets.githubIssueUrl,
      githubLabels: tickets.githubLabels,
      githubUpdatedAt: tickets.githubUpdatedAt,
      githubAuthorLogin: tickets.githubAuthorLogin,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.source, 'github'))
    .orderBy(asc(tickets.githubIssueNumber), asc(tickets.githubRepo));
}

async function ticketOfIssue(h: WatcherHarness, number: number, repo: string = SLUG) {
  const found = (await mirroredTickets(h)).find((row) => row.githubIssueNumber === number && row.githubRepo === repo);
  if (found === undefined) throw new Error(`no mirrored ticket for ${repo}#${number}`);
  return found;
}

async function projectKeyOf(h: WatcherHarness, ticketId: string): Promise<string | null> {
  const [row] = await h.db
    .select({ key: projects.key })
    .from(tickets)
    .leftJoin(projects, eq(projects.id, tickets.projectId))
    .where(eq(tickets.id, ticketId));
  return row?.key ?? null;
}

async function publicationOfTicket(h: WatcherHarness, ticketId: string) {
  const [row] = await h.db.select().from(issuePublications).where(eq(issuePublications.ticketId, ticketId));
  if (row === undefined) throw new Error('no publication');
  return row;
}

async function syncStateOf(h: WatcherHarness, ticketId: string) {
  const [row] = await h.db.select().from(githubSyncState).where(eq(githubSyncState.ticketId, ticketId));
  if (row === undefined) throw new Error('no sync state');
  return row;
}

async function historyOf(h: WatcherHarness, ticketId: string, field: string) {
  return h.db
    .select({
      from: ticketHistory.fromValue,
      to: ticketHistory.toValue,
      actorKind: ticketHistory.actorKind,
      via: ticketHistory.via,
    })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, field)))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
}

async function cursorOf(h: WatcherHarness, repo: string = SLUG) {
  const [row] = await h.db
    .select()
    .from(githubMirrorCursors)
    .where(and(eq(githubMirrorCursors.repo, repo), eq(githubMirrorCursors.resource, 'issues')));
  if (row === undefined) throw new Error(`no cursor for ${repo}`);
  return row;
}

function writes(h: WatcherHarness) {
  return [h.fake, h.kiosk].flatMap((fake) =>
    fake.calls.filter((call) => call.method !== 'GET' && !call.path.endsWith('/access_tokens')),
  );
}

function listReads(h: WatcherHarness, repo: string = SLUG) {
  const fake = repo === KIOSK_SLUG ? h.kiosk : h.fake;
  return fake.calls.filter((call) => call.method === 'GET' && call.path === `/repos/${repo}/issues`);
}

function pageOf(call: { search: string }): number {
  return Number(new URLSearchParams(call.search).get('page') ?? '1');
}

function seedMany(h: WatcherHarness, count: number, state: 'open' | 'closed' = 'open', label = 'bulk') {
  return Array.from({ length: count }, (_, index) =>
    h.fake.seedIssue({ title: `${label} ${index + 1}`, body: `body of ${label} ${index + 1}`, state }),
  );
}

async function trackReleases(h: WatcherHarness, repo: string = SLUG): Promise<void> {
  const listed = await listReleaseEnvironments({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS });
  await holdRepos(h.db, [repo], { name: 'shop' });
  const result = await saveEnvironments(
    { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
    listed.map((view) => ({
      ...inputOf(view),
      versionUrl: `https://${view.key}.example.test/api/config`,
      repo,
      enabled: true,
    })),
  );
  if (result.status !== 'ok') throw new Error(`track releases: ${result.status}`);
}

function marker(text: string, h: WatcherHarness): boolean {
  return JSON.stringify(h.logs).includes(text);
}

async function errorTicket(h: WatcherHarness) {
  const [row] = await h.db
    .select({
      id: tickets.id,
      key: tickets.key,
      status: workflowStatuses.key,
      githubRepo: tickets.githubRepo,
      githubIssueNumber: tickets.githubIssueNumber,
      githubLabels: tickets.githubLabels,
      deletedAt: tickets.deletedAt,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.source, 'error'));
  if (row === undefined) throw new Error('no error ticket');
  return row;
}

describe('GitHub mirror', () => {
  test.concurrent(
    'imports open issues and issues closed in the last 90 days, never pull requests or older closed issues',
    async () => {
      await withWatcher(async (h) => {
        const now = h.clock.now();
        h.clock.set(now.subtract({ hours: 120 * 24 }));
        const old = h.fake.seedIssue({ title: 'closed long ago', body: 'old body', state: 'closed' });
        h.clock.set(now.subtract({ hours: 30 * 24 }));
        const recent = h.fake.seedIssue({ title: 'closed last month', body: 'recent body', state: 'closed' });
        h.clock.set(now);
        const open = h.fake.seedIssue({
          title: 'Kiosk crashes on scan',
          body: 'BODY-SECRET-1',
          labels: ['bug', 'hotfix'],
        });
        const pull = h.fake.seedPull({ title: 'a pull request', files: [] });
        const mirror = h.mirror();

        const outcome = await mirror.pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { created: 2 } });
        const rows = await mirroredTickets(h);
        expect(rows.map((row) => row.githubIssueNumber)).toEqual([recent.number, open.number]);
        expect(rows.map((row) => row.githubIssueNumber)).not.toContain(old.number);
        expect(rows.map((row) => row.githubIssueNumber)).not.toContain(pull.number);
        const imported = await ticketOfIssue(h, open.number);
        expect(imported).toMatchObject({
          title: 'Kiosk crashes on scan',
          source: 'github',
          status: 'backlog',
          githubRepo: SLUG,
          githubIssueUrl: `https://github.com/${SLUG}/issues/${open.number}`,
          githubLabels: ['bug', 'hotfix'],
          githubUpdatedAt: h.clock.nowDate(),
        });
        expect(await publicationOfTicket(h, imported.id)).toMatchObject({
          repo: SLUG,
          issueNumber: open.number,
          issueNodeId: `I_fake_${open.number}`,
          lastError: null,
        });
        expect(await historyOf(h, imported.id, 'created')).toEqual([
          { from: null, to: { status: 'backlog', title: 'Kiosk crashes on scan' }, actorKind: 'github', via: 'github' },
        ]);
        expect(
          JSON.stringify([
            rows,
            await h.db.select().from(ticketHistory),
            await h.db.select().from(issuePublications),
            await h.db.select().from(githubMirrorCursors),
          ]),
        ).not.toContain('BODY-SECRET');
        expect(writes(h)).toEqual([]);
        expect(await cursorOf(h)).toMatchObject({ bootstrapState: 'done', bootstrapPage: null, lastError: null });

        h.clock.advance(10 * MINUTE_MS);
        h.fake.humanUpdateIssue(old.number, { labels: ['stale'] });
        await mirror.pass();
        expect((await mirroredTickets(h)).map((row) => row.githubIssueNumber)).not.toContain(old.number);
      });
    },
  );

  test.concurrent(
    'an imported issue takes the project that lists its repository, and a later refresh keeps the choice a person made',
    async () => {
      await withWatcher(async (h) => {
        await insertProjects(h);
        const own = h.fake.seedIssue({ title: 'shop open', body: 'b' });
        const kiosk = h.kiosk.seedIssue({ title: 'kiosk open', body: 'b' });
        const mirror = h.mirror({ repos: SHOP_AND_KIOSK_REPOS });

        await mirror.pass();

        const ownRow = await ticketOfIssue(h, own.number);
        const kioskRow = await ticketOfIssue(h, kiosk.number, KIOSK_SLUG);
        expect([await projectKeyOf(h, ownRow.id), await projectKeyOf(h, kioskRow.id)]).toEqual(['SHOP', 'KIOSK']);

        const personId = await insertUser(h.auth, { login: 'carol', role: 'member' });
        const moved = await updateFields(
          { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events, access: SYSTEM_ACCESS },
          {
            key: kioskRow.key,
            patch: { project: 'SHOP' },
            actor: { kind: 'user', userId: personId, via: 'ui', canForce: false },
          },
        );
        h.clock.advance(10 * MINUTE_MS);
        h.kiosk.humanUpdateIssue(kiosk.number, { labels: ['bug', 'regression'] });
        await mirror.pass();

        expect(moved.status).toBe('updated');
        expect((await ticketOfIssue(h, kiosk.number, KIOSK_SLUG)).githubLabels).toEqual(['bug', 'regression']);
        expect(await projectKeyOf(h, kioskRow.id)).toBe('SHOP');
      });
    },
  );

  test.concurrent('an issue of a repository no project lists is not imported, not even into the default', async () => {
    await withWatcher(async (h) => {
      await h.db.update(projects).set({ repos: [] });
      h.fake.seedIssue({ title: 'shop open', body: 'b' });

      const outcome = await h.mirror().pass();

      expect(outcome).toMatchObject({ status: 'ok', tally: { created: 0 } });
      expect(await h.db.select().from(tickets)).toEqual([]);
    });
  });

  test.concurrent(
    'a changed title writes a history row, GitHub labels reach the ticket, and a repeated read changes nothing',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'TITLE-MARKER first', body: 'b', labels: ['bug'] });
        const mirror = h.mirror();
        await mirror.pass();
        const before = await ticketOfIssue(h, issue.number);

        h.clock.advance(10 * MINUTE_MS);
        h.fake.humanUpdateIssue(issue.number, { title: 'TITLE-MARKER second', labels: ['production', 'hotfix'] });
        const outcome = await mirror.pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { created: 0, updated: 1 } });
        expect(await ticketOfIssue(h, issue.number)).toMatchObject({
          title: 'TITLE-MARKER second',
          githubLabels: ['hotfix', 'production'],
          githubUpdatedAt: h.clock.nowDate(),
        });
        expect(await historyOf(h, before.id, 'title')).toEqual([
          { from: 'TITLE-MARKER first', to: 'TITLE-MARKER second', actorKind: 'github', via: 'github' },
        ]);

        const again = await mirror.pass();

        expect(again).toMatchObject({ status: 'ok', tally: { created: 0, updated: 0 } });
        expect(await historyOf(h, before.id, 'title')).toHaveLength(1);
        expect(marker('TITLE-MARKER', h)).toBe(false);
      });
    },
  );

  test.concurrent(
    'a title that sanitising drops is stored as a neutral placeholder and never replaced by one',
    async () => {
      await withWatcher(async (h) => {
        const blank = h.fake.seedIssue({ title: '\u200b\u200b  ', body: 'b' });
        const named = h.fake.seedIssue({ title: 'A real title', body: 'b' });
        const mirror = h.mirror();
        await mirror.pass();
        expect((await ticketOfIssue(h, blank.number)).title).toBe(`Issue #${blank.number}`);

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdateIssue(named.number, { title: '\u200b' });
        await mirror.pass();

        const kept = await ticketOfIssue(h, named.number);
        expect(kept.title).toBe('A real title');
        expect(await historyOf(h, kept.id, 'title')).toEqual([]);
      });
    },
  );

  test.concurrent('a mirrored title and its labels carry no corpus entry, and the logs carry no title', async () => {
    await withWatcher(async (h) => {
      const issues = CORPUS_TEXTS.map((text) => h.fake.seedIssue({ title: text, body: text, labels: [text] }));
      await h.mirror().pass();

      const rows = await mirroredTickets(h);
      expect(rows).toHaveLength(issues.length);
      expect(corpusHits(JSON.stringify(CORPUS_TEXTS))).not.toEqual([]);
      expect(
        corpusHits(
          JSON.stringify([
            rows,
            await h.db.select().from(ticketHistory),
            await h.db.select().from(issuePublications),
            h.logs,
          ]),
        ),
      ).toEqual([]);
    });
  });

  test.concurrent.each([
    ['off', 'Basket of anna@acme.test is empty, password=<secret>'],
    ['standard', 'Basket of <email> is empty, password=<secret>'],
  ] as const)('a project with the %s profile mirrors the title and labels as %s', async (privacy, title) => {
    await withWatcher(async (h) => {
      await h.db.update(projects).set({ privacy });
      const typed = 'Basket of anna@acme.test is empty, password=hunter2';
      h.fake.seedIssue({ title: typed, body: 'b', labels: ['customer Miller'] });

      await h.mirror().pass();

      const [row] = await mirroredTickets(h);
      expect(row?.title).toBe(title);
      expect(row?.githubLabels).toContain('customer Miller');
    });
  });

  test.concurrent(
    'a change on an issue a ticket holds makes it due for the next sync, and a read of the unchanged issue does not',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([erroredSpanEvent()]);
        const issue = h.fake.seedIssue({ title: 'Held by a ticket', body: 'b' });
        const pulledAt = h.clock.nowDate();
        const held = await holdIssue(h, {
          key: 'DESK-1',
          number: issue.number,
          synced: { lastPulledAt: pulledAt, etag: 'W/"seen"' },
        });
        const mirror = h.mirror();
        const watcher = h.watcher({ mirror, options: { syncIntervalMs: INTERVAL_MS, mirrorIntervalMs: INTERVAL_MS } });

        await mirror.pass();

        expect(await syncStateOf(h, held.ticketId)).toMatchObject({ lastPulledAt: pulledAt, etag: 'W/"seen"' });

        h.clock.advance(10 * MINUTE_MS);
        h.fake.humanSetState(issue.number, 'closed');
        await mirror.pass();

        expect(await syncStateOf(h, held.ticketId)).toMatchObject({ lastPulledAt: null, etag: null });
        expect((await errorTicket(h)).status).toBe('backlog');

        await watcher.tick();

        expect((await errorTicket(h)).status).toBe('closed');
        expect(writes(h)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a mirrored ticket keeps the login of the issue author, refreshes it when it changes and never takes a login GitHub could not have',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Opened by alice', body: 'b', author: 'alice' });
        const unreadable = ['not a login!', '-dash', 'a'.repeat(40), 'with_underscore'].map((author, index) =>
          h.fake.seedIssue({ title: `Odd author ${index}`, body: 'b', author }),
        );
        const mirror = h.mirror();

        await mirror.pass();

        expect((await ticketOfIssue(h, issue.number)).githubAuthorLogin).toBe('alice');
        for (const odd of unreadable) expect((await ticketOfIssue(h, odd.number)).githubAuthorLogin).toBeNull();

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdateIssue(issue.number, { author: 'alice-renamed' });
        const renamed = await mirror.pass();

        expect(renamed).toMatchObject({ status: 'ok', tally: { created: 0, updated: 1 } });
        expect((await ticketOfIssue(h, issue.number)).githubAuthorLogin).toBe('alice-renamed');

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdateIssue(issue.number, { author: 'not a login!' });
        h.fake.humanUpdateIssue(unreadable[0]?.number ?? 0, { author: 'bob' });
        await mirror.pass();

        expect((await ticketOfIssue(h, issue.number)).githubAuthorLogin).toBe('alice-renamed');
        expect((await ticketOfIssue(h, unreadable[0]?.number ?? 0)).githubAuthorLogin).toBe('bob');
        expect(await historyOf(h, (await ticketOfIssue(h, issue.number)).id, 'github_author_login')).toEqual([]);
        expect(marker('alice', h)).toBe(false);
      });
    },
  );
});

describe('GitHub mirror cursors', () => {
  test(
    'resumes an interrupted open pass one page back after a restart',
    { timeout: BULK_MIRROR_TIMEOUT_MS },
    async () => {
      await withWatcher(async (h) => {
        seedMany(h, 250);

        await h.mirror({ options: { maxPagesPerTick: 2 } }).pass();

        expect(await cursorOf(h)).toMatchObject({ bootstrapState: 'open_pass', bootstrapPage: 3 });
        expect(await mirroredTickets(h)).toHaveLength(200);
        const mark = listReads(h).length;

        await h.mirror({ options: { maxPagesPerTick: 20 } }).pass();

        expect(listReads(h).slice(mark).map(pageOf)).toEqual([2, 3, 1]);
        expect(await mirroredTickets(h)).toHaveLength(250);
        expect(await cursorOf(h)).toMatchObject({ bootstrapState: 'done', bootstrapPage: null, lastError: null });
      });
    },
  );

  test(
    'stops between the open and the closed pass and finishes the closed pass after a restart',
    { timeout: BULK_MIRROR_TIMEOUT_MS },
    async () => {
      await withWatcher(async (h) => {
        const open = seedMany(h, 130);
        const closed = seedMany(h, 30, 'closed', 'closed');

        await h.mirror({ options: { maxPagesPerTick: 2 } }).pass();

        expect(await cursorOf(h)).toMatchObject({ bootstrapState: 'closed_pass', bootstrapPage: null, since: null });
        expect(await mirroredTickets(h)).toHaveLength(open.length);

        await h.mirror().pass();

        const cursor = await cursorOf(h);
        expect(cursor).toMatchObject({ bootstrapState: 'done', bootstrapPage: null });
        expect(cursor.since).toEqual(cursor.createdAt);
        expect((await mirroredTickets(h)).map((row) => row.githubIssueNumber)).toEqual(
          [...open, ...closed].map((issue) => issue.number),
        );
      });
    },
  );

  test(
    'reads on past a page that holds only pull requests, and past more than 100 issues with one updated_at',
    { timeout: BULK_MIRROR_TIMEOUT_MS },
    async () => {
      await withWatcher(async (h) => {
        const same = seedMany(h, 250);
        const mirror = h.mirror();

        await mirror.pass();

        expect(await mirroredTickets(h)).toHaveLength(same.length);
        expect(new Set(same.map((issue) => issue.updatedAt)).size).toBe(1);

        h.clock.advance(10 * MINUTE_MS);
        for (const issue of same.slice(0, 120)) h.fake.humanUpdateIssue(issue.number, { labels: ['swept'] });
        const outcome = await mirror.pass();

        expect(outcome).toMatchObject({ tally: { updated: 120, created: 0 } });
        const swept = (await mirroredTickets(h)).filter((row) => row.githubLabels.includes('swept'));
        expect(swept).toHaveLength(120);
      });
    },
  );

  test(
    'an issue updated between two page reads is read again and nothing is lost from the page behind it',
    { timeout: BULK_MIRROR_TIMEOUT_MS },
    async () => {
      await withWatcher(async (h) => {
        seedMany(h, 130);
        let mutated = false;
        const mirror = h.mirror({
          wrapTransport: (_repo, transport) => ({
            ...transport,
            listIssues: async (options) => {
              const result = await transport.listIssues(options);
              if (!mutated && options.state === 'open' && options.page === 1) {
                mutated = true;
                h.clock.advance(1_000);
                h.fake.humanUpdateIssue(3, { title: 'Moved to the end of the list' });
              }
              return result;
            },
          }),
        });

        await mirror.pass();

        const rows = await mirroredTickets(h);
        expect(rows).toHaveLength(130);
        expect(rows.map((row) => row.githubIssueNumber)).toContain(101);
        const moved = await ticketOfIssue(h, 3);
        expect(moved.title).toBe('Moved to the end of the list');
        expect(await historyOf(h, moved.id, 'title')).toHaveLength(1);
        const openReads = listReads(h).filter((call) => new URLSearchParams(call.search).get('state') === 'open');
        expect(openReads.map(pageOf)).toEqual([1, 2, 1, 2]);
      });
    },
  );

  test.concurrent('a new instance sends the stored ETag and a 304 changes nothing', async () => {
    await withWatcher(async (h) => {
      seedMany(h, 3);
      await h.mirror().pass();
      await h.mirror().pass();
      const cursor = await cursorOf(h);
      expect(cursor.etag).not.toBeNull();
      const mark = listReads(h).length;

      const outcome = await h.mirror().pass();

      const reads = listReads(h).slice(mark);
      expect(reads).toHaveLength(1);
      expect(reads[0]?.ifNoneMatch).toBe(cursor.etag);
      expect(outcome).toMatchObject({ status: 'ok', tally: { created: 0, updated: 0 } });
      expect(await cursorOf(h)).toMatchObject({ etag: cursor.etag, since: cursor.since, lastError: null });
    });
  });

  test(
    'a rate limit in the middle of a pass keeps the cursor at the last page read and never fails the tick',
    { timeout: BULK_MIRROR_TIMEOUT_MS },
    async () => {
      await withWatcher(async (h) => {
        seedMany(h, 130, 'open', 'TITLE-MARKER');
        let reads = 0;
        const watcher = h.watcher({
          mirror: h.mirror({
            wrapTransport: (_repo, transport) => ({
              ...transport,
              listIssues: async (options) => {
                reads += 1;
                if (reads === 2) return { status: 'rate_limited', retryAfterMs: 30_000 };
                return transport.listIssues(options);
              },
            }),
          }),
          options: { syncIntervalMs: INTERVAL_MS, mirrorIntervalMs: INTERVAL_MS },
        });

        await watcher.tick();

        expect(await mirroredTickets(h)).toHaveLength(PAGE);
        expect(await cursorOf(h)).toMatchObject({
          bootstrapState: 'open_pass',
          bootstrapPage: 2,
          lastError: 'rate_limited',
        });
        expect(h.logs.filter((line) => line.msg === 'desk mirror is rate limited')).toHaveLength(1);

        h.clock.advance(5 * MINUTE_MS);
        await watcher.tick();

        expect(await mirroredTickets(h)).toHaveLength(130);
        expect(await cursorOf(h)).toMatchObject({ bootstrapState: 'done', lastError: null });
        expect(marker('TITLE-MARKER', h)).toBe(false);
      });
    },
  );

  test.concurrent(
    'a read error is stored as a code on the cursor, logged once, and does not stop the other repositories',
    async () => {
      await withWatcher(async (h) => {
        h.kiosk.seedIssue({ title: 'kiosk issue', body: 'b' });
        const outsider = h.fake.seedIssue({ title: 'shop issue', body: 'b' });
        h.fake.failWith(500, { times: 2, match: `GET /repos/${SLUG}/issues` });
        const mirror = h.mirror({ repos: SHOP_AND_KIOSK_REPOS });

        await mirror.pass();

        expect(await cursorOf(h)).toMatchObject({ bootstrapState: 'open_pass', lastError: 'http_500' });
        expect(await cursorOf(h, KIOSK_SLUG)).toMatchObject({ bootstrapState: 'done', lastError: null });
        expect((await mirroredTickets(h)).map((row) => row.githubRepo)).toEqual([KIOSK_SLUG]);

        await mirror.pass();
        expect(h.logs.filter((line) => line.attributes?.code === 'http_500')).toHaveLength(1);

        await mirror.pass();

        expect(await cursorOf(h)).toMatchObject({ bootstrapState: 'done', lastError: null });
        expect((await ticketOfIssue(h, outsider.number)).githubRepo).toBe(SLUG);
      });
    },
  );

  test.concurrent('repositories share the page budget of a tick, each gets its share', async () => {
    await withWatcher(async (h) => {
      seedMany(h, 250);
      for (let index = 0; index < 5; index += 1) h.kiosk.seedIssue({ title: `kiosk ${index}`, body: 'b' });

      const outcome = await h.mirror({ repos: SHOP_AND_KIOSK_REPOS, options: { maxPagesPerTick: 2 } }).pass();

      expect(outcome).toMatchObject({ tally: { pages: 2 } });
      const rows = await mirroredTickets(h);
      expect(rows.filter((row) => row.githubRepo === SLUG)).toHaveLength(PAGE);
      expect(rows.filter((row) => row.githubRepo === KIOSK_SLUG)).toHaveLength(5);
      expect(await cursorOf(h, KIOSK_SLUG)).toMatchObject({ bootstrapState: 'closed_pass' });
    });
  });
});

const UNREADABLE = {
  issues: 'desk mirror could not read a repository',
  pulls: 'desk mirror could not read the pull requests of a repository',
};
const AGAIN = {
  issues: 'desk mirror read a repository again',
  pulls: 'desk mirror read the pull requests of a repository again',
};

function refuseList(h: WatcherHarness, resource: 'issues' | 'pulls', status = 503): void {
  h.fake.failWith(status, { match: `GET /repos/${SLUG}/${resource}` });
}

function saidOfCode(h: WatcherHarness, code: string) {
  return h.logs.filter((line) => line.attributes?.code === code).map((line) => [line.level, line.msg]);
}

async function cursorFor(h: WatcherHarness, resource: 'issues' | 'pulls') {
  const [row] = await h.db
    .select()
    .from(githubMirrorCursors)
    .where(and(eq(githubMirrorCursors.repo, SLUG), eq(githubMirrorCursors.resource, resource)));
  if (row === undefined) throw new Error(`no ${resource} cursor`);
  return row;
}

describe('GitHub mirror when GitHub answers 503', () => {
  test.concurrent.for(['issues', 'pulls'] as const)(
    'one 503 reading the %s warns, a second in a row is the error, once, and a good read ends it',
    async (resource, { expect }) => {
      await withWatcher(async (h) => {
        const mirror = h.mirror();
        const pass = async () => {
          h.clock.advance(MINUTE_MS);
          await mirror.pass();
        };
        const warned = ['warn', UNREADABLE[resource]];
        const failed = ['error', UNREADABLE[resource]];
        await pass();

        refuseList(h, resource);
        await pass();
        expect(saidOfCode(h, 'http_503')).toEqual([warned]);

        refuseList(h, resource);
        await pass();
        expect(saidOfCode(h, 'http_503')).toEqual([warned, failed]);
        expect((await cursorFor(h, resource)).lastError).toBe('http_503');

        refuseList(h, resource);
        await pass();
        expect(saidOfCode(h, 'http_503')).toEqual([warned, failed]);
        expect((await cursorFor(h, resource)).lastRunAt).toEqual(h.clock.nowDate());

        await pass();
        expect(saidOfCode(h, 'http_503')).toEqual([warned, failed, ['info', AGAIN[resource]]]);
        expect((await cursorFor(h, resource)).lastError).toBeNull();

        refuseList(h, resource);
        await pass();
        expect(saidOfCode(h, 'http_503').at(-1)).toEqual(warned);
        expect(JSON.stringify(h.logs)).not.toContain('pending_retry');
      });
    },
  );

  test.concurrent.for(['issues', 'pulls'] as const)(
    'reading the %s, two 503 with a good read or another error between them are never an error for 503',
    async (resource, { expect }) => {
      await withWatcher(async (h) => {
        const mirror = h.mirror();
        await mirror.pass();

        refuseList(h, resource);
        await mirror.pass();
        await mirror.pass();
        refuseList(h, resource);
        await mirror.pass();
        refuseList(h, resource, 500);
        await mirror.pass();
        refuseList(h, resource);
        await mirror.pass();

        expect(saidOfCode(h, 'http_503').filter(([level]) => level !== 'info')).toEqual([
          ['warn', UNREADABLE[resource]],
          ['warn', UNREADABLE[resource]],
          ['warn', UNREADABLE[resource]],
        ]);
        expect(saidOfCode(h, 'http_500')).toEqual([['error', UNREADABLE[resource]]]);
      });
    },
  );

  test.concurrent(
    'pages that were read before the page budget ran out end the streak',
    { timeout: BULK_MIRROR_TIMEOUT_MS },
    async ({ expect }) => {
      await withWatcher(async (h) => {
        seedMany(h, 130);
        const mirror = h.mirror({ options: { maxPagesPerTick: 1 } });

        refuseList(h, 'issues');
        await mirror.pass();
        await mirror.pass();
        expect(await cursorOf(h)).toMatchObject({ bootstrapPage: 2, lastError: null });
        refuseList(h, 'issues');
        await mirror.pass();

        expect(saidOfCode(h, 'http_503').filter(([level]) => level !== 'info')).toEqual([
          ['warn', UNREADABLE.issues],
          ['warn', UNREADABLE.issues],
        ]);
      });
    },
  );

  test.concurrent(
    'the line is written before the streak is stored, so a worker that stops in between silences nothing',
    async ({ expect }) => {
      await withWatcher(async (h) => {
        await h.mirror().pass();
        const before = await cursorFor(h, 'issues');
        let said = 0;
        const say = () => {
          said += 1;
        };

        await expect(
          saveMirrorCursorError(h, before, 'http_503', () => {
            throw new Error('the worker stopped');
          }),
        ).rejects.toThrow('the worker stopped');
        expect(await cursorFor(h, 'issues')).toEqual(before);

        await saveMirrorCursorError(h, { id: before.id, lastError: 'http_500' }, 'http_503', say);
        expect(await cursorFor(h, 'issues')).toEqual(before);

        await h.db
          .update(githubMirrorCursors)
          .set({ deletedAt: h.clock.nowDate() })
          .where(eq(githubMirrorCursors.id, before.id));
        await saveMirrorCursorError(h, before, 'http_503', say);
        expect(said).toBe(0);
      });
    },
  );

  test.concurrent('what is said about the repository stays what was last known', async ({ expect }) => {
    await withWatcher(async (h) => {
      const app = appTransports(h.fake, h.clock);
      const mirror = h.mirror({ wrapTransport: () => app.forRepo(REPO) });
      const pass = async () => {
        h.clock.advance(MINUTE_MS);
        await mirror.pass();
      };

      refuseList(h, 'issues');
      await pass();
      expect(app.statusOf(REPO)).toMatchObject({ state: 'not_read_yet', lastReadAt: null });

      await pass();
      const known = app.statusOf(REPO);
      expect(known).toMatchObject({ state: 'connected', lastReadAt: h.clock.nowIso() });

      h.fake.failWith(503, { times: 100, match: `GET /repos/${SLUG}/` });
      await pass();
      expect(app.statusOf(REPO)).toEqual(known);

      await pass();
      expect(saidOfCode(h, 'http_503').at(-1)).toEqual(['error', UNREADABLE.pulls]);
      expect(app.statusOf(REPO)).toEqual(known);
    });
  });
});

describe('GitHub mirror and the ticket lifecycle', () => {
  test.concurrent(
    'two repositories: each keeps its own tickets and cursor, a closed fixed issue goes through fix detection, a kiosk issue closes straight to done',
    async () => {
      await withWatcher(async (h) => {
        await trackReleases(h);
        const own = h.fake.seedIssue({ title: 'shop open', body: 'b' });
        const fixed = h.fake.seedIssue({ title: 'shop fixed', body: 'b' });
        const pull = h.fake.seedPull({ title: 'the fix', files: [] });
        h.fake.closeByPull(fixed.number, pull.number);
        const kioskOpen = h.kiosk.seedIssue({ title: 'kiosk open', body: 'b' });
        const kioskClosed = h.kiosk.seedIssue({ title: 'kiosk closed', body: 'b' });
        h.kiosk.closeWithoutPull(kioskClosed.number, 'completed');
        const watcher = h.watcher({
          repos: SHOP_AND_KIOSK_REPOS,
          mirror: h.mirror({ repos: SHOP_AND_KIOSK_REPOS }),
          options: { syncIntervalMs: INTERVAL_MS, mirrorIntervalMs: INTERVAL_MS },
        });

        await watcher.tick();

        const rows = await mirroredTickets(h);
        expect(
          Object.fromEntries(rows.map((row) => [`${row.githubRepo}#${row.githubIssueNumber}`, row.status])),
        ).toEqual({
          [`${SLUG}#${own.number}`]: 'backlog',
          [`${SLUG}#${fixed.number}`]: 'fix-merged',
          [`${KIOSK_SLUG}#${kioskOpen.number}`]: 'backlog',
          [`${KIOSK_SLUG}#${kioskClosed.number}`]: 'closed',
        });
        expect(await h.db.select().from(ticketFixes)).toEqual([
          expect.objectContaining({ repo: SLUG, prNumber: pull.number, source: 'close_commit' }),
        ]);
        expect(
          (await h.db.select().from(githubMirrorCursors).where(eq(githubMirrorCursors.resource, 'issues')))
            .map((row) => row.repo)
            .sort(),
        ).toEqual([KIOSK_SLUG, SLUG]);
        expect(writes(h)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'the sync pass owns open and closed: a change on GitHub marks its ticket due and the next tick closes it',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'will close', body: 'b' });
        const mirror = h.mirror();
        const watcher = h.watcher({
          mirror,
          options: { syncIntervalMs: INTERVAL_MS, mirrorIntervalMs: INTERVAL_MS },
        });
        await watcher.tick();
        const ticket = await ticketOfIssue(h, issue.number);
        expect(ticket.status).toBe('backlog');
        const [synced] = await h.db.select().from(githubSyncState).where(eq(githubSyncState.ticketId, ticket.id));
        expect(synced?.lastPulledAt).not.toBeNull();

        h.clock.advance(10 * MINUTE_MS);
        h.fake.humanSetState(issue.number, 'closed');
        await mirror.pass();

        const [nudged] = await h.db.select().from(githubSyncState).where(eq(githubSyncState.ticketId, ticket.id));
        expect(nudged).toMatchObject({ lastPulledAt: null, etag: null });
        expect((await ticketOfIssue(h, issue.number)).status).toBe('backlog');

        await watcher.tick();

        expect((await ticketOfIssue(h, issue.number)).status).toBe('closed');
        expect(await historyOf(h, ticket.id, 'status')).toHaveLength(1);
      });
    },
  );

  test.concurrent('the watcher never writes to GitHub for a mirrored issue', async () => {
    await withWatcher(async (h) => {
      h.fake.seedIssue({ title: 'open', body: 'b' });
      h.fake.seedIssue({ title: 'closed', body: 'b', state: 'closed' });
      const watcher = h.watcher({
        mirror: h.mirror(),
        options: { syncIntervalMs: INTERVAL_MS, mirrorIntervalMs: INTERVAL_MS },
      });
      await watcher.tick();

      h.clock.advance(10 * MINUTE_MS);
      await watcher.tick();

      expect(await mirroredTickets(h)).toHaveLength(2);
      expect(writes(h)).toEqual([]);
      expect(h.issueCreates()).toEqual([]);
    });
  });
});

describe('GitHub mirror reconciliation', () => {
  test.concurrent(
    'a daily pass re-reads open mirrored issues one by one, marks a deleted and a transferred issue stale, and bounds the reads per tick',
    async () => {
      await withWatcher(async (h) => {
        const kept = h.fake.seedIssue({ title: 'kept', body: 'b' });
        const gone = h.fake.seedIssue({ title: 'deleted later', body: 'b' });
        const moved = h.fake.seedIssue({ title: 'transferred later', body: 'b' });
        const mirror = h.mirror({ options: { maxReconcilePerTick: 1 } });
        await mirror.pass();
        const oneReads = (number: number) =>
          h.fake.calls.filter((call) => call.method === 'GET' && call.path === `/repos/${SLUG}/issues/${number}`);

        h.clock.advance(23 * 60 * MINUTE_MS);
        h.fake.deleteIssue(gone.number);
        h.fake.transferIssue(moved.number);
        const early = await mirror.pass();
        expect(early).toMatchObject({ tally: { reconciled: 0 } });

        h.clock.advance(2 * 60 * MINUTE_MS);
        const first = await mirror.pass();
        const second = await mirror.pass();
        const third = await mirror.pass();

        expect([first, second, third]).toMatchObject([
          { tally: { reconciled: 1, stale: 1 } },
          { tally: { reconciled: 1, stale: 1 } },
          { tally: { reconciled: 0, stale: 0 } },
        ]);
        const goneTicket = await ticketOfIssue(h, gone.number);
        const movedTicket = await ticketOfIssue(h, moved.number);
        expect(await publicationOfTicket(h, goneTicket.id)).toMatchObject({
          lastError: 'issue_gone',
        });
        expect(await publicationOfTicket(h, movedTicket.id)).toMatchObject({ lastError: 'issue_moved' });
        expect(await publicationOfTicket(h, (await ticketOfIssue(h, kept.number)).id)).toMatchObject({
          lastError: null,
        });
        expect(await historyOf(h, goneTicket.id, MIRROR_LINK_FIELD)).toEqual([
          {
            from: { state: 'live' },
            to: { state: 'stale', code: 'issue_gone' },
            actorKind: 'github',
            via: 'github',
          },
        ]);
        expect(oneReads(kept.number)).toEqual([]);
        expect(oneReads(gone.number)).toHaveLength(1);
        expect(oneReads(moved.number)).toHaveLength(1);
        expect(await h.db.select({ id: tickets.id }).from(tickets)).toHaveLength(3);

        const watcher = h.watcher({
          mirror,
          options: { syncIntervalMs: INTERVAL_MS, mirrorIntervalMs: INTERVAL_MS },
        });
        h.clock.advance(INTERVAL_MS);
        await watcher.tick();

        expect(oneReads(gone.number)).toHaveLength(1);
        expect(oneReads(moved.number)).toHaveLength(1);
        expect(oneReads(kept.number).length).toBeGreaterThan(0);
        expect(h.logs.filter((line) => line.msg === 'desk mirror found that a mirrored issue is gone')).toHaveLength(2);
      });
    },
  );

  test.concurrent('a stale link clears when the issue is readable again', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'flaky', body: 'b' });
      const mirror = h.mirror();
      await mirror.pass();
      h.fake.deleteIssue(issue.number);
      h.clock.advance(25 * 60 * MINUTE_MS);
      await mirror.pass();
      const ticket = await ticketOfIssue(h, issue.number);
      expect(await publicationOfTicket(h, ticket.id)).toMatchObject({ lastError: 'issue_gone' });

      h.fake.restoreIssue(issue.number);
      h.clock.advance(25 * 60 * MINUTE_MS);
      await mirror.pass();

      expect(await publicationOfTicket(h, ticket.id)).toMatchObject({ lastError: null });
      expect((await historyOf(h, ticket.id, MIRROR_LINK_FIELD)).map((row) => row.to)).toEqual([
        { state: 'stale', code: 'issue_gone' },
        { state: 'live' },
      ]);
    });
  });
});
