import { githubMirrorCursors } from '@desk/database/schemas/github-mirror-cursors.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { createDeskTicket, type DeskTicketInput } from '@desk/domain/desk-tickets.ts';
import { linkPull, type PullLinkInput, type PullLinkResult } from '@desk/domain/pr-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { createTicketEvents, type DeskTx, SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { addLink, getTicket, listTickets, moveTicket, updateFields } from '@desk/domain/tickets.ts';
import type { GithubChecksRead, GithubResult } from '@desk/resources/github-app-transport.ts';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { corpusPullRequest, RECOGNISED_CORPUS } from '@tests/fixtures/external-prose.ts';
import { holdIssue } from '@tests/fixtures/held-issue.ts';
import { hold, LOCK_WAIT, waitingLocks } from '@tests/fixtures/lock-hold.ts';
import { corpusHits, PHI_CORPUS } from '@tests/fixtures/phi-corpus.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { insertUser } from '@tests/foundation.ts';
import { SHOP_AND_KIOSK_REPOS, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, asc, eq } from 'drizzle-orm';
import { describe, type ExpectStatic, expect, test } from 'vitest';

const SLUG = 'acme/shop';
const KIOSK_SLUG = 'acme/kiosk';
const MINUTE_MS = 60_000;
const SYNC_MS = 60_000;

function prUrl(number: number, repo: string = SLUG): string {
  return `https://github.com/${repo}/pull/${number}`;
}

function ticketDeps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids, events: createTicketEvents({ onListenerError: () => undefined }) };
}

async function ticketOfIssue(h: WatcherHarness, number: number, repo: string = SLUG) {
  const [row] = await h.db
    .select({ id: tickets.id, key: tickets.key, status: workflowStatuses.key, source: tickets.source })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(and(eq(tickets.githubRepo, repo), eq(tickets.githubIssueNumber, number)));
  if (row === undefined) throw new Error(`no ticket for ${repo}#${number}`);
  return row;
}

async function statusOf(h: WatcherHarness, ticketId: string): Promise<string> {
  const [row] = await h.db
    .select({ status: workflowStatuses.key })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.id, ticketId));
  if (row === undefined) throw new Error('no ticket');
  return row.status;
}

async function linksOf(h: WatcherHarness, ticketId: string) {
  return h.db
    .select({
      kind: ticketLinks.kind,
      url: ticketLinks.url,
      number: ticketLinks.number,
      state: ticketLinks.state,
      createdBy: ticketLinks.createdBy,
    })
    .from(ticketLinks)
    .where(eq(ticketLinks.ticketId, ticketId))
    .orderBy(asc(ticketLinks.createdAt), asc(ticketLinks.number), asc(ticketLinks.url));
}

async function historyOf(h: WatcherHarness, ticketId: string, field: string) {
  return h.db
    .select({
      from: ticketHistory.fromValue,
      to: ticketHistory.toValue,
      actorKind: ticketHistory.actorKind,
      via: ticketHistory.via,
      forced: ticketHistory.forced,
    })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, field)))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
}

async function commentsOf(h: WatcherHarness, ticketId: string): Promise<string[]> {
  const rows = await h.db
    .select({ body: ticketComments.body })
    .from(ticketComments)
    .where(eq(ticketComments.ticketId, ticketId))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
  return rows.map((row) => row.body);
}

async function pullCursor(h: WatcherHarness, repo: string = SLUG) {
  const [row] = await h.db
    .select()
    .from(githubMirrorCursors)
    .where(and(eq(githubMirrorCursors.repo, repo), eq(githubMirrorCursors.resource, 'pulls')));
  if (row === undefined) throw new Error(`no pulls cursor for ${repo}`);
  return row;
}

function listCalls(h: WatcherHarness, resource: 'issues' | 'pulls', repo: string = SLUG) {
  const fake = repo === KIOSK_SLUG ? h.kiosk : h.fake;
  return fake.calls.filter((call) => call.method === 'GET' && call.path === `/repos/${repo}/${resource}`);
}

async function setRole(h: WatcherHarness, key: string, role: 'in_review' | null): Promise<void> {
  await h.db.update(workflowStatuses).set({ lifecycleRole: role }).where(eq(workflowStatuses.key, key));
}

async function evidenceOf(h: WatcherHarness, number: number, repo: string = SLUG) {
  const [row] = await h.db
    .select()
    .from(pullEvidence)
    .where(and(eq(pullEvidence.repo, repo), eq(pullEvidence.number, number)));
  if (row === undefined) throw new Error(`no evidence for ${repo}#${number}`);
  return row;
}

async function evidenceRowCount(h: WatcherHarness): Promise<number> {
  return (await h.db.select({ id: pullEvidence.id }).from(pullEvidence)).length;
}

const PASSED = { status: 'completed', conclusion: 'success' } as const;
const RUNNING = { status: 'in_progress', conclusion: null } as const;
const EVIDENCE_MS = 5 * MINUTE_MS;

function openPull(h: WatcherHarness, body: (issue: number) => string = (issue) => `Closes #${issue}`) {
  const issue = h.fake.seedIssue({ title: 'Checkout fails', body: 'details' });
  const pull = h.fake.seedPull({ title: 'fix: checkout', files: [], merged: false, body: body(issue.number) });
  return { issue, pull };
}

function evidenceCalls(h: WatcherHarness, fake = h.fake) {
  return fake.calls
    .filter((call) => /\/(status|check-runs|reviews|graphql)$/.test(call.path))
    .map((call) => `${call.method} ${call.path.replace(/commits\/[0-9a-f]{40}/, 'commits/<sha>')}`);
}

async function heldErrorTicket(h: WatcherHarness) {
  await h.ingest([erroredSpanEvent()]);
  const issue = h.fake.seedIssue({ title: 'Issue the desk filed in the past', body: 'details' });
  await holdIssue(h, { key: 'DESK-1', number: issue.number });
  return { issue, watcher: h.watcher({ options: { syncIntervalMs: SYNC_MS } }) };
}

async function trackReleases(h: WatcherHarness): Promise<void> {
  const listed = await listReleaseEnvironments({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS });
  await holdRepos(h.db, [SLUG], { name: 'shop' });
  const result = await saveEnvironments(
    { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
    listed.map((view) => ({
      ...inputOf(view),
      versionUrl: `https://${view.key}.example.test/api/config`,
      repo: SLUG,
      enabled: true,
    })),
  );
  if (result.status !== 'ok') throw new Error(`track releases: ${result.status}`);
}

describe('pull request links', () => {
  test.concurrent(
    'an open pull request that closes a mirrored issue links its ticket and moves it forward to in review',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Checkout fails', body: 'details' });
        const pull = h.fake.seedPull({
          title: 'fix: checkout',
          files: [],
          merged: false,
          body: `Closes #${issue.number}`,
        });

        const outcome = await h.mirror().pass();

        const ticket = await ticketOfIssue(h, issue.number);
        expect(outcome).toMatchObject({
          status: 'ok',
          tally: { created: 1, pullsRead: 1, pullsLinked: 1, movedToReview: 1, pullsUnlinked: 0 },
        });
        expect(ticket.status).toBe('in-review');
        expect(await linksOf(h, ticket.id)).toEqual([
          { kind: 'pr', url: prUrl(pull.number), number: pull.number, state: 'open', createdBy: 'github' },
        ]);
        expect(await historyOf(h, ticket.id, 'link')).toEqual([
          {
            from: null,
            to: { kind: 'pr', url: prUrl(pull.number), state: 'open' },
            actorKind: 'github',
            via: 'github',
            forced: false,
          },
        ]);
        expect(await historyOf(h, ticket.id, 'status')).toEqual([
          { from: 'backlog', to: 'in-review', actorKind: 'system', via: 'job', forced: true },
        ]);
        expect(await commentsOf(h, ticket.id)).toEqual([`Pull request Default #${pull.number} is open for review.`]);
        expect((await getTicket({ ...ticketDeps(h), access: SYSTEM_ACCESS }, ticket.key))?.links).toEqual([
          expect.objectContaining({ kind: 'pr', url: prUrl(pull.number), number: pull.number, state: 'open' }),
        ]);
      });
    },
  );

  test.concurrent('the branch issue/<n> links a pull request that names no keyword', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'Branch named', body: 'details' });
      const pull = h.fake.seedPull({
        title: 'wip',
        files: [],
        merged: false,
        headRef: `issue/${issue.number}-retry-the-upload`,
        body: 'No keyword here',
      });

      await h.mirror().pass();

      const ticket = await ticketOfIssue(h, issue.number);
      expect(ticket.status).toBe('in-review');
      expect((await linksOf(h, ticket.id)).map((link) => link.url)).toEqual([prUrl(pull.number)]);
    });
  });

  test.concurrent('a reference in a comment, a code block or inline code, or to no ticket, links nothing', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'Not referenced', body: 'details' });
      h.fake.seedPull({
        title: 'hidden',
        files: [],
        merged: false,
        body: [
          `<!-- Closes #${issue.number} -->`,
          '```',
          `Closes #${issue.number}`,
          '```',
          `use \`Fixes #${issue.number}\` here`,
          'Closes #9999',
          `See #${issue.number}`,
        ].join('\n'),
      });

      const outcome = await h.mirror().pass();

      const ticket = await ticketOfIssue(h, issue.number);
      expect(outcome).toMatchObject({ tally: { pullsRead: 1, pullsLinked: 0, movedToReview: 0 } });
      expect(ticket.status).toBe('backlog');
      expect(await linksOf(h, ticket.id)).toEqual([]);
    });
  });

  test.concurrent('one pull request for several issues links and moves every one of them', async () => {
    await withWatcher(async (h) => {
      const first = h.fake.seedIssue({ title: 'First', body: 'a' });
      const second = h.fake.seedIssue({ title: 'Second', body: 'b' });
      const third = h.fake.seedIssue({ title: 'Third', body: 'c' });
      const pull = h.fake.seedPull({
        title: 'fix: several',
        files: [],
        merged: false,
        body: `Closes #${first.number}, fixes #${second.number}`,
        headRef: `issue/${third.number}`,
      });

      const outcome = await h.mirror().pass();

      expect(outcome).toMatchObject({ tally: { pullsLinked: 3, movedToReview: 3 } });
      for (const issue of [first, second, third]) {
        const ticket = await ticketOfIssue(h, issue.number);
        expect(ticket.status).toBe('in-review');
        expect((await linksOf(h, ticket.id)).map((link) => link.url)).toEqual([prUrl(pull.number)]);
      }
    });
  });

  test.concurrent(
    'one issue with several pull requests shows all of them and stays in review while any is open',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Needs two pull requests', body: 'details' });
        const body = `Refs #${issue.number}`;
        const first = h.fake.seedPull({ title: 'part one', files: [], merged: false, body });
        const second = h.fake.seedPull({ title: 'part two', files: [], merged: false, body });
        const mirror = h.mirror();
        await mirror.pass();
        const ticket = await ticketOfIssue(h, issue.number);

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdatePull(first.number, { state: 'closed' });
        await mirror.pass();

        expect(await statusOf(h, ticket.id)).toBe('in-review');
        expect((await linksOf(h, ticket.id)).map((link) => [link.number, link.state])).toEqual([
          [first.number, 'closed'],
          [second.number, 'open'],
        ]);
        expect((await historyOf(h, ticket.id, 'status')).map((row) => row.to)).toEqual(['in-review']);
      });
    },
  );

  test.concurrent('a draft links without moving, and the move comes when it is marked ready', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'Draft first', body: 'details' });
      const pull = h.fake.seedPull({
        title: 'wip',
        files: [],
        merged: false,
        draft: true,
        body: `Closes #${issue.number}`,
      });
      const mirror = h.mirror();

      await mirror.pass();
      const ticket = await ticketOfIssue(h, issue.number);
      expect(ticket.status).toBe('backlog');
      expect((await linksOf(h, ticket.id)).map((link) => link.state)).toEqual(['draft']);

      h.clock.advance(MINUTE_MS);
      h.fake.humanUpdatePull(pull.number, { draft: false });
      const outcome = await mirror.pass();

      expect(outcome).toMatchObject({ tally: { pullsRestated: 1, movedToReview: 1 } });
      expect(await statusOf(h, ticket.id)).toBe('in-review');
      expect((await linksOf(h, ticket.id)).map((link) => link.state)).toEqual(['open']);
      expect(await historyOf(h, ticket.id, 'link_state')).toEqual([
        {
          from: { url: prUrl(pull.number), state: 'draft' },
          to: { url: prUrl(pull.number), state: 'open' },
          actorKind: 'github',
          via: 'github',
          forced: false,
        },
      ]);
    });
  });

  test.concurrent('a pull request closed unmerged is state closed and the ticket does not move back', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'Abandoned attempt', body: 'details' });
      const pull = h.fake.seedPull({ title: 'attempt', files: [], merged: false, body: `Closes #${issue.number}` });
      const mirror = h.mirror();
      await mirror.pass();
      const ticket = await ticketOfIssue(h, issue.number);

      h.clock.advance(MINUTE_MS);
      h.fake.humanUpdatePull(pull.number, { state: 'closed' });
      await mirror.pass();

      expect(await statusOf(h, ticket.id)).toBe('in-review');
      expect((await linksOf(h, ticket.id)).map((link) => link.state)).toEqual(['closed']);
      expect((await historyOf(h, ticket.id, 'status')).map((row) => row.to)).toEqual(['in-review']);
    });
  });

  test.concurrent('a merged pull request is state merged and moves nothing, even from the first read', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'Merged before the desk looked', body: 'details' });
      const pull = h.fake.seedPull({ title: 'fix', files: [], body: `Closes #${issue.number}` });

      const outcome = await h.mirror().pass();

      const ticket = await ticketOfIssue(h, issue.number);
      expect(outcome).toMatchObject({ tally: { pullsLinked: 1, movedToReview: 0 } });
      expect(ticket.status).toBe('backlog');
      expect(await linksOf(h, ticket.id)).toEqual([expect.objectContaining({ number: pull.number, state: 'merged' })]);
    });
  });

  test.concurrent(
    'a body edit that drops the reference marks the link unlinked and keeps it, and adding it back relinks',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Reference comes and goes', body: 'details' });
        const pull = h.fake.seedPull({ title: 'fix', files: [], merged: false, body: `Closes #${issue.number}` });
        const mirror = h.mirror();
        await mirror.pass();
        const ticket = await ticketOfIssue(h, issue.number);

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdatePull(pull.number, { body: 'No reference any more' });
        const dropped = await mirror.pass();

        expect(dropped).toMatchObject({ tally: { pullsUnlinked: 1, movedToReview: 0 } });
        expect(await linksOf(h, ticket.id)).toEqual([
          expect.objectContaining({ number: pull.number, state: 'unlinked' }),
        ]);
        expect(await statusOf(h, ticket.id)).toBe('in-review');
        expect((await historyOf(h, ticket.id, 'link_state')).map((row) => row.to)).toEqual([
          { url: prUrl(pull.number), state: 'unlinked' },
        ]);

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdatePull(pull.number, { body: `Closes #${issue.number} again` });
        await mirror.pass();

        expect(await linksOf(h, ticket.id)).toEqual([expect.objectContaining({ number: pull.number, state: 'open' })]);
      });
    },
  );

  test.concurrent('a link a person added by hand keeps its state when the body names no ticket', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'Linked by hand', body: 'details' });
      const pull = h.fake.seedPull({ title: 'unrelated body', files: [], merged: false, body: 'nothing to see' });
      const mirror = h.mirror();
      await mirror.pass();
      const ticket = await ticketOfIssue(h, issue.number);
      await addLink(
        { ...ticketDeps(h), access: SYSTEM_ACCESS },
        {
          key: ticket.key,
          kind: 'pr',
          url: prUrl(pull.number),
          number: pull.number,
          state: 'wip',
          actor: SYSTEM_JOB_ACTOR,
        },
      );

      h.clock.advance(MINUTE_MS);
      h.fake.humanUpdatePull(pull.number, { title: 'renamed' });
      await mirror.pass();

      expect(await linksOf(h, ticket.id)).toEqual([expect.objectContaining({ state: 'wip', createdBy: 'system' })]);
      expect(await historyOf(h, ticket.id, 'link_state')).toEqual([]);
    });
  });

  test.concurrent('the move only goes forward from a working status, never from a later or a done one', async () => {
    await withWatcher(async (h) => {
      const starts = ['backlog', 'ready', 'in-progress', 'in-review', 'fix-merged', 'ready-on-dev', 'closed'];
      const issues = starts.map((key) => h.fake.seedIssue({ title: `Starts in ${key}`, body: 'details' }));
      const mirror = h.mirror();
      await mirror.pass();
      for (const [index, issue] of issues.entries()) {
        const ticket = await ticketOfIssue(h, issue.number);
        const to = starts[index] ?? 'backlog';
        if (to !== 'backlog') {
          const moved = await moveTicket(
            { ...ticketDeps(h), access: SYSTEM_ACCESS },
            {
              key: ticket.key,
              to,
              force: true,
              comment: null,
              actor: SYSTEM_JOB_ACTOR,
            },
          );
          if (moved.status !== 'moved') throw new Error(`${to}: ${moved.status}`);
        }
        h.fake.seedPull({ title: `pr for ${to}`, files: [], merged: false, body: `Closes #${issue.number}` });
      }

      h.clock.advance(MINUTE_MS);
      await mirror.pass();

      const after = await Promise.all(
        issues.map(async (issue) => {
          const ticket = await ticketOfIssue(h, issue.number);
          return [ticket.status, (await linksOf(h, ticket.id)).map((link) => link.state)];
        }),
      );
      expect(after).toEqual([
        ['in-review', ['open']],
        ['in-review', ['open']],
        ['in-review', ['open']],
        ['in-review', ['open']],
        ['fix-merged', ['open']],
        ['ready-on-dev', ['open']],
        ['closed', ['open']],
      ]);
    });
  });

  test.concurrent(
    'without an in_review binding the link is recorded and nothing moves, a rebinding moves to that status',
    async () => {
      await withWatcher(async (h) => {
        await setRole(h, 'in-review', null);
        const first = h.fake.seedIssue({ title: 'No binding', body: 'details' });
        h.fake.seedPull({ title: 'one', files: [], merged: false, body: `Closes #${first.number}` });
        const mirror = h.mirror();

        const unbound = await mirror.pass();

        const ticket = await ticketOfIssue(h, first.number);
        expect(unbound).toMatchObject({ tally: { pullsLinked: 1, movedToReview: 0 } });
        expect(ticket.status).toBe('backlog');
        expect((await linksOf(h, ticket.id)).map((link) => link.state)).toEqual(['open']);

        await setRole(h, 'ready', 'in_review');
        const second = h.fake.seedIssue({ title: 'Renamed binding', body: 'details' });
        h.fake.seedPull({ title: 'two', files: [], merged: false, body: `Closes #${second.number}` });
        h.clock.advance(MINUTE_MS);
        await mirror.pass();

        expect(await statusOf(h, (await ticketOfIssue(h, second.number)).id)).toBe('ready');
        expect(await statusOf(h, ticket.id)).toBe('backlog');

        const third = h.fake.seedIssue({ title: 'Already past the rebound status', body: 'details' });
        h.clock.advance(MINUTE_MS);
        await mirror.pass();
        const later = await ticketOfIssue(h, third.number);
        await moveTicket(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            key: later.key,
            to: 'in-progress',
            force: true,
            comment: null,
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        h.fake.seedPull({ title: 'three', files: [], merged: false, body: `Closes #${third.number}` });
        h.clock.advance(MINUTE_MS);
        await mirror.pass();

        expect(await statusOf(h, later.id)).toBe('in-progress');
        expect((await linksOf(h, later.id)).map((link) => link.state)).toEqual(['open']);
      });
    },
  );

  test.concurrent('without a status for merged fixes a merged fix closes its ticket', async () => {
    await withWatcher(async (h) => {
      await trackReleases(h);
      await setRole(h, 'fix-merged', null);
      const desk = await deskTicket(h);
      h.fake.seedPull({ title: 'fix', files: [], body: `Closes: ${desk.key}` });

      await h.mirror().pass();

      expect(await statusOf(h, desk.id)).toBe('closed');
    });
  });

  test.concurrent('without a status to close into, a merged fix moves no ticket', async () => {
    await withWatcher(async (h) => {
      await h.db.update(workflowStatuses).set({ lifecycleRole: null });
      await h.db.update(workflowStatuses).set({ boardVisibility: 'archive' }).where(eq(workflowStatuses.key, 'closed'));
      const desk = await deskTicket(h);
      h.fake.seedPull({ title: 'fix', files: [], body: `Closes: ${desk.key}` });

      await h.mirror().pass();

      expect(await statusOf(h, desk.id)).toBe('backlog');
      expect((await linksOf(h, desk.id)).map((link) => link.state)).toEqual(['merged']);
    });
  });

  test.concurrent('a renamed in review status is found by its role, not its key or its name', async () => {
    await withWatcher(async (h) => {
      await h.db.update(workflowStatuses).set({ name: 'Code review' }).where(eq(workflowStatuses.key, 'in-review'));
      const issue = h.fake.seedIssue({ title: 'Renamed status', body: 'details' });
      h.fake.seedPull({ title: 'fix', files: [], merged: false, body: `Closes #${issue.number}` });

      await h.mirror().pass();

      expect(await statusOf(h, (await ticketOfIssue(h, issue.number)).id)).toBe('in-review');
    });
  });

  test.concurrent('a cross-repository reference links only the ticket of that repository and number', async () => {
    await withWatcher(async (h) => {
      const own = h.fake.seedIssue({ title: 'Own issue one', body: 'details' });
      const kiosk = h.kiosk.seedIssue({ title: 'Kiosk issue one', body: 'details' });
      expect(own.number).toBe(kiosk.number);
      const fromOwn = h.fake.seedPull({
        title: 'crosses over',
        files: [],
        merged: false,
        body: `Closes ACME/Kiosk#${kiosk.number}, closes other-org/other-repo#${own.number}`,
      });
      const fromKiosk = h.kiosk.seedPull({
        title: 'plain number',
        files: [],
        merged: false,
        body: `Closes #${kiosk.number}`,
      });

      await h.mirror({ repos: SHOP_AND_KIOSK_REPOS }).pass();

      const ownTicket = await ticketOfIssue(h, own.number);
      const kioskTicket = await ticketOfIssue(h, kiosk.number, KIOSK_SLUG);
      expect(await linksOf(h, ownTicket.id)).toEqual([]);
      expect(ownTicket.status).toBe('backlog');
      expect((await linksOf(h, kioskTicket.id)).map((link) => link.url).sort()).toEqual(
        [prUrl(fromOwn.number), prUrl(fromKiosk.number, KIOSK_SLUG)].sort(),
      );
      expect(kioskTicket.status).toBe('in-review');
    });
  });

  test.concurrent(
    'an error ticket links through the number of the issue the desk filed in the past, and the pull request that closes it moves it on to fix merged',
    async () => {
      await withWatcher(async (h) => {
        await trackReleases(h);
        const { issue, watcher } = await heldErrorTicket(h);
        const pull = h.fake.seedPull({
          title: 'fix(backend): handle it',
          files: [],
          merged: false,
          body: `Fixes #${issue.number}`,
        });
        const mirror = h.mirror();

        const outcome = await mirror.pass();

        const ticket = await ticketOfIssue(h, issue.number);
        expect(outcome).toMatchObject({ tally: { created: 0, pullsLinked: 1, movedToReview: 1, fixesMerged: 0 } });
        expect(ticket.source).toBe('error');
        expect(ticket.status).toBe('in-review');

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdatePull(pull.number, { merged: true });
        h.fake.closeByPull(issue.number, pull.number);
        h.clock.advance(SYNC_MS);
        await watcher.tick();
        const merged = await mirror.pass();

        expect(merged).toMatchObject({ tally: { pullsRestated: 1, fixesMerged: 0 } });
        expect(await statusOf(h, ticket.id)).toBe('fix-merged');
        expect(await h.db.select().from(ticketFixes)).toEqual([
          expect.objectContaining({ prNumber: pull.number, source: 'close_commit' }),
        ]);
        expect((await linksOf(h, ticket.id)).map((link) => link.state)).toEqual(['merged']);
        expect(h.issueCreates()).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a link the mirror made is no fix candidate: only the pull request that closed the issue is recorded as a fix',
    async () => {
      await withWatcher(async (h) => {
        await trackReleases(h);
        const { issue, watcher } = await heldErrorTicket(h);
        const related = h.fake.seedPull({ title: 'related work', files: [], body: `Refs #${issue.number}` });
        const closer = h.fake.seedPull({ title: 'the fix', files: [], body: 'no keyword' });
        await h.mirror().pass();
        h.fake.closeByPull(issue.number, closer.number);

        h.clock.advance(SYNC_MS);
        await watcher.tick();

        const ticket = await ticketOfIssue(h, issue.number);
        expect((await linksOf(h, ticket.id)).map((link) => link.number)).toEqual([related.number]);
        expect((await h.db.select().from(ticketFixes)).map((fix) => fix.prNumber)).toEqual([closer.number]);
      });
    },
  );

  test.concurrent('the watcher tick runs the pulls pass with the issues pass', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'Through the tick', body: 'details' });
      const pull = h.fake.seedPull({ title: 'fix', files: [], merged: false, body: `Closes #${issue.number}` });
      const watcher = h.watcher({ mirror: h.mirror(), options: { mirrorIntervalMs: SYNC_MS } });

      await watcher.tick();

      const ticket = await ticketOfIssue(h, issue.number);
      expect(ticket.status).toBe('in-review');
      expect((await linksOf(h, ticket.id)).map((link) => link.number)).toEqual([pull.number]);
    });
  });
});

const BUG: DeskTicketInput = {
  type: 'bug',
  title: 'The export button does nothing',
  summary: 'Pressing export on the list changes nothing.',
  reproduction: '1. Open the list. 2. Press export.',
  expectedResult: 'A file is downloaded.',
  environments: ['dev', 'staging'],
  component: 'billing',
  severity: 'S3',
};

async function deskTicket(h: WatcherHarness): Promise<{ id: string; key: string }> {
  const created = await createDeskTicket(
    { ...ticketDeps(h), redact: h.redact, access: SYSTEM_ACCESS },
    BUG,
    SYSTEM_JOB_ACTOR,
  );
  if (created.status !== 'created') throw new Error(created.status);
  return { id: created.ticket.id, key: created.ticket.key };
}

async function ticketOfKey(h: WatcherHarness, key: string) {
  const [row] = await h.db
    .select({ id: tickets.id, key: tickets.key, status: workflowStatuses.key, closedAt: tickets.closedAt })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

async function errorTicketOfIngest(h: WatcherHarness, naturalKey: string) {
  const [key] = await h.ingest([erroredSpanEvent({ naturalKey, operation: `flow.${naturalKey}` })]);
  return ticketOfKey(h, key ?? '');
}

function githubWrites(h: WatcherHarness) {
  return [h.fake, h.kiosk].flatMap((fake) =>
    fake.calls.filter(
      (call) => call.method !== 'GET' && !call.path.endsWith('/access_tokens') && call.path !== '/graphql',
    ),
  );
}

describe('a pull request names a desk ticket by its key', () => {
  test.concurrent(
    'an open pull request links a hand-filed ticket and an error ticket that have no GitHub issue, by the title or the branch',
    async () => {
      await withWatcher(async (h) => {
        const desk = await deskTicket(h);
        const error = await errorTicketOfIngest(h, 'first');
        const titled = h.fake.seedPull({
          title: `fix(frontend): export button (${desk.key})`,
          files: [],
          merged: false,
        });
        const branched = h.fake.seedPull({
          title: 'handle the failure',
          files: [],
          merged: false,
          headRef: `fix/${error.key.toLowerCase()}-handle`,
        });

        const outcome = await h.mirror().pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { pullsRead: 2, pullsLinked: 2, movedToReview: 2 } });
        expect(await linksOf(h, desk.id)).toEqual([
          { kind: 'pr', url: prUrl(titled.number), number: titled.number, state: 'open', createdBy: 'github' },
        ]);
        expect(await linksOf(h, error.id)).toEqual([
          { kind: 'pr', url: prUrl(branched.number), number: branched.number, state: 'open', createdBy: 'github' },
        ]);
        expect(await statusOf(h, desk.id)).toBe('in-review');
        expect(await statusOf(h, error.id)).toBe('in-review');
        expect(await commentsOf(h, desk.id)).toEqual([`Pull request Default #${titled.number} is open for review.`]);
        expect(githubWrites(h)).toEqual([]);
        expect(await h.db.select().from(issuePublications)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a merged pull request that fixes a ticket by key records the fix and moves it to fix merged in the same pass',
    async () => {
      await withWatcher(async (h) => {
        await trackReleases(h);
        const desk = await deskTicket(h);
        const pull = h.fake.seedPull({ title: 'fix: export button', files: [], body: `Fixes ${desk.key}` });

        const outcome = await h.mirror().pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { pullsLinked: 1, movedToReview: 0, fixesMerged: 1 } });
        expect(await statusOf(h, desk.id)).toBe('fix-merged');
        expect(await h.db.select().from(ticketFixes)).toEqual([
          expect.objectContaining({
            ticketId: desk.id,
            repo: SLUG,
            prNumber: pull.number,
            source: 'pr_link',
            mergeSha: pull.mergeCommitSha,
            mergedAt: h.clock.toDate(h.clock.parseIso(pull.mergedAt ?? '')),
          }),
        ]);
        expect(await commentsOf(h, desk.id)).toEqual([`Fix merged: shop #${pull.number}.`]);
        expect((await linksOf(h, desk.id)).map((link) => link.state)).toEqual(['merged']);

        const again = await h.mirror().pass();

        expect(again).toMatchObject({ tally: { pullsLinked: 0, pullsRestated: 0, fixesMerged: 0 } });
        expect(await h.db.select().from(ticketFixes)).toHaveLength(1);
        expect(githubWrites(h)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'without a release lifecycle the merge sends the ticket to done at the time the pull request merged',
    async () => {
      await withWatcher(async (h) => {
        const desk = await deskTicket(h);
        h.clock.advance(5 * MINUTE_MS);
        const pull = h.fake.seedPull({ title: `fix: export button (${desk.key})`, files: [] });
        h.clock.advance(5 * MINUTE_MS);

        const outcome = await h.mirror().pass();

        expect(outcome).toMatchObject({ tally: { pullsLinked: 1, fixesMerged: 1 } });
        const closed = await ticketOfKey(h, desk.key);
        expect(closed.status).toBe('closed');
        expect(closed.closedAt).toEqual(h.clock.toDate(h.clock.parseIso(pull.mergedAt ?? '')));
        expect(await h.db.select().from(ticketFixes)).toEqual([]);
        expect(await commentsOf(h, desk.id)).toEqual([`Fix merged: Default #${pull.number}.`]);
      });
    },
  );

  test.concurrent(
    'a closing keyword, the bare key in the title and the branch fix, a refs line or the bare key in the body only link',
    async () => {
      await withWatcher(async (h) => {
        await trackReleases(h);
        const keyword = await deskTicket(h);
        const title = await deskTicket(h);
        const branch = await deskTicket(h);
        const refs = await deskTicket(h);
        const bare = await deskTicket(h);
        const lowercase = await deskTicket(h);
        h.fake.seedPull({ title: 'one', files: [], body: `Closes: ${keyword.key}` });
        h.fake.seedPull({ title: `two (${title.key})`, files: [] });
        h.fake.seedPull({ title: 'three', files: [], headRef: `${branch.key.toLowerCase()}-handle` });
        h.fake.seedPull({ title: 'four', files: [], body: `refs ${refs.key}` });
        h.fake.seedPull({ title: 'five', files: [], body: `Part of ${bare.key}` });
        h.fake.seedPull({ title: 'six', files: [], body: `resolved ${lowercase.key.toLowerCase()}` });

        const outcome = await h.mirror().pass();

        expect(outcome).toMatchObject({ tally: { pullsLinked: 6, fixesMerged: 4 } });
        expect(
          await Promise.all(
            [keyword, title, branch, refs, bare, lowercase].map(
              async (ticket) => (await ticketOfKey(h, ticket.key)).status,
            ),
          ),
        ).toEqual(['fix-merged', 'fix-merged', 'fix-merged', 'backlog', 'backlog', 'fix-merged']);
        expect((await linksOf(h, refs.id)).map((link) => link.state)).toEqual(['merged']);
        expect((await linksOf(h, bare.id)).map((link) => link.state)).toEqual(['merged']);
      });
    },
  );

  test.concurrent(
    'a pull request of the mapped repository names a ticket that has no repository, and settles it by that repository',
    async () => {
      await withWatcher(async (h) => {
        await trackReleases(h);
        const desk = await deskTicket(h);
        const pull = h.kiosk.seedPull({ title: `fix: kiosk button (${desk.key})`, files: [] });

        const outcome = await h.mirror({ repos: SHOP_AND_KIOSK_REPOS }).pass();

        expect(outcome).toMatchObject({ tally: { pullsLinked: 1, fixesMerged: 1 } });
        expect(await linksOf(h, desk.id)).toEqual([
          expect.objectContaining({ url: prUrl(pull.number, KIOSK_SLUG), state: 'merged' }),
        ]);
        expect(await statusOf(h, desk.id)).toBe('closed');
        expect(await commentsOf(h, desk.id)).toEqual([`Fix merged: shop #${pull.number}.`]);
        expect(await h.db.select().from(ticketFixes)).toEqual([]);
      });
    },
  );

  test.concurrent('a key edited out of the title unlinks the ticket, and put back links it again', async () => {
    await withWatcher(async (h) => {
      const desk = await deskTicket(h);
      const pull = h.fake.seedPull({ title: `wip (${desk.key})`, files: [], merged: false });
      const mirror = h.mirror();
      await mirror.pass();
      expect((await linksOf(h, desk.id)).map((link) => link.state)).toEqual(['open']);

      h.clock.advance(MINUTE_MS);
      h.fake.humanUpdatePull(pull.number, { title: 'wip' });
      const dropped = await mirror.pass();

      expect(dropped).toMatchObject({ tally: { pullsUnlinked: 1, movedToReview: 0 } });
      expect((await linksOf(h, desk.id)).map((link) => link.state)).toEqual(['unlinked']);
      expect(await statusOf(h, desk.id)).toBe('in-review');

      h.clock.advance(MINUTE_MS);
      h.fake.humanUpdatePull(pull.number, { title: `wip again (${desk.key})` });
      const back = await mirror.pass();

      expect(back).toMatchObject({ tally: { pullsRestated: 1 } });
      expect((await linksOf(h, desk.id)).map((link) => link.state)).toEqual(['open']);
    });
  });

  test.concurrent(
    'the evidence pass keeps a link made by key, and reads the CI and reviews of that pull request',
    async () => {
      await withWatcher(async (h) => {
        const desk = await deskTicket(h);
        const pull = h.fake.seedPull({ title: `fix: export button (${desk.key})`, files: [], merged: false });
        h.fake.setChecks(pull.headSha, { runs: [PASSED] });
        h.fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
        await h.mirror().pass();

        const outcome = await h.evidence().pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { refreshed: 1, failed: 0 } });
        expect((await linksOf(h, desk.id)).map((link) => link.state)).toEqual(['open']);
        expect(await statusOf(h, desk.id)).toBe('in-review');
        expect(await evidenceOf(h, pull.number)).toMatchObject({
          referencedTickets: [{ key: desk.key, fixing: true }],
          ciVerdict: 'success',
          reviewDecision: 'approved',
        });
        expect((await getTicket({ ...ticketDeps(h), access: SYSTEM_ACCESS }, desk.key))?.links).toEqual([
          expect.objectContaining({
            kind: 'pr',
            evidence: expect.objectContaining({ checks: expect.objectContaining({ verdict: 'success' }) }),
          }),
        ]);
      });
    },
  );

  test.concurrent('a key in a code block or inline code of a pull request text links nothing', async () => {
    await withWatcher(async (h) => {
      const desk = await deskTicket(h);
      h.fake.seedPull({
        title: `use \`${desk.key}\` as the example`,
        files: [],
        merged: false,
        body: ['```', `Fixes ${desk.key}`, '```', `<!-- Fixes ${desk.key} -->`].join('\n'),
      });

      const outcome = await h.mirror().pass();

      expect(outcome).toMatchObject({ tally: { pullsRead: 1, pullsLinked: 0, movedToReview: 0 } });
      expect(await linksOf(h, desk.id)).toEqual([]);
      expect(await statusOf(h, desk.id)).toBe('backlog');
    });
  });
});

describe('the pulls cursor', () => {
  test.concurrent(
    'the first run reads every open pull request and the ones updated in the last 90 days, no older closed one',
    async () => {
      await withWatcher(async (h) => {
        const issues = Array.from({ length: 5 }, (_, index) =>
          h.fake.seedIssue({ title: `Issue ${index + 1}`, body: 'details' }),
        );
        const now = h.clock.now();
        const at = (days: number) => h.clock.set(now.subtract({ hours: days * 24 }));
        const seed = (index: number, input: { merged: boolean; state?: 'open' | 'closed' }) =>
          h.fake.seedPull({
            title: `pr ${index}`,
            files: [],
            body: `Closes #${issues[index]?.number}`,
            ...input,
          });
        at(120);
        const oldOpen = seed(0, { merged: false });
        const oldMerged = seed(1, { merged: true });
        at(30);
        const recentMerged = seed(2, { merged: true });
        const recentClosed = seed(3, { merged: false, state: 'closed' });
        at(0);
        const fresh = seed(4, { merged: false });
        h.clock.set(now);

        await h.mirror().pass();

        const states = new Map<number, string>();
        for (const [index, issue] of issues.entries()) {
          const ticket = await ticketOfIssue(h, issue.number);
          const [link] = await linksOf(h, ticket.id);
          states.set(index, link?.state ?? 'none');
        }
        expect([...states.values()]).toEqual(['open', 'none', 'merged', 'closed', 'open']);
        expect([oldOpen, oldMerged, recentMerged, recentClosed, fresh].map((pull) => pull.number)).toHaveLength(5);
        expect(await pullCursor(h)).toMatchObject({ bootstrapState: 'done', bootstrapPage: null, lastError: null });
      });
    },
  );

  test.concurrent(
    'later runs stop at the cursor, re-read the overlap once, and a run with no change reads one page and answers 304',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Quiet', body: 'details' });
        const pull = h.fake.seedPull({ title: 'fix', files: [], merged: false, body: `Closes #${issue.number}` });
        const mirror = h.mirror();
        await mirror.pass();

        h.clock.advance(MINUTE_MS);
        const overlap = await mirror.pass();
        expect(overlap).toMatchObject({ tally: { pullPages: 1, pullsRead: 1, pullsLinked: 0, pullsRestated: 0 } });

        h.clock.advance(MINUTE_MS);
        const before = listCalls(h, 'pulls').length;
        const quiet = await mirror.pass();
        const reads = listCalls(h, 'pulls').slice(before);

        expect(quiet).toMatchObject({ tally: { pullPages: 1, pullsRead: 0 } });
        expect(reads).toHaveLength(1);
        expect(reads[0]?.ifNoneMatch).not.toBeNull();
        expect(new URLSearchParams(reads[0]?.search).get('state')).toBe('all');

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdatePull(pull.number, { title: 'renamed' });
        const changed = await mirror.pass();

        expect(changed).toMatchObject({ tally: { pullsRead: 1, pullsLinked: 0, pullsRestated: 0 } });
        expect((await pullCursor(h)).since).toEqual(h.clock.nowDate());
      });
    },
  );

  test.concurrent('more than a page of pull requests is read across ticks within the shared page budget', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'Linked at the end', body: 'details' });
      const target = h.fake.seedPull({
        title: 'the oldest',
        files: [],
        merged: false,
        body: `Closes #${issue.number}`,
      });
      for (let index = 0; index < 249; index += 1) {
        h.clock.advance(1_000);
        h.fake.seedPull({ title: `filler ${index}`, files: [], merged: false, body: 'no reference' });
      }
      h.clock.advance(20 * MINUTE_MS);
      const mirror = h.mirror({ options: { maxPagesPerTick: 3 } });
      const perTick: number[] = [];

      for (let tick = 0; tick < 8; tick += 1) {
        const issuesBefore = listCalls(h, 'issues').length;
        const pullsBefore = listCalls(h, 'pulls').length;
        await mirror.pass();
        perTick.push(listCalls(h, 'issues').length - issuesBefore + listCalls(h, 'pulls').length - pullsBefore);
        h.clock.advance(MINUTE_MS);
      }

      const ticket = await ticketOfIssue(h, issue.number);
      expect(Math.max(...perTick)).toBeLessThanOrEqual(3);
      expect((await linksOf(h, ticket.id)).map((link) => link.number)).toEqual([target.number]);
      expect(await pullCursor(h)).toMatchObject({ bootstrapState: 'done', lastError: null });
    });
  });

  test.concurrent(
    'pull requests wait until the issues of the repository are bootstrapped, so a reference finds its ticket',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Imported first', body: 'details' });
        h.fake.seedPull({ title: 'fix', files: [], merged: false, body: `Closes #${issue.number}` });
        let broken = true;
        const mirror = h.mirror({
          wrapTransport: (_repo, transport) => ({
            ...transport,
            listIssues: async (options) =>
              broken ? { status: 'http_error', code: 500 } : transport.listIssues(options),
          }),
        });

        await mirror.pass();
        expect(listCalls(h, 'pulls')).toHaveLength(0);

        broken = false;
        await mirror.pass();

        expect((await linksOf(h, (await ticketOfIssue(h, issue.number)).id)).map((link) => link.state)).toEqual([
          'open',
        ]);
      });
    },
  );

  test.concurrent(
    'a rate limit on the pull list is noted on the cursor of the repository and the next run goes on',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Rate limited', body: 'details' });
        h.fake.seedPull({ title: 'fix', files: [], merged: false, body: `Closes #${issue.number}` });
        let limited = true;
        const mirror = h.mirror({
          wrapTransport: (_repo, transport) => ({
            ...transport,
            listPulls: async (options) =>
              limited ? { status: 'rate_limited', retryAfterMs: 4_000 } : transport.listPulls(options),
          }),
        });

        const first = await mirror.pass();

        expect(first).toMatchObject({ status: 'ok', tally: { created: 1, pullsLinked: 0 } });
        expect((await pullCursor(h)).lastError).toBe('rate_limited');
        expect(await linksOf(h, (await ticketOfIssue(h, issue.number)).id)).toEqual([]);

        limited = false;
        const second = await mirror.pass();

        expect(second).toMatchObject({ status: 'ok', tally: { pullsLinked: 1 } });
        expect((await pullCursor(h)).lastError).toBeNull();
      });
    },
  );

  test.concurrent(
    'a pull list the App cannot read stops only the pulls: one error line per code, issues go on, recovery is logged',
    async () => {
      await withWatcher(async (h) => {
        h.fake.seedIssue({ title: 'First', body: 'details' });
        let denied = true;
        const mirror = h.mirror({
          wrapTransport: (_repo, transport) => ({
            ...transport,
            listPulls: async (options) => (denied ? { status: 'http_error', code: 403 } : transport.listPulls(options)),
          }),
        });

        const first = await mirror.pass();
        h.fake.seedIssue({ title: 'Second', body: 'details' });
        h.clock.advance(MINUTE_MS);
        const second = await mirror.pass();

        expect(first).toMatchObject({ status: 'ok', tally: { created: 1 } });
        expect(second).toMatchObject({ status: 'ok', tally: { created: 1 } });
        expect((await pullCursor(h)).lastError).toBe('http_403');
        expect(
          h.logs.filter((line) => line.msg === 'desk mirror could not read the pull requests of a repository'),
        ).toEqual([
          expect.objectContaining({
            level: 'error',
            attributes: { 'error.source': 'github.mirror', repo: SLUG, code: 'http_403' },
          }),
        ]);

        denied = false;
        await mirror.pass();

        expect((await pullCursor(h)).lastError).toBeNull();
        expect(h.logs.map((line) => line.msg)).toContain('desk mirror read the pull requests of a repository again');
      });
    },
  );
});

describe('pull request text stays out of the desk', () => {
  test.concurrent(
    'a title and body full of patient data are never stored or logged, the link still forms',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Billing', body: 'details' });
        const text = corpusPullRequest(PHI_CORPUS);
        const pull = h.fake.seedPull({
          title: text.title,
          files: [],
          merged: false,
          body: text.body.replace('#123', `#${issue.number}`),
          author: 'erika-mustermann',
          headRef: `issue/${issue.number}-${PHI_CORPUS[0]?.replaceAll(' ', '-')}`,
        });
        expect(corpusHits(JSON.stringify([text.title, text.body]))).not.toEqual([]);

        await h.mirror().pass();
        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdatePull(pull.number, { draft: true });
        await h.mirror().pass();

        const ticket = await ticketOfIssue(h, issue.number);
        expect((await linksOf(h, ticket.id)).map((link) => link.number)).toEqual([pull.number]);
        const stored = JSON.stringify([
          await h.db.select().from(tickets),
          await h.db.select().from(ticketHistory),
          await h.db.select().from(ticketLinks),
          await h.db.select().from(ticketComments),
          await h.db.select().from(githubMirrorCursors),
          h.logs,
        ]);
        expect(corpusHits(stored)).toEqual([]);
        expect(stored).not.toContain(text.title);
      });
    },
  );
});

describe('pull request evidence', () => {
  test.concurrent(
    'refreshes the CI, review and closing issues of a linked open pull request, and the ticket readers show them',
    async () => {
      await withWatcher(async (h) => {
        const { issue, pull } = openPull(h);
        h.fake.setChecks(pull.headSha, { runs: [PASSED, PASSED, { status: 'completed', conclusion: 'neutral' }] });
        h.fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
        h.fake.setClosingIssues(pull.number, [{ number: issue.number }]);
        await h.mirror().pass();

        const outcome = await h.evidence().pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { refreshed: 1, failed: 0, relinked: 0 } });
        expect(await evidenceOf(h, pull.number)).toMatchObject({
          url: prUrl(pull.number),
          state: 'open',
          headSha: pull.headSha,
          referencedIssues: [{ repo: SLUG, number: issue.number }],
          closingIssues: [{ repo: SLUG, number: issue.number }],
          ciVerdict: 'success',
          ciPassed: 3,
          ciFailed: 0,
          ciPending: 0,
          reviewDecision: 'approved',
          reviewApprovals: 1,
          reviewChangesRequested: 0,
          lastError: null,
        });
        expect(evidenceCalls(h)).toEqual([
          'GET /repos/acme/shop/commits/<sha>/status',
          'GET /repos/acme/shop/commits/<sha>/check-runs',
          `GET /repos/acme/shop/pulls/${pull.number}/reviews`,
          'POST /graphql',
        ]);
        const ticket = await ticketOfIssue(h, issue.number);
        const detail = await getTicket({ ...ticketDeps(h), access: SYSTEM_ACCESS }, ticket.key);
        const expected = {
          url: prUrl(pull.number),
          repo: SLUG,
          number: pull.number,
          state: 'open',
          headSha: pull.headSha,
          title: 'fix: checkout',
          author: { login: 'alice', person: null },
          failing: [],
          checks: { verdict: 'success', passed: 3, failed: 0, pending: 0, fetchedAt: h.clock.nowIso() },
          reviews: { decision: 'approved', approvals: 1, changesRequested: 0, fetchedAt: h.clock.nowIso() },
          closingIssues: [{ repo: SLUG, number: issue.number }],
          error: null,
          staleSince: null,
          staleReason: null,
        };
        expect(detail?.links).toEqual([expect.objectContaining({ kind: 'pr', evidence: expected })]);
        const listed = await listTickets(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            sort: 'key',
            direction: 'asc',
            limit: 10,
            offset: 0,
          },
        );
        expect(listed.tickets.map((item) => item.pullRequest)).toEqual([expected]);
      });
    },
  );

  test.concurrent(
    'a new head sha clears the old CI result at once and the new sha is read next, reviews stay',
    async () => {
      await withWatcher(async (h) => {
        const { issue, pull } = openPull(h);
        h.fake.setChecks(pull.headSha, { runs: [{ status: 'completed', conclusion: 'failure' }] });
        h.fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
        await h.mirror().pass();
        await h.evidence().pass();
        expect(await evidenceOf(h, pull.number)).toMatchObject({ ciVerdict: 'failure', reviewDecision: 'approved' });

        h.clock.advance(MINUTE_MS);
        const old = pull.headSha;
        const pushed = h.fake.pushCommit(pull.number);
        await h.mirror().pass();

        expect(await evidenceOf(h, pull.number)).toMatchObject({
          headSha: pushed,
          ciVerdict: null,
          ciPassed: null,
          ciFetchedAt: null,
          refreshedAt: null,
          reviewDecision: 'approved',
        });
        const ticket = await ticketOfIssue(h, issue.number);
        const cleared = (await getTicket({ ...ticketDeps(h), access: SYSTEM_ACCESS }, ticket.key))?.links[0]?.evidence;
        expect(cleared?.checks).toEqual({ verdict: 'unknown', passed: 0, failed: 0, pending: 0, fetchedAt: null });
        expect(cleared?.reviews.decision).toBe('approved');

        h.fake.setChecks(pushed, { runs: [RUNNING] });
        h.fake.calls.length = 0;
        await h.evidence().pass();

        expect(await evidenceOf(h, pull.number)).toMatchObject({ headSha: pushed, ciVerdict: 'pending', ciPending: 1 });
        expect(h.fake.calls.filter((call) => call.path.includes(old))).toEqual([]);
        expect(h.fake.calls.filter((call) => call.path.includes(pushed)).length).toBe(2);
      });
    },
  );

  test.concurrent('a result read for a head sha that moved in the meantime is dropped, not stored', async () => {
    await withWatcher(async (h) => {
      const { pull } = openPull(h);
      h.fake.setChecks(pull.headSha, { runs: [PASSED] });
      await h.mirror().pass();
      let pushed = '';
      const evidence = h.evidence({
        wrapTransport: (_repo, transport) => ({
          ...transport,
          getCommitChecks: async (sha) => {
            const read = await transport.getCommitChecks(sha);
            pushed = h.fake.pushCommit(pull.number);
            await h.mirror().pass();
            return read;
          },
        }),
      });

      const outcome = await evidence.pass();

      expect(outcome).toMatchObject({ status: 'ok', tally: { headMoved: 1, refreshed: 0 } });
      expect(await evidenceOf(h, pull.number)).toMatchObject({
        headSha: pushed,
        ciVerdict: null,
        reviewDecision: null,
        refreshedAt: null,
      });
    });
  });

  test.concurrent(
    'a dismissed review is ignored, and the decision follows the reviews on the next refresh',
    async () => {
      await withWatcher(async (h) => {
        const { pull } = openPull(h);
        h.fake.addReview(pull.number, { user: 'alice', state: 'CHANGES_REQUESTED' });
        h.fake.addReview(pull.number, { user: 'bob', state: 'COMMENTED' });
        await h.mirror().pass();
        await h.evidence().pass();
        expect(await evidenceOf(h, pull.number)).toMatchObject({
          reviewDecision: 'changes_requested',
          reviewChangesRequested: 1,
        });

        const alice = h.fake.reviews.get(pull.number)?.find((review) => review.user === 'alice');
        if (alice !== undefined) alice.state = 'DISMISSED';
        h.clock.advance(EVIDENCE_MS);
        await h.evidence().pass();

        expect(await evidenceOf(h, pull.number)).toMatchObject({
          reviewDecision: 'none',
          reviewApprovals: 0,
          reviewChangesRequested: 0,
        });
      });
    },
  );

  test.concurrent(
    'a rate limit in the middle of a refresh keeps what was read, leaves the pull request due and asks that installation nothing more until it is over',
    async () => {
      await withWatcher(async (h) => {
        const first = openPull(h);
        const second = openPull(h);
        h.fake.setChecks(first.pull.headSha, { runs: [PASSED] });
        h.fake.setChecks(second.pull.headSha, { runs: [PASSED] });
        h.fake.failWith(429, {
          headers: { 'retry-after': '90' },
          match: `GET /repos/${SLUG}/pulls/`,
        });
        const watcher = h.watcher({
          mirror: h.mirror(),
          evidence: h.evidence(),
          options: { syncIntervalMs: SYNC_MS, mirrorIntervalMs: SYNC_MS, evidenceIntervalMs: SYNC_MS },
        });

        await watcher.tick();

        const rows = await h.db.select().from(pullEvidence);
        expect(rows).toHaveLength(2);
        expect(rows.filter((row) => row.lastError === 'reviews_rate_limited')).toEqual([
          expect.objectContaining({ ciVerdict: 'success', reviewDecision: null, refreshedAt: null }),
        ]);
        expect(rows.filter((row) => row.lastError === null)).toEqual([
          expect.objectContaining({ ciVerdict: null, reviewDecision: null, refreshedAt: null }),
        ]);
        expect(evidenceCalls(h)).toEqual([
          'GET /repos/acme/shop/commits/<sha>/status',
          'GET /repos/acme/shop/commits/<sha>/check-runs',
          expect.stringMatching(/^GET \/repos\/acme\/shop\/pulls\/\d+\/reviews$/),
        ]);
        expect(h.logs.filter((line) => line.msg === 'desk pull evidence is rate limited')).toHaveLength(1);
        expect(
          h.fake.calls.filter((call) => call.method === 'GET' && call.path.startsWith(`/repos/${SLUG}/issues/`)),
        ).toEqual([]);

        h.clock.advance(5 * MINUTE_MS);
        await watcher.tick();

        expect(await h.db.select().from(pullEvidence)).toEqual([
          expect.objectContaining({ ciVerdict: 'success', reviewDecision: 'none', lastError: null }),
          expect.objectContaining({ ciVerdict: 'success', reviewDecision: 'none', lastError: null }),
        ]);
      });
    },
  );

  test.concurrent(
    'two repositories are refreshed against their own transport, numbers and closing issues',
    async () => {
      await withWatcher(async (h) => {
        const own = h.fake.seedIssue({ title: 'Own issue', body: 'details' });
        const kiosk = h.kiosk.seedIssue({ title: 'Kiosk issue', body: 'details' });
        const ownPull = h.fake.seedPull({ title: 'own fix', files: [], merged: false, body: `Closes #${own.number}` });
        const kioskPull = h.kiosk.seedPull({ title: 'kiosk fix', files: [], merged: false, body: 'No keyword' });
        expect(ownPull.number).toBe(kioskPull.number);
        h.fake.setChecks(ownPull.headSha, { runs: [PASSED] });
        h.kiosk.setChecks(kioskPull.headSha, { runs: [{ status: 'completed', conclusion: 'failure' }] });
        h.kiosk.addReview(kioskPull.number, { user: 'bob', state: 'APPROVED' });
        h.kiosk.setClosingIssues(kioskPull.number, [
          { number: kiosk.number },
          { repo: SLUG, number: own.number },
          { repo: 'other-org/other-repo', number: 3 },
        ]);
        await h.mirror({ repos: SHOP_AND_KIOSK_REPOS }).pass();
        const evidence = h.evidence({ repos: SHOP_AND_KIOSK_REPOS });

        const first = await evidence.pass();

        expect(first).toMatchObject({ status: 'ok', tally: { refreshed: 2, relinked: 2 } });
        expect(await evidenceOf(h, ownPull.number)).toMatchObject({
          ciVerdict: 'success',
          reviewDecision: 'none',
          closingIssues: [],
        });
        expect(await evidenceOf(h, kioskPull.number, KIOSK_SLUG)).toMatchObject({
          ciVerdict: null,
          refreshedAt: null,
          closingIssues: [
            { repo: KIOSK_SLUG, number: kiosk.number },
            { repo: SLUG, number: own.number },
            { repo: 'other-org/other-repo', number: 3 },
          ],
        });
        expect(evidenceCalls(h, h.kiosk)).toEqual(['POST /graphql']);

        const second = await evidence.pass();

        expect(second).toMatchObject({ status: 'ok', tally: { refreshed: 1, relinked: 0 } });
        expect(await evidenceOf(h, kioskPull.number, KIOSK_SLUG)).toMatchObject({
          ciVerdict: 'failure',
          reviewDecision: 'approved',
        });
        expect(evidenceCalls(h, h.kiosk)).toHaveLength(5);
        expect(evidenceCalls(h)).toHaveLength(4);
        const ownTicket = await ticketOfIssue(h, own.number);
        const kioskTicket = await ticketOfIssue(h, kiosk.number, KIOSK_SLUG);
        expect((await linksOf(h, ownTicket.id)).map((link) => link.url).sort()).toEqual(
          [prUrl(ownPull.number), prUrl(kioskPull.number, KIOSK_SLUG)].sort(),
        );
        expect((await linksOf(h, kioskTicket.id)).map((link) => link.url)).toEqual([
          prUrl(kioskPull.number, KIOSK_SLUG),
        ]);
      });
    },
  );

  test.concurrent('data older than 30 minutes shows unknown with its age, never the stale verdict', async () => {
    await withWatcher(async (h) => {
      const { issue, pull } = openPull(h);
      h.fake.setChecks(pull.headSha, { runs: [PASSED] });
      h.fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
      await h.mirror().pass();
      await h.evidence().pass();
      const fetchedAt = h.clock.nowIso();
      const ticket = await ticketOfIssue(h, issue.number);

      h.clock.advance(30 * MINUTE_MS);
      const atLimit = (await getTicket({ ...ticketDeps(h), access: SYSTEM_ACCESS }, ticket.key))?.links[0]?.evidence;
      h.clock.advance(MINUTE_MS);
      const stale = (await getTicket({ ...ticketDeps(h), access: SYSTEM_ACCESS }, ticket.key))?.links[0]?.evidence;
      const listed = await listTickets(
        { ...ticketDeps(h), access: SYSTEM_ACCESS },
        { sort: 'key', direction: 'asc', limit: 10, offset: 0 },
      );

      expect(atLimit?.checks.verdict).toBe('success');
      expect(stale?.checks).toEqual({ verdict: 'unknown', passed: 0, failed: 0, pending: 0, fetchedAt });
      expect(stale?.reviews).toEqual({ decision: 'unknown', approvals: 0, changesRequested: 0, fetchedAt });
      expect(listed.tickets[0]?.pullRequest?.checks.verdict).toBe('unknown');
    });
  });

  test.concurrent(
    'a pull request that no ticket names is only asked for its closing issues, not its checks or reviews',
    async () => {
      await withWatcher(async (h) => {
        const pull = h.fake.seedPull({ title: 'unrelated', files: [], merged: false, body: 'No keyword' });
        h.fake.setChecks(pull.headSha, { runs: [PASSED] });
        await h.mirror().pass();

        const outcome = await h.evidence().pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { refreshed: 1 } });
        expect(evidenceCalls(h)).toEqual(['POST /graphql']);
        expect(await evidenceOf(h, pull.number)).toMatchObject({
          ciVerdict: null,
          reviewDecision: null,
          closingIssues: [],
        });
      });
    },
  );

  test.concurrent(
    'a pull request a ticket names with another letter case is still read for its checks and reviews',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Linked in capitals', body: 'details' });
        const pull = h.fake.seedPull({ title: 'unrelated', files: [], merged: false, body: 'No keyword' });
        h.fake.setChecks(pull.headSha, { runs: [PASSED] });
        h.fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
        await h.mirror().pass();
        const ticket = await ticketOfIssue(h, issue.number);
        const capitals = `https://github.com/Acme/Shop/pull/${pull.number}`;
        await addLink(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            key: ticket.key,
            kind: 'pr',
            url: capitals,
            number: pull.number,
            state: 'open',
            actor: SYSTEM_JOB_ACTOR,
          },
        );

        const outcome = await h.evidence().pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { refreshed: 1 } });
        expect(evidenceCalls(h)).toEqual([
          'GET /repos/acme/shop/commits/<sha>/status',
          'GET /repos/acme/shop/commits/<sha>/check-runs',
          `GET /repos/acme/shop/pulls/${pull.number}/reviews`,
          'POST /graphql',
        ]);
        const detail = await getTicket({ ...ticketDeps(h), access: SYSTEM_ACCESS }, ticket.key);
        expect(detail?.links).toEqual([
          expect.objectContaining({
            url: capitals,
            evidence: expect.objectContaining({
              checks: expect.objectContaining({ verdict: 'success' }),
              reviews: expect.objectContaining({ decision: 'approved' }),
            }),
          }),
        ]);
      });
    },
  );

  test.concurrent(
    'a GitHub sidebar link creates the link and the move to in review, and keeps it while the pull request changes',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Linked in the sidebar', body: 'details' });
        const pull = h.fake.seedPull({ title: 'fix', files: [], merged: false, body: 'No keyword here' });
        await h.mirror().pass();
        const ticket = await ticketOfIssue(h, issue.number);
        expect(await linksOf(h, ticket.id)).toEqual([]);
        expect(ticket.status).toBe('backlog');
        h.fake.setClosingIssues(pull.number, [{ number: issue.number }]);

        const outcome = await h.evidence().pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { relinked: 1, movedToReview: 1 } });
        expect(await linksOf(h, ticket.id)).toEqual([
          { kind: 'pr', url: prUrl(pull.number), number: pull.number, state: 'open', createdBy: 'github' },
        ]);
        expect(await statusOf(h, ticket.id)).toBe('in-review');
        expect(await commentsOf(h, ticket.id)).toEqual([`Pull request Default #${pull.number} is open for review.`]);

        h.clock.advance(MINUTE_MS);
        h.fake.humanUpdatePull(pull.number, { title: 'fix: renamed' });
        await h.mirror().pass();

        expect((await linksOf(h, ticket.id)).map((link) => link.state)).toEqual(['open']);
        expect(await historyOf(h, ticket.id, 'link_state')).toEqual([]);

        h.clock.advance(EVIDENCE_MS);
        h.fake.setClosingIssues(pull.number, []);
        const removed = await h.evidence().pass();

        expect(removed).toMatchObject({ status: 'ok', tally: { relinked: 1 } });
        expect((await linksOf(h, ticket.id)).map((link) => link.state)).toEqual(['unlinked']);
      });
    },
  );

  test.concurrent(
    'a pull request that merges or closes is no longer refreshed, and one first seen closed gets no row',
    async () => {
      await withWatcher(async (h) => {
        const { pull } = openPull(h);
        const closed = h.fake.seedPull({ title: 'old', files: [], merged: true });
        h.fake.setClosingIssues(pull.number, [{ number: 1 }]);
        await h.mirror().pass();
        await h.evidence().pass();
        expect(await evidenceRowCount(h)).toBe(1);
        expect(closed.merged).toBe(true);

        h.clock.advance(EVIDENCE_MS);
        h.fake.humanUpdatePull(pull.number, { merged: true });
        await h.mirror().pass();
        h.fake.calls.length = 0;
        const outcome = await h.evidence().pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { refreshed: 0 } });
        expect(evidenceCalls(h)).toEqual([]);
        expect(await evidenceOf(h, pull.number)).toMatchObject({
          state: 'merged',
          closingIssues: [{ repo: SLUG, number: 1 }],
        });
        const ticket = (await getTicket({ ...ticketDeps(h), access: SYSTEM_ACCESS }, (await ticketOfIssue(h, 1)).key))
          ?.links[0];
        expect(ticket?.evidence).toBeNull();
      });
    },
  );

  test.concurrent(
    'each pass reads at most maxPullsPerTick pull requests and a pull request again only after the interval',
    async () => {
      await withWatcher(async (h) => {
        const pulls = [openPull(h), openPull(h), openPull(h)].map((entry) => entry.pull);
        await h.mirror().pass();
        const evidence = h.evidence({ options: { maxPullsPerTick: 2 } });

        const first = await evidence.pass();
        const second = await evidence.pass();
        const third = await evidence.pass();
        h.clock.advance(EVIDENCE_MS);
        const fourth = await evidence.pass();

        expect(
          [first, second, third, fourth].map((outcome) => (outcome.status === 'ok' ? outcome.tally.refreshed : -1)),
        ).toEqual([2, 1, 0, 2]);
        expect(h.fake.calls.filter((call) => call.path === '/graphql' && call.method === 'POST').length).toBe(5);
        expect((await evidenceOf(h, pulls[2]?.number ?? 0)).refreshedAt).not.toBeNull();
      });
    },
  );

  test.concurrent(
    'a CI read the App is not allowed to make stores checks_denied, keeps the reviews, warns once without an error, and recovers',
    async () => {
      await withWatcher(async (h) => {
        const { pull } = openPull(h);
        h.fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
        await h.mirror().pass();
        const deny = (endpoint: string) =>
          h.fake.failWith(403, { match: `GET /repos/${SLUG}/commits/${pull.headSha}/${endpoint}` });
        deny('status');

        const first = await h.evidence().pass();
        h.clock.advance(EVIDENCE_MS);
        deny('check-runs');
        const second = await h.evidence().pass();

        expect(first).toMatchObject({ status: 'ok', tally: { failed: 1 } });
        expect(second).toMatchObject({ status: 'ok', tally: { failed: 1 } });
        expect(await evidenceOf(h, pull.number)).toMatchObject({
          ciVerdict: null,
          reviewDecision: 'approved',
          lastError: 'checks_denied',
        });
        expect(h.logs.filter((line) => line.level !== 'info')).toEqual([
          expect.objectContaining({
            level: 'warn',
            attributes: { repo: SLUG, code: 'checks_denied', request: 'statuses' },
          }),
        ]);

        h.clock.advance(EVIDENCE_MS);
        h.fake.setChecks(pull.headSha, { runs: [PASSED] });
        await h.evidence().pass();

        expect(await evidenceOf(h, pull.number)).toMatchObject({ ciVerdict: 'success', lastError: null });
      });
    },
  );

  test.concurrent(
    'a real failure wins over the denied CI read, and a 403 that is not the denial is still an error',
    async () => {
      await withWatcher(async (h) => {
        const { pull } = openPull(h);
        await h.mirror().pass();
        let checks: GithubResult<GithubChecksRead> = { status: 'ok', data: { kind: 'denied', request: 'statuses' } };
        const evidence = h.evidence({
          wrapTransport: (_repo, transport) => ({ ...transport, getCommitChecks: async () => checks }),
        });
        const nextPass = async () => {
          await evidence.pass();
          h.clock.advance(EVIDENCE_MS);
          return (await evidenceOf(h, pull.number)).lastError;
        };

        h.fake.failWith(502, { match: `GET /repos/${SLUG}/pulls/${pull.number}/reviews` });
        const besideFailure = await nextPass();
        const alone = await nextPass();
        checks = { status: 'http_error', code: 403 };
        const refusedToken = await nextPass();

        expect([besideFailure, alone, refusedToken]).toEqual(['reviews_http_502', 'checks_denied', 'checks_http_403']);
        expect(
          h.logs.filter((line) => line.level !== 'info').map((line) => [line.level, line.attributes?.code]),
        ).toEqual([
          ['error', 'reviews_http_502'],
          ['warn', 'checks_denied'],
          ['error', 'checks_http_403'],
        ]);
      });
    },
  );

  test.concurrent('the pass is part of the watcher tick, after the mirror step and before the sync step', async () => {
    await withWatcher(async (h) => {
      const { issue, pull } = openPull(h);
      h.fake.setChecks(pull.headSha, { runs: [PASSED] });
      const watcher = h.watcher({
        mirror: h.mirror(),
        evidence: h.evidence(),
        options: { syncIntervalMs: SYNC_MS, mirrorIntervalMs: SYNC_MS, evidenceIntervalMs: SYNC_MS },
      });

      await watcher.tick();

      expect(await evidenceOf(h, pull.number)).toMatchObject({ ciVerdict: 'success' });
      expect((await ticketOfIssue(h, issue.number)).status).toBe('in-review');
      const order = h.fake.calls.map((call) => call.path);
      const lastPulls = order.lastIndexOf(`/repos/${SLUG}/pulls`);
      expect(order.findIndex((path) => path.endsWith('/status'))).toBeGreaterThan(lastPulls);
    });
  });
});

describe('pull request evidence keeps only the text the privacy rules let through', () => {
  test.concurrent(
    'a title and failed check names are hidden before they are stored; body, passed checks and reviews are not kept',
    async () => {
      await withWatcher(async (h) => {
        const issue = h.fake.seedIssue({ title: 'Billing', body: 'details' });
        const text = corpusPullRequest(PHI_CORPUS);
        const pull = h.fake.seedPull({
          title: corpusPullRequest(RECOGNISED_CORPUS).title,
          files: [],
          merged: false,
          body: text.body.replace('#123', `#${issue.number}`),
          author: 'bob',
        });
        h.fake.setChecks(pull.headSha, {
          runs: RECOGNISED_CORPUS.map((phrase) => ({ name: phrase, status: 'completed', conclusion: 'failure' })),
          statuses: PHI_CORPUS.map((phrase) => ({ context: phrase, state: 'success' })),
        });
        h.fake.addReview(pull.number, { user: 'erika-mustermann', state: 'APPROVED' });
        h.fake.setClosingIssues(pull.number, [{ number: issue.number }]);
        await h.mirror().pass();
        h.fake.failWith(403, { times: 1, match: `GET /repos/${SLUG}/pulls/${pull.number}/reviews` });

        await h.evidence().pass();

        const evidence = await evidenceOf(h, pull.number);
        expect(evidence).toMatchObject({
          ciVerdict: 'failure',
          ciFailed: RECOGNISED_CORPUS.length,
          authorLogin: 'bob',
        });
        expect(evidence?.title).toContain('Fix billing for');
        expect(evidence?.failingChecks).not.toEqual([]);
        expect(corpusHits(JSON.stringify([text.title, text.body, PHI_CORPUS]))).not.toEqual([]);
        const stored = JSON.stringify([
          await h.db.select().from(pullEvidence),
          await h.db.select().from(tickets),
          await h.db.select().from(ticketHistory),
          await h.db.select().from(ticketLinks),
          await h.db.select().from(ticketComments),
          h.logs,
        ]);
        expect(corpusHits(stored)).toEqual([]);
        expect(stored).not.toContain('erika-mustermann');
        expect(stored).not.toContain('seen with');
      });
    },
  );
});

const PULL = 7;
const MOVED_BY_HAND = 'Moved by hand.';

async function person(h: WatcherHarness): Promise<TicketActor> {
  const userId = await insertUser(h.auth, { login: 'bob', role: 'member' });
  return { kind: 'user', userId, via: 'ui', canForce: true };
}

function personDeps(h: WatcherHarness, db: DeskTx | WatcherHarness['db'] = h.db) {
  return { ...ticketDeps(h), db, access: SYSTEM_ACCESS };
}

async function moveAs(h: WatcherHarness, actor: TicketActor, key: string, to: string, db?: DeskTx) {
  const moved = await moveTicket(personDeps(h, db), { key, to, actor, force: true, comment: MOVED_BY_HAND });
  if (moved.status !== 'moved') throw new Error(moved.status);
}

function pullNaming(key: string, state: PullLinkInput['state'], fixing = true): PullLinkInput {
  return {
    repo: SLUG,
    number: PULL,
    url: prUrl(PULL),
    state,
    headSha: 'b'.repeat(40),
    targets: [],
    ticketRefs: [{ key, fixing }],
    merge: state === 'merged' ? { mergeSha: 'c'.repeat(40), mergedAt: null } : null,
  };
}

async function linkWhileAPersonActs(
  h: WatcherHarness,
  expect: ExpectStatic,
  act: (tx: DeskTx) => Promise<void>,
  input: PullLinkInput,
): Promise<PullLinkResult> {
  const held = hold(h.db, act);
  await Promise.race([held.ready, held.done]);
  const linking = linkPull({ db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS }, input);
  let over = false;
  const ended = linking.finally(() => {
    over = true;
  });
  ended.catch(() => undefined);
  try {
    await expect.poll(async () => over || (await waitingLocks(h.db)) > 0, LOCK_WAIT).toBe(true);
    expect(over).toBe(false);
  } finally {
    held.release();
    await Promise.allSettled([held.done, ended]);
  }
  await held.done;
  return ended;
}

describe('a person acts on a ticket while its pull request is being linked', () => {
  test.concurrent('an opened pull request does not take a ticket back that was just closed', async ({ expect }) => {
    await withWatcher(async (h) => {
      const actor = await person(h);
      const ticket = await deskTicket(h);

      const result = await linkWhileAPersonActs(
        h,
        expect,
        (tx) => moveAs(h, actor, ticket.key, 'closed', tx),
        pullNaming(ticket.key, 'open'),
      );

      expect(result).toMatchObject({ linked: 1, moved: 0 });
      expect(await statusOf(h, ticket.id)).toBe('closed');
      expect(await commentsOf(h, ticket.id)).toEqual([MOVED_BY_HAND]);
    });
  });

  test.concurrent('a merged fix does not move a ticket that was just closed', async ({ expect }) => {
    await withWatcher(async (h) => {
      await trackReleases(h);
      const actor = await person(h);
      const ticket = await deskTicket(h);
      await moveAs(h, actor, ticket.key, 'in-progress');

      const result = await linkWhileAPersonActs(
        h,
        expect,
        (tx) => moveAs(h, actor, ticket.key, 'closed', tx),
        pullNaming(ticket.key, 'merged'),
      );

      expect(result).toMatchObject({ linked: 1, merged: 0 });
      expect(await statusOf(h, ticket.id)).toBe('closed');
    });
  });

  test.concurrent(
    'a pull request merged without a fix does not send back a ticket that just left in review',
    async ({ expect }) => {
      await withWatcher(async (h) => {
        const actor = await person(h);
        const ticket = await deskTicket(h);
        await moveAs(h, actor, ticket.key, 'in-review');

        const result = await linkWhileAPersonActs(
          h,
          expect,
          (tx) => moveAs(h, actor, ticket.key, 'closed', tx),
          pullNaming(ticket.key, 'merged', false),
        );

        expect(result).toMatchObject({ linked: 1, moved: 0 });
        expect(await statusOf(h, ticket.id)).toBe('closed');
        expect(await commentsOf(h, ticket.id)).toEqual([MOVED_BY_HAND, MOVED_BY_HAND]);
      });
    },
  );

  test.concurrent('the comment names the project the ticket was just moved to', async ({ expect }) => {
    await withWatcher(async (h) => {
      await holdRepos(h.db, [SLUG], { name: 'Acme Store' });
      await insertProjects(h, [{ key: 'WARE', name: 'Warehouse', isDefault: false, repos: [] }]);
      const actor = await person(h);
      const ticket = await deskTicket(h);

      await linkWhileAPersonActs(
        h,
        expect,
        async (tx) => {
          const moved = await updateFields(personDeps(h, tx), { key: ticket.key, patch: { project: 'WARE' }, actor });
          if (moved.status !== 'updated') throw new Error(moved.status);
        },
        pullNaming(ticket.key, 'open'),
      );

      expect(await commentsOf(h, ticket.id)).toEqual([`Pull request shop #${PULL} is open for review.`]);
    });
  });
});
