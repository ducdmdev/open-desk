import type { DeskDb } from '@desk/database/schema.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { type TicketSource, tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { linkPull, type PullLinkInput, type PullLinkResult, relinkPull } from '@desk/domain/pr-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import {
  createTicketEvents,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { addLink, createTicket, getTicket, moveTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { and, asc, eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const REPO = 'acme/shop';
const ISSUE_NUMBER = 55;
const PULL_NUMBER = 9001;
const GITHUB_PULL_URL = `https://github.com/${REPO}/pull/${PULL_NUMBER}`;
const TYPED_PULL_URL = `https://github.com/Acme/Shop/pull/${PULL_NUMBER}`;
const START = Temporal.Instant.from('2026-11-13T10:00:00Z');
const HOUR_MS = 3_600_000;
const NOTHING: PullLinkResult = { linked: 0, restated: 0, unlinked: 0, moved: 0, merged: 0 };

type World = {
  db: DeskDb;
  clock: MutableClock;
  deps: TicketDeps;
  person: TicketActor;
  create(source: TicketSource, title: string): Promise<{ id: string; key: string }>;
  statusOf(key: string): Promise<string>;
  moveTo(key: string, status: string): Promise<void>;
  trackReleases(): Promise<void>;
};

async function withWorld<T>(run: (world: World) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(auth.clock, START);
    const deps: TicketDeps = {
      db: auth.db,
      clock,
      ids: auth.ids,
      events: createTicketEvents({ onListenerError: () => undefined }),
      access: SYSTEM_ACCESS,
    };
    const userId = await insertUser(auth, { login: 'bob', role: 'member' });
    const person: TicketActor = { kind: 'user', userId, via: 'mcp', canForce: false };
    const statusOf = async (key: string): Promise<string> => {
      const [row] = await auth.db
        .select({ status: workflowStatuses.key })
        .from(tickets)
        .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
        .where(eq(tickets.key, key));
      if (row === undefined) throw new Error(`no ticket ${key}`);
      return row.status;
    };
    return await run({
      db: auth.db,
      clock,
      deps,
      person,
      statusOf,
      create: async (source, title) => {
        const created = await createTicket(deps, { source, fields: { title }, actor: person });
        if (created.status !== 'created') throw new Error(`createTicket: ${created.status}`);
        return { id: created.ticket.id, key: created.ticket.key };
      },
      moveTo: async (key, status) => {
        const moved = await moveTicket(deps, { key, to: status, force: true, comment: null, actor: SYSTEM_JOB_ACTOR });
        if (moved.status !== 'moved') throw new Error(`${status}: ${moved.status}`);
      },
      trackReleases: async () => {
        const listed = await listReleaseEnvironments({ db: auth.db, clock, access: SYSTEM_ACCESS });
        await holdRepos(auth.db, [REPO], { name: 'shop' });
        const result = await saveEnvironments(
          { db: auth.db, clock, ids: auth.ids, access: SYSTEM_ACCESS },
          listed.map((view) => ({
            ...inputOf(view),
            versionUrl: `https://${view.key}.example.test/api/config`,
            repo: REPO,
            enabled: true,
          })),
        );
        if (result.status !== 'ok') throw new Error(`track releases: ${result.status}`);
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function pull(overrides: Partial<PullLinkInput> & { state: PullLinkInput['state'] }): PullLinkInput {
  return {
    repo: REPO,
    number: PULL_NUMBER,
    url: GITHUB_PULL_URL,
    headSha: 'a'.repeat(40),
    targets: [],
    ticketRefs: [],
    merge: null,
    ...overrides,
  };
}

function mergeAt(world: World, offsetMs: number) {
  return { mergeSha: 'c'.repeat(40), mergedAt: world.clock.toDate(world.clock.now().add({ milliseconds: offsetMs })) };
}

async function linksOf(world: World, ticketId: string) {
  return world.db
    .select({
      url: ticketLinks.url,
      number: ticketLinks.number,
      state: ticketLinks.state,
      createdBy: ticketLinks.createdBy,
    })
    .from(ticketLinks)
    .where(eq(ticketLinks.ticketId, ticketId))
    .orderBy(asc(ticketLinks.createdAt), asc(ticketLinks.number));
}

async function fixesOf(world: World, ticketId: string) {
  return world.db
    .select({
      repo: ticketFixes.repo,
      prNumber: ticketFixes.prNumber,
      mergeSha: ticketFixes.mergeSha,
      mergedAt: ticketFixes.mergedAt,
      source: ticketFixes.source,
    })
    .from(ticketFixes)
    .where(eq(ticketFixes.ticketId, ticketId))
    .orderBy(asc(ticketFixes.prNumber));
}

async function statusRows(world: World, ticketId: string) {
  return world.db
    .select({
      from: ticketHistory.fromValue,
      to: ticketHistory.toValue,
      actorKind: ticketHistory.actorKind,
      forced: ticketHistory.forced,
    })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, 'status')))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
}

async function commentsOf(world: World, ticketId: string): Promise<string[]> {
  const rows = await world.db
    .select({ body: ticketComments.body })
    .from(ticketComments)
    .where(eq(ticketComments.ticketId, ticketId))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
  return rows.map((row) => row.body);
}

async function closedAtOf(world: World, ticketId: string): Promise<Date | null> {
  const [row] = await world.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.id, ticketId));
  return row?.closedAt ?? null;
}

describe('the pull request mirror finds a link by its URL in any letter case', () => {
  test.concurrent(
    'a link a person stored with the owner and repository in another case is restated, not linked twice',
    async () => {
      await withWorld(async (world) => {
        const mirrored = await createTicket(world.deps, {
          source: 'github',
          fields: { title: 'Mirrored issue' },
          actor: world.person,
          github: {
            repo: REPO,
            issueNumber: ISSUE_NUMBER,
            issueUrl: `https://github.com/${REPO}/issues/${ISSUE_NUMBER}`,
            labels: [],
            updatedAt: world.clock.nowDate(),
          },
        });
        if (mirrored.status !== 'created') throw new Error(mirrored.status);
        const { key } = mirrored.ticket;
        await addLink(world.deps, {
          key,
          kind: 'pr',
          url: TYPED_PULL_URL,
          number: null,
          state: 'open',
          actor: world.person,
        });
        const targets = [{ repo: REPO, number: ISSUE_NUMBER }];

        const opened = await linkPull(world.deps, pull({ state: 'open', targets }));
        const merged = await linkPull(world.deps, pull({ state: 'merged', targets }));
        const reread = await relinkPull(world.deps, { repo: REPO, number: PULL_NUMBER });

        expect(opened).toEqual(NOTHING);
        expect(merged).toEqual({ ...NOTHING, restated: 1 });
        expect(reread).toEqual(NOTHING);
        expect((await getTicket(world.deps, key))?.links.map((link) => [link.url, link.state])).toEqual([
          [TYPED_PULL_URL, 'merged'],
        ]);
      });
    },
  );
});

describe('a pull request names a ticket by its key', () => {
  test.concurrent.each(['desk', 'error'] as const)(
    'an open pull request links a %s ticket that has no GitHub issue and moves it forward to in review',
    async (source) => {
      await withWorld(async (world) => {
        const ticket = await world.create(source, 'No issue anywhere');

        const result = await linkPull(
          world.deps,
          pull({ state: 'open', ticketRefs: [{ key: ticket.key, fixing: false }] }),
        );

        expect(result).toEqual({ ...NOTHING, linked: 1, moved: 1 });
        expect(await world.statusOf(ticket.key)).toBe('in-review');
        expect(await linksOf(world, ticket.id)).toEqual([
          { url: GITHUB_PULL_URL, number: PULL_NUMBER, state: 'open', createdBy: 'github' },
        ]);
        expect(await statusRows(world, ticket.id)).toEqual([
          { from: 'backlog', to: 'in-review', actorKind: 'system', forced: true },
        ]);
        expect(await commentsOf(world, ticket.id)).toEqual([`Pull request shop #${PULL_NUMBER} is open for review.`]);
      });
    },
  );

  test.concurrent('a key naming no ticket, and a ticket that is soft deleted, link nothing', async () => {
    await withWorld(async (world) => {
      const gone = await world.create('desk', 'Deleted later');
      await world.db.update(tickets).set({ deletedAt: world.clock.nowDate() }).where(eq(tickets.id, gone.id));

      const result = await linkPull(
        world.deps,
        pull({
          state: 'open',
          ticketRefs: [
            { key: 'DESK-4040', fixing: true },
            { key: gone.key, fixing: true },
          ],
        }),
      );

      expect(result).toEqual(NOTHING);
      expect(await world.db.select().from(ticketLinks)).toEqual([]);
    });
  });

  test.concurrent(
    'the move to in review only goes forward from a working status, never from a later or a done one',
    async () => {
      await withWorld(async (world) => {
        const starts = ['backlog', 'ready', 'in-progress', 'in-review', 'fix-merged', 'ready-on-dev', 'closed'];
        const created = await Promise.all(starts.map((start) => world.create('desk', `Starts in ${start}`)));
        for (const [index, ticket] of created.entries()) {
          const start = starts[index] ?? 'backlog';
          if (start !== 'backlog') await world.moveTo(ticket.key, start);
        }

        await linkPull(
          world.deps,
          pull({ state: 'open', ticketRefs: created.map((ticket) => ({ key: ticket.key, fixing: false })) }),
        );

        expect(await Promise.all(created.map((ticket) => world.statusOf(ticket.key)))).toEqual([
          'in-review',
          'in-review',
          'in-review',
          'in-review',
          'fix-merged',
          'ready-on-dev',
          'closed',
        ]);
      });
    },
  );

  test.concurrent('a draft links a ticket by key without moving it, and marking it ready moves it', async () => {
    await withWorld(async (world) => {
      const ticket = await world.create('desk', 'Draft first');
      const ticketRefs = [{ key: ticket.key, fixing: true }];

      const draft = await linkPull(world.deps, pull({ state: 'draft', ticketRefs }));
      const ready = await linkPull(world.deps, pull({ state: 'open', ticketRefs }));

      expect(draft).toEqual({ ...NOTHING, linked: 1 });
      expect(ready).toEqual({ ...NOTHING, restated: 1, moved: 1 });
      expect(await world.statusOf(ticket.key)).toBe('in-review');
      expect((await linksOf(world, ticket.id)).map((link) => link.state)).toEqual(['open']);
    });
  });

  test.concurrent(
    'one pull request names several tickets: each is linked and moved, only the fixing one is settled',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const fixing = await world.create('desk', 'Fixed by it');
        const related = await world.create('error', 'Related to it');

        const result = await linkPull(
          world.deps,
          pull({
            state: 'merged',
            merge: mergeAt(world, -HOUR_MS),
            ticketRefs: [
              { key: fixing.key, fixing: true },
              { key: related.key, fixing: false },
            ],
          }),
        );

        expect(result).toEqual({ ...NOTHING, linked: 2, merged: 1 });
        expect(await world.statusOf(fixing.key)).toBe('fix-merged');
        expect(await world.statusOf(related.key)).toBe('backlog');
        expect((await linksOf(world, related.id)).map((link) => link.state)).toEqual(['merged']);
        expect(await fixesOf(world, related.id)).toEqual([]);
      });
    },
  );
});

describe('a merged pull request settles the ticket it fixes', () => {
  test.concurrent.each(['desk', 'error'] as const)(
    'with the lifecycle configured and the ticket tracked, a fixing key records the fix and moves a %s ticket to fix merged',
    async (source) => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const ticket = await world.create(source, 'Fixed without an issue');
        const merge = mergeAt(world, -HOUR_MS);

        const result = await linkPull(
          world.deps,
          pull({ state: 'merged', merge, ticketRefs: [{ key: ticket.key, fixing: true }] }),
        );

        expect(result).toEqual({ ...NOTHING, linked: 1, merged: 1 });
        expect(await world.statusOf(ticket.key)).toBe('fix-merged');
        expect(await fixesOf(world, ticket.id)).toEqual([
          { repo: REPO, prNumber: PULL_NUMBER, mergeSha: merge.mergeSha, mergedAt: merge.mergedAt, source: 'pr_link' },
        ]);
        expect(await statusRows(world, ticket.id)).toEqual([
          { from: 'backlog', to: 'fix-merged', actorKind: 'system', forced: true },
        ]);
        expect(await commentsOf(world, ticket.id)).toEqual([`Fix merged: shop #${PULL_NUMBER}.`]);
        expect((await linksOf(world, ticket.id)).map((link) => link.state)).toEqual(['merged']);
      });
    },
  );

  test.concurrent(
    'the comments name the project that holds the pull request repository, else the repository name',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        await insertProjects(world.deps, [{ key: 'LAB', name: 'Kiosk', isDefault: true, repos: [REPO] }]);
        const held = await world.create('desk', 'Held by a project');
        const unheld = await world.create('desk', 'Held by none');
        const other = 'acme/kiosk';

        await linkPull(world.deps, pull({ state: 'open', ticketRefs: [{ key: held.key, fixing: true }] }));
        await linkPull(
          world.deps,
          pull({
            repo: other,
            url: `https://github.com/${other}/pull/${PULL_NUMBER}`,
            state: 'merged',
            merge: mergeAt(world, 0),
            ticketRefs: [{ key: unheld.key, fixing: true }],
          }),
        );

        expect(await commentsOf(world, held.id)).toEqual([`Pull request Kiosk #${PULL_NUMBER} is open for review.`]);
        expect(await commentsOf(world, unheld.id)).toEqual([`Fix merged: kiosk #${PULL_NUMBER}.`]);
      });
    },
  );

  test.concurrent(
    'a pull request that was open first moves the ticket to in review, then to fix merged when it merges',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const ticket = await world.create('desk', 'Open then merged');
        const ticketRefs = [{ key: ticket.key, fixing: true }];

        const opened = await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
        const merged = await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), ticketRefs }));

        expect(opened).toEqual({ ...NOTHING, linked: 1, moved: 1 });
        expect(merged).toEqual({ ...NOTHING, restated: 1, merged: 1 });
        expect((await statusRows(world, ticket.id)).map((row) => row.to)).toEqual(['in-review', 'fix-merged']);
        expect(await commentsOf(world, ticket.id)).toEqual([
          `Pull request shop #${PULL_NUMBER} is open for review.`,
          `Fix merged: shop #${PULL_NUMBER}.`,
        ]);
      });
    },
  );

  test.concurrent(
    'with no lifecycle configured, a fixing key moves the ticket to the done status and closes it at the merge time',
    async () => {
      await withWorld(async (world) => {
        const ticket = await world.create('desk', 'Fixed and no release tracking');
        const merge = mergeAt(world, -HOUR_MS);

        const result = await linkPull(
          world.deps,
          pull({ state: 'merged', merge, ticketRefs: [{ key: ticket.key, fixing: true }] }),
        );

        expect(result).toEqual({ ...NOTHING, linked: 1, merged: 1 });
        expect(await world.statusOf(ticket.key)).toBe('closed');
        expect(await closedAtOf(world, ticket.id)).toEqual(merge.mergedAt);
        expect(await fixesOf(world, ticket.id)).toEqual([]);
        expect(await commentsOf(world, ticket.id)).toEqual([`Fix merged: shop #${PULL_NUMBER}.`]);
      });
    },
  );

  test.concurrent('a merge time in the future closes the ticket now, and an unknown merge time does too', async () => {
    await withWorld(async (world) => {
      const future = await world.create('desk', 'Merged in the future');
      const unknown = await world.create('desk', 'Merged at an unknown time');

      await linkPull(
        world.deps,
        pull({ state: 'merged', merge: mergeAt(world, 2 * HOUR_MS), ticketRefs: [{ key: future.key, fixing: true }] }),
      );
      await linkPull(
        world.deps,
        pull({
          number: PULL_NUMBER + 1,
          url: `https://github.com/${REPO}/pull/${PULL_NUMBER + 1}`,
          state: 'merged',
          merge: { mergeSha: null, mergedAt: null },
          ticketRefs: [{ key: unknown.key, fixing: true }],
        }),
      );

      expect(await closedAtOf(world, future.id)).toEqual(world.clock.nowDate());
      expect(await closedAtOf(world, unknown.id)).toEqual(world.clock.nowDate());
    });
  });

  test.concurrent(
    'a ticket that is not release tracked goes to the done status even when the lifecycle is configured',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const ticket = await world.create('desk', 'Not tracked');
        await world.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, ticket.id));

        const result = await linkPull(
          world.deps,
          pull({ state: 'merged', merge: mergeAt(world, -HOUR_MS), ticketRefs: [{ key: ticket.key, fixing: true }] }),
        );

        expect(result).toEqual({ ...NOTHING, linked: 1, merged: 1 });
        expect(await world.statusOf(ticket.key)).toBe('closed');
        expect(await fixesOf(world, ticket.id)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a pull request of a repository with no enabled release environment sends the ticket to done',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const ticket = await world.create('desk', 'Fixed in another repository');
        const other = 'acme/kiosk';

        const result = await linkPull(
          world.deps,
          pull({
            repo: other,
            url: `https://github.com/${other}/pull/${PULL_NUMBER}`,
            state: 'merged',
            merge: mergeAt(world, -HOUR_MS),
            ticketRefs: [{ key: ticket.key, fixing: true }],
          }),
        );

        expect(result).toEqual({ ...NOTHING, linked: 1, merged: 1 });
        expect(await world.statusOf(ticket.key)).toBe('closed');
        expect(await fixesOf(world, ticket.id)).toEqual([]);
        expect(await commentsOf(world, ticket.id)).toEqual([`Fix merged: kiosk #${PULL_NUMBER}.`]);
      });
    },
  );

  test.concurrent('a key that only links, never moves a merged pull request ticket', async () => {
    await withWorld(async (world) => {
      await world.trackReleases();
      const ticket = await world.create('desk', 'Only mentioned');

      const result = await linkPull(
        world.deps,
        pull({ state: 'merged', merge: mergeAt(world, -HOUR_MS), ticketRefs: [{ key: ticket.key, fixing: false }] }),
      );

      expect(result).toEqual({ ...NOTHING, linked: 1 });
      expect(await world.statusOf(ticket.key)).toBe('backlog');
      expect(await fixesOf(world, ticket.id)).toEqual([]);
      expect(await commentsOf(world, ticket.id)).toEqual([]);
      expect((await linksOf(world, ticket.id)).map((link) => link.state)).toEqual(['merged']);
    });
  });

  test.concurrent('processing the same merged pull request again changes nothing more', async () => {
    await withWorld(async (world) => {
      await world.trackReleases();
      const ticket = await world.create('desk', 'Merged once');
      const input = pull({
        state: 'merged',
        merge: mergeAt(world, -HOUR_MS),
        ticketRefs: [{ key: ticket.key, fixing: true }],
      });

      const first = await linkPull(world.deps, input);
      const second = await linkPull(world.deps, input);
      const third = await linkPull(world.deps, input);

      expect(first).toEqual({ ...NOTHING, linked: 1, merged: 1 });
      expect(second).toEqual(NOTHING);
      expect(third).toEqual(NOTHING);
      expect(await fixesOf(world, ticket.id)).toHaveLength(1);
      expect(await statusRows(world, ticket.id)).toHaveLength(1);
      expect(await commentsOf(world, ticket.id)).toHaveLength(1);
      expect(await linksOf(world, ticket.id)).toHaveLength(1);
    });
  });

  test.concurrent('a ticket in a deployed status or in done is left alone: no fix, no move, no comment', async () => {
    await withWorld(async (world) => {
      await world.trackReleases();
      const deployed = await world.create('desk', 'Already deployed');
      const closed = await world.create('desk', 'Already closed');
      await world.moveTo(deployed.key, 'ready-on-dev');
      await world.moveTo(closed.key, 'closed');
      const before = [(await statusRows(world, deployed.id)).length, (await statusRows(world, closed.id)).length];

      const result = await linkPull(
        world.deps,
        pull({
          state: 'merged',
          merge: mergeAt(world, -HOUR_MS),
          ticketRefs: [
            { key: deployed.key, fixing: true },
            { key: closed.key, fixing: true },
          ],
        }),
      );

      expect(result).toEqual({ ...NOTHING, linked: 2 });
      expect(await world.statusOf(deployed.key)).toBe('ready-on-dev');
      expect(await world.statusOf(closed.key)).toBe('closed');
      expect([(await statusRows(world, deployed.id)).length, (await statusRows(world, closed.id)).length]).toEqual(
        before,
      );
      expect(await fixesOf(world, deployed.id)).toEqual([]);
      expect(await fixesOf(world, closed.id)).toEqual([]);
      expect(await commentsOf(world, deployed.id)).toEqual([]);
    });
  });

  test.concurrent(
    'a second merged pull request naming a ticket already in fix merged adds a required fix and does not move it',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const ticket = await world.create('desk', 'Needs two fixes');
        const refs = [{ key: ticket.key, fixing: true }];
        const secondNumber = PULL_NUMBER + 1;
        await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, -2 * HOUR_MS), ticketRefs: refs }));
        expect(await world.statusOf(ticket.key)).toBe('fix-merged');
        const rowsBefore = (await statusRows(world, ticket.id)).length;
        const commentsBefore = await commentsOf(world, ticket.id);

        const second = await linkPull(
          world.deps,
          pull({
            number: secondNumber,
            url: `https://github.com/${REPO}/pull/${secondNumber}`,
            state: 'merged',
            merge: mergeAt(world, -HOUR_MS),
            ticketRefs: refs,
          }),
        );

        expect(second).toEqual({ ...NOTHING, linked: 1 });
        expect(await world.statusOf(ticket.key)).toBe('fix-merged');
        expect(await statusRows(world, ticket.id)).toHaveLength(rowsBefore);
        expect(await commentsOf(world, ticket.id)).toEqual(commentsBefore);
        expect((await fixesOf(world, ticket.id)).map((fix) => [fix.prNumber, fix.source])).toEqual([
          [PULL_NUMBER, 'pr_link'],
          [secondNumber, 'pr_link'],
        ]);
      });
    },
  );

  test.concurrent(
    'a ticket held by its issue number and named by key is one link, and the key decides whether it fixes',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const held = async (number: number) => {
          const created = await createTicket(world.deps, {
            source: 'github',
            fields: { title: `Issue ${number}` },
            actor: world.person,
            github: {
              repo: REPO,
              issueNumber: number,
              issueUrl: `https://github.com/${REPO}/issues/${number}`,
              labels: [],
              updatedAt: world.clock.nowDate(),
            },
          });
          if (created.status !== 'created') throw new Error(created.status);
          return created.ticket;
        };
        const linkOnly = await held(ISSUE_NUMBER);
        const fixing = await held(ISSUE_NUMBER + 1);
        const targets = [
          { repo: REPO, number: ISSUE_NUMBER },
          { repo: REPO, number: ISSUE_NUMBER + 1 },
        ];

        const result = await linkPull(
          world.deps,
          pull({
            state: 'merged',
            merge: mergeAt(world, -HOUR_MS),
            targets,
            ticketRefs: [
              { key: linkOnly.key, fixing: false },
              { key: fixing.key, fixing: true },
            ],
          }),
        );

        expect(result).toEqual({ ...NOTHING, linked: 2, merged: 1 });
        expect(await linksOf(world, linkOnly.id)).toHaveLength(1);
        expect(await linksOf(world, fixing.id)).toHaveLength(1);
        expect(await world.statusOf(linkOnly.key)).toBe('backlog');
        expect(await world.statusOf(fixing.key)).toBe('fix-merged');
      });
    },
  );

  test.concurrent(
    'a ticket held only by its issue number is linked by a merged pull request but never settled by it',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const created = await createTicket(world.deps, {
          source: 'github',
          fields: { title: 'Closes by issue' },
          actor: world.person,
          github: {
            repo: REPO,
            issueNumber: ISSUE_NUMBER,
            issueUrl: `https://github.com/${REPO}/issues/${ISSUE_NUMBER}`,
            labels: [],
            updatedAt: world.clock.nowDate(),
          },
        });
        if (created.status !== 'created') throw new Error(created.status);

        const result = await linkPull(
          world.deps,
          pull({ state: 'merged', merge: mergeAt(world, -HOUR_MS), targets: [{ repo: REPO, number: ISSUE_NUMBER }] }),
        );

        expect(result).toEqual({ ...NOTHING, linked: 1 });
        expect(await world.statusOf(created.ticket.key)).toBe('backlog');
        expect(await fixesOf(world, created.ticket.id)).toEqual([]);
      });
    },
  );
});

describe('a pull request merged without fixing takes its ticket back out of in review', () => {
  const backTo = (status: string) =>
    `Pull request shop #${PULL_NUMBER} merged without a fix reference. Back to ${status}.`;
  const opened = `Pull request shop #${PULL_NUMBER} is open for review.`;

  async function issueTicket(world: World, title: string): Promise<{ id: string; key: string }> {
    const ticket = await world.create('github', title);
    await world.db
      .update(tickets)
      .set({ githubRepo: REPO, githubIssueNumber: ISSUE_NUMBER })
      .where(eq(tickets.id, ticket.id));
    return ticket;
  }

  test.concurrent(
    'a key that only links takes a backlog ticket back to the backlog when its pull request merges',
    async () => {
      await withWorld(async (world) => {
        await world.trackReleases();
        const ticket = await world.create('error', 'Referenced only');
        const ticketRefs = [{ key: ticket.key, fixing: false }];

        const open = await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
        const merged = await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), ticketRefs }));

        expect(open).toEqual({ ...NOTHING, linked: 1, moved: 1 });
        expect(merged).toEqual({ ...NOTHING, restated: 1, moved: 1 });
        expect((await statusRows(world, ticket.id)).map((row) => row.to)).toEqual(['in-review', 'backlog']);
        expect(await commentsOf(world, ticket.id)).toEqual([opened, backTo('Backlog')]);
        expect(await fixesOf(world, ticket.id)).toEqual([]);
      });
    },
  );

  test.concurrent('a ticket that entered review from in progress goes back to in progress', async () => {
    await withWorld(async (world) => {
      const ticket = await world.create('desk', 'Being worked on');
      const ticketRefs = [{ key: ticket.key, fixing: false }];
      await world.moveTo(ticket.key, 'in-progress');

      await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
      const merged = await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), ticketRefs }));

      expect(merged).toEqual({ ...NOTHING, restated: 1, moved: 1 });
      expect(await world.statusOf(ticket.key)).toBe('in-progress');
      expect(await commentsOf(world, ticket.id)).toEqual([opened, backTo('In progress')]);
    });
  });

  test.concurrent.each(['in-progress', 'closed'])(
    'a ticket moved to %s by mistake and back entered review where it did before',
    async (mistake) => {
      await withWorld(async (world) => {
        const ticket = await world.create('desk', 'Dragged out of review by mistake');
        const ticketRefs = [{ key: ticket.key, fixing: false }];
        const move = async (to: string, takeBack: boolean) => {
          world.clock.advance(HOUR_MS);
          const actor = { ...world.person, canForce: true };
          await moveTicket(world.deps, { key: ticket.key, to, force: true, comment: null, actor, takeBack });
        };
        await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
        await move(mistake, false);
        await move('in-review', true);

        await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), ticketRefs }));

        expect(await world.statusOf(ticket.key)).toBe('backlog');
      });
    },
  );

  test.concurrent(
    'a ticket that entered review from a resolved status goes to the last open status before review',
    async () => {
      await withWorld(async (world) => {
        const ticket = await world.create('desk', 'Sent back to review after its fix');
        const ticketRefs = [{ key: ticket.key, fixing: false }];
        await world.moveTo(ticket.key, 'fix-merged');
        await world.moveTo(ticket.key, 'in-review');

        await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
        const merged = await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), ticketRefs }));

        expect(merged).toEqual({ ...NOTHING, restated: 1, moved: 1 });
        expect(await world.statusOf(ticket.key)).toBe('in-progress');
      });
    },
  );

  test.concurrent('the comment that takes the ticket back names the project that holds the repository', async () => {
    await withWorld(async (world) => {
      await world.trackReleases();
      await insertProjects(world.deps, [{ key: 'LAB', name: 'Kiosk', isDefault: true, repos: [REPO] }]);
      const ticket = await world.create('error', 'Referenced only, in a project');
      const ticketRefs = [{ key: ticket.key, fixing: false }];

      await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
      await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), ticketRefs }));

      expect(await commentsOf(world, ticket.id)).toEqual([
        `Pull request Kiosk #${PULL_NUMBER} is open for review.`,
        `Pull request Kiosk #${PULL_NUMBER} merged without a fix reference. Back to Backlog.`,
      ]);
    });
  });

  test.concurrent('an issue the pull request only refers to goes back to the backlog when it merges', async () => {
    await withWorld(async (world) => {
      const ticket = await issueTicket(world, 'Issue referenced only');
      const targets = [{ repo: REPO, number: ISSUE_NUMBER }];

      await linkPull(world.deps, pull({ state: 'open', targets }));
      const merged = await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), targets }));

      expect(merged).toEqual({ ...NOTHING, restated: 1, moved: 1 });
      expect(await world.statusOf(ticket.key)).toBe('backlog');
    });
  });

  test.concurrent('an issue the pull request closes stays in review for the issue sync to settle', async () => {
    await withWorld(async (world) => {
      const ticket = await issueTicket(world, 'Issue closed by the pull request');
      const targets = [{ repo: REPO, number: ISSUE_NUMBER }];

      await linkPull(world.deps, pull({ state: 'open', targets }));
      await world.db
        .update(pullEvidence)
        .set({ closingIssues: targets })
        .where(and(eq(pullEvidence.repo, REPO), eq(pullEvidence.number, PULL_NUMBER)));
      const merged = await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), targets }));

      expect(merged).toEqual({ ...NOTHING, restated: 1 });
      expect(await world.statusOf(ticket.key)).toBe('in-review');
    });
  });

  test.concurrent('a pull request closed without merging leaves the ticket in review', async () => {
    await withWorld(async (world) => {
      const ticket = await world.create('desk', 'Abandoned attempt');
      const ticketRefs = [{ key: ticket.key, fixing: false }];

      await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
      const closed = await linkPull(world.deps, pull({ state: 'closed', ticketRefs }));

      expect(closed).toEqual({ ...NOTHING, restated: 1 });
      expect(await world.statusOf(ticket.key)).toBe('in-review');
      expect(await commentsOf(world, ticket.id)).toEqual([opened]);
    });
  });

  test.concurrent('a ticket with another pull request still open stays in review', async () => {
    await withWorld(async (world) => {
      const ticket = await world.create('desk', 'Two pull requests');
      const ticketRefs = [{ key: ticket.key, fixing: false }];
      const other = PULL_NUMBER + 1;

      await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
      await linkPull(
        world.deps,
        pull({ number: other, url: `https://github.com/${REPO}/pull/${other}`, state: 'open', ticketRefs }),
      );
      const merged = await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), ticketRefs }));

      expect(merged).toEqual({ ...NOTHING, restated: 1 });
      expect(await world.statusOf(ticket.key)).toBe('in-review');
    });
  });

  test.concurrent('a ticket a person moved on from in review is left where it is', async () => {
    await withWorld(async (world) => {
      const ticket = await world.create('desk', 'Moved on by hand');
      const ticketRefs = [{ key: ticket.key, fixing: false }];

      await linkPull(world.deps, pull({ state: 'open', ticketRefs }));
      await world.moveTo(ticket.key, 'fix-merged');
      const merged = await linkPull(world.deps, pull({ state: 'merged', merge: mergeAt(world, 0), ticketRefs }));

      expect(merged).toEqual({ ...NOTHING, restated: 1 });
      expect(await world.statusOf(ticket.key)).toBe('fix-merged');
    });
  });
});

describe('the key links of a pull request live in its evidence', () => {
  test.concurrent('relinkPull keeps a link made by key, where the stored issue references name nothing', async () => {
    await withWorld(async (world) => {
      const ticket = await world.create('desk', 'Linked by key');
      const ticketRefs = [{ key: ticket.key, fixing: true }];
      await linkPull(world.deps, pull({ state: 'open', ticketRefs }));

      const reread = await relinkPull(world.deps, { repo: REPO, number: PULL_NUMBER });

      expect(reread).toEqual(NOTHING);
      expect((await linksOf(world, ticket.id)).map((link) => link.state)).toEqual(['open']);
      const [evidence] = await world.db
        .select({ referencedTickets: pullEvidence.referencedTickets, referencedIssues: pullEvidence.referencedIssues })
        .from(pullEvidence)
        .where(eq(pullEvidence.number, PULL_NUMBER));
      expect(evidence).toEqual({ referencedTickets: ticketRefs, referencedIssues: [] });
    });
  });

  test.concurrent('relinkPull links a ticket the stored key references name, once the ticket exists', async () => {
    await withWorld(async (world) => {
      await linkPull(world.deps, pull({ state: 'open', ticketRefs: [{ key: 'DESK-1', fixing: false }] }));
      const ticket = await world.create('desk', 'Created after the pull request was read');
      expect(ticket.key).toBe('DESK-1');

      const reread = await relinkPull(world.deps, { repo: REPO, number: PULL_NUMBER });

      expect(reread).toEqual({ ...NOTHING, linked: 1, moved: 1 });
      expect(await world.statusOf(ticket.key)).toBe('in-review');
    });
  });

  test.concurrent(
    'the link is unlinked when the pull request stops naming the key, and relinked when it names it again',
    async () => {
      await withWorld(async (world) => {
        const ticket = await world.create('desk', 'Named and unnamed');
        const named = pull({ state: 'open', ticketRefs: [{ key: ticket.key, fixing: false }] });
        await linkPull(world.deps, named);

        const dropped = await linkPull(world.deps, pull({ state: 'open' }));

        expect(dropped).toEqual({ ...NOTHING, unlinked: 1 });
        expect((await linksOf(world, ticket.id)).map((link) => link.state)).toEqual(['unlinked']);
        expect(await world.statusOf(ticket.key)).toBe('in-review');
        const reread = await relinkPull(world.deps, { repo: REPO, number: PULL_NUMBER });
        expect(reread).toEqual(NOTHING);

        const again = await linkPull(world.deps, named);

        expect(again).toEqual({ ...NOTHING, restated: 1 });
        expect((await linksOf(world, ticket.id)).map((link) => link.state)).toEqual(['open']);
      });
    },
  );

  test.concurrent('a link a person added by hand is kept when the pull request names no key', async () => {
    await withWorld(async (world) => {
      const ticket = await world.create('desk', 'Linked by hand');
      await addLink(world.deps, {
        key: ticket.key,
        kind: 'pr',
        url: GITHUB_PULL_URL,
        number: PULL_NUMBER,
        state: 'wip',
        actor: world.person,
      });

      const result = await linkPull(world.deps, pull({ state: 'open' }));

      expect(result).toEqual(NOTHING);
      expect((await linksOf(world, ticket.id)).map((link) => link.state)).toEqual(['wip']);
    });
  });
});
