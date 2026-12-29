import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { releaseContainmentCache } from '@desk/database/schemas/release-containment-cache.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { listBackportCandidates, markBackportsChecked } from '@desk/domain/fix-backports.ts';
import { listLinkedPullCandidates } from '@desk/domain/fix-linked-pulls.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listPendingChecks } from '@desk/domain/release-rollout.ts';
import { loadTrackingSnapshot } from '@desk/domain/release-tracking.ts';
import { replaceTrackingRules } from '@desk/domain/release-tracking-rules.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { recordFixes } from '@desk/domain/ticket-fixes.ts';
import {
  addLink,
  type CreateTicketInput,
  createTicket,
  listTickets,
  TICKET_SORT_FIELDS,
} from '@desk/domain/tickets.ts';
import { listCorrelationCandidates, markCorrelationChecked } from '@desk/domain/trace-correlation.ts';
import { createTrackingSweep } from '@desk/scan/tracking-sweep.ts';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { defaultProjectId, insertProjects, type ProjectFixture } from '@tests/fixtures/projects.ts';
import { RELEASE_REPO, type ReleaseHarness, shaOf, withRelease } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const PROJECTS: readonly ProjectFixture[] = [
  { key: 'SHOP', name: 'Online shop', isDefault: false, repos: [] },
  { key: 'INF', name: 'Infrastructure', isDefault: false, repos: [] },
];

type Filed = { id: string; key: string };

async function file(h: ReleaseHarness, project: string, fields: Partial<CreateTicketInput['fields']> = {}) {
  const result = await createTicket(h.ticketDeps, {
    source: fields.fingerprintId == null ? 'desk' : 'error',
    actor: SYSTEM_JOB_ACTOR,
    project: { key: project },
    fields: { title: `Ticket of ${project}`, ...fields },
  });
  if (result.status !== 'created') throw new Error(result.status);
  return { id: result.ticket.id, key: result.ticket.key };
}

async function pairs(h: ReleaseHarness, count: number, fields: Partial<CreateTicketInput['fields']> = {}) {
  const made: Filed[] = [];
  for (let index = 0; index < count; index += 1) {
    for (const project of ['SHOP', 'INF']) made.push(await file(h, project, fields));
  }
  return made;
}

async function withPairs(count: number, run: (h: ReleaseHarness, made: Filed[]) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    await insertProjects(h.ticketDeps, PROJECTS);
    await run(h, await pairs(h, count));
  });
}

async function drain<T>(next: () => Promise<readonly T[]>, mark: (item: T) => Promise<unknown>): Promise<T[]> {
  const seen: T[] = [];
  for (let round = 0; round < 20; round += 1) {
    const batch = await next();
    if (batch.length === 0) return seen;
    for (const item of batch) {
      seen.push(item);
      await mark(item);
    }
  }
  throw new Error('the pass never ran out of candidates');
}

const sorted = (values: readonly string[]) => [...values].sort();

async function fixedPairs(h: ReleaseHarness, made: readonly Filed[]): Promise<void> {
  await h.configure();
  for (const [index, ticket] of made.entries()) {
    await h.adopt(ticket.key, { status: 'fix-merged', fixes: [{ prNumber: 100 + index }] });
  }
}

describe('paged passes with two projects whose numbers overlap', () => {
  test.concurrent('the tracking sweep closes each untracked ticket once, a page at a time', async () => {
    await withPairs(5, async (h, made) => {
      for (const ticket of made) {
        await h.adopt(ticket.key, { status: 'fix-merged' });
        await h.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, ticket.id));
      }
      const sweep = createTrackingSweep(
        { ...h.ticketDeps, log: silentLog, timer: { after: () => () => undefined } },
        { intervalMs: 60_000, batchSize: 3 },
      );

      const closedAfterTick: string[][] = [];
      for (let tick = 0; tick < 4; tick += 1) {
        await sweep.tick();
        const statuses = await Promise.all(made.map((ticket) => h.statusOf(ticket.key)));
        closedAfterTick.push(made.filter((_, index) => statuses[index] === 'closed').map((ticket) => ticket.key));
      }

      const keys = made.map((ticket) => ticket.key);
      expect(closedAfterTick).toEqual([keys.slice(0, 3), keys.slice(0, 6), keys.slice(0, 9), keys]);
      for (const key of keys) {
        expect((await h.historyOf(key, 'status')).map((entry) => entry.to)).toEqual(['fix-merged', 'closed']);
      }
    });
  });

  test.concurrent('a change of the tracking rules closes each ticket once over several pages', async () => {
    await withRelease(async (h) => {
      await insertProjects(h.ticketDeps, PROJECTS);
      const fields = { labels: ['no-release'] };
      const made = [await file(h, 'DESK', fields), ...(await pairs(h, 2, fields))];
      for (const ticket of made) await h.adopt(ticket.key, { status: 'fix-merged' });
      const { revision } = await loadTrackingSnapshot(h.db);

      const result = await replaceTrackingRules(h.ticketDeps, {
        revision,
        actor: SYSTEM_JOB_ACTOR,
        rules: [{ outcome: 'untracked', labels: ['no-release'], sources: [], types: [], repos: [], note: null }],
        closeTickets: true,
        closePageSize: 2,
      });

      if (result.status !== 'ok') throw new Error(result.status);
      expect(made).toHaveLength(5);
      expect(result.failed).toEqual([]);
      expect(sorted(result.closed.map((entry) => entry.key))).toEqual(sorted(made.map((ticket) => ticket.key)));
    });
  });

  test.concurrent.each(
    TICKET_SORT_FIELDS.flatMap((sort) => [
      { sort, direction: 'asc' as const },
      { sort, direction: 'desc' as const },
    ]),
  )('the ticket list sorted by $sort $direction holds each ticket on exactly one page', async ({ sort, direction }) => {
    await withPairs(11, async (h, made) => {
      const seen: string[] = [];
      for (let offset = 0; offset < made.length; offset += 4) {
        const page = await listTickets(h.ticketDeps, { sort, direction, limit: 4, offset });
        seen.push(...page.tickets.map((ticket) => ticket.key));
      }

      expect(seen).toHaveLength(22);
      expect(sorted(seen)).toEqual(sorted(made.map((ticket) => ticket.key)));
    });
  });

  test.concurrent('sorted by key, the project comes first and then the number as a number', async () => {
    await withPairs(11, async (h) => {
      const keys = async (direction: 'asc' | 'desc') =>
        (await listTickets(h.ticketDeps, { sort: 'key', direction, limit: 50, offset: 0 })).tickets.map(
          (ticket) => ticket.key,
        );
      const numbered = (project: string) => Array.from({ length: 11 }, (_, index) => `${project}-${index + 1}`);
      const expected = [...numbered('INF'), ...numbered('SHOP')];

      expect(await keys('asc')).toEqual(expected);
      expect(await keys('desc')).toEqual([...expected].reverse());
    });
  });

  test.concurrent('trace correlation checks each open error ticket once', async () => {
    await withRelease(async (h) => {
      await insertProjects(h.ticketDeps, PROJECTS);
      const now = h.clock.nowDate();
      const made: Filed[] = [];
      for (let index = 0; index < 5; index += 1) {
        for (const project of ['SHOP', 'INF']) {
          const id = h.auth.ids.generate();
          await h.db.insert(fingerprints).values({
            id,
            projectId: await defaultProjectId(h.db),
            hash: `${project}-${index}`,
            keyParts: { service: 'svc', kind: 'log', codeOrType: null, operation: null, messageTemplate: 'boom' },
            firstSeenAt: now,
            lastSeenAt: now,
            createdAt: now,
            createdBy: 'test',
          });
          made.push(await file(h, project, { fingerprintId: id }));
        }
      }
      const checkedBefore = h.clock.nowDate();

      const seen = await drain(
        () => listCorrelationCandidates(h.db, SYSTEM_ACCESS, { activeSince: now, checkedBefore, limit: 3 }),
        (candidate) =>
          markCorrelationChecked({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, { ticketId: candidate.ticketId }),
      );

      expect(sorted(seen.map((candidate) => candidate.ticketId))).toEqual(sorted(made.map((ticket) => ticket.id)));
    });
  });

  test.concurrent('the backport search looks at each fix once', async () => {
    await withPairs(5, async (h, made) => {
      await fixedPairs(h, made);
      const checkedBefore = h.clock.nowDate();
      h.clock.advance(1_000);

      const seen = await drain(
        () => listBackportCandidates(h.db, SYSTEM_ACCESS, { checkedBefore, limit: 3 }),
        (candidate) => markBackportsChecked(h.fixDeps, candidate.fixId),
      );

      expect(sorted(seen.map((candidate) => candidate.ticketId))).toEqual(sorted(made.map((ticket) => ticket.id)));
    });
  });

  test.concurrent('the search for further fixes reads each linked pull request once', async () => {
    await withPairs(5, async (h, made) => {
      await fixedPairs(h, made);
      for (const [index, ticket] of made.entries()) {
        const number = 200 + index;
        const linked = await addLink(h.ticketDeps, {
          key: ticket.key,
          kind: 'pr',
          url: `https://github.com/${RELEASE_REPO}/pull/${number}`,
          number,
          state: 'merged',
          actor: SYSTEM_JOB_ACTOR,
        });
        if (linked.status !== 'created') throw new Error(linked.status);
      }

      const seen = await drain(
        () => listLinkedPullCandidates(h.db, SYSTEM_ACCESS, { closedSince: h.clock.nowDate(), limit: 3 }),
        (candidate) =>
          recordFixes(h.fixDeps, {
            ticketId: candidate.ticketId,
            repo: candidate.repo,
            fixes: [
              {
                prNumber: candidate.prNumber,
                mergeSha: shaOf(candidate.prNumber),
                mergedAt: h.clock.nowDate(),
                source: 'cross_reference',
                backportOfPr: null,
              },
            ],
            actor: SYSTEM_JOB_ACTOR,
          }),
      );

      expect(sorted(seen.map((candidate) => candidate.ticketId))).toEqual(sorted(made.map((ticket) => ticket.id)));
    });
  });

  test.concurrent(
    'the release check of a project compares the fix of each of its tickets once per version',
    async () => {
      await withPairs(5, async (h, made) => {
        const listed = await h.configure();
        const owners = [
          { project: 'SHOP', repo: 'acme/web' },
          { project: 'INF', repo: 'acme/infra' },
        ];
        const owned = owners.map((owner) => ({
          ...owner,
          tickets: made.filter((ticket) => ticket.key.startsWith(`${owner.project}-`)),
        }));
        for (const { repo, tickets: filed } of owned) {
          for (const [index, ticket] of filed.entries()) {
            await h.adopt(ticket.key, { status: 'fix-merged', fixes: [{ prNumber: 100 + index, repo }] });
          }
        }

        for (const { project, repo, tickets: filed } of owned) {
          await holdRepos(h.db, [repo], { key: project });
          const saved = await saveEnvironments(
            { ...h.fixDeps, access: SYSTEM_ACCESS },
            listed.map((view) => ({ ...inputOf(view), repo })),
            { project },
          );
          if (saved.status !== 'ok') throw new Error(saved.status);
          const environmentId = saved.environments.find((environment) => environment.key === 'dev')?.id ?? '';

          const seen = await drain(
            () =>
              listPendingChecks(h.db, SYSTEM_ACCESS, {
                environmentId,
                repo,
                version: '1.0.0',
                limit: 3,
                scope: { kind: 'lifecycle' },
              }),
            (check) =>
              h.db.insert(releaseContainmentCache).values({
                id: h.auth.ids.generate(),
                repo,
                sha: check.mergeSha,
                version: '1.0.0',
                contained: false,
                checkedAt: h.clock.nowDate(),
                createdAt: h.clock.nowDate(),
                createdBy: 'test',
              }),
          );

          expect(filed).toHaveLength(5);
          expect(sorted(seen.map((check) => check.ticketId))).toEqual(sorted(filed.map((ticket) => ticket.id)));
        }
      });
    },
  );
});
