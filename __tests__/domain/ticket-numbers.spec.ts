import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { lockProjectsExclusive, updateProject } from '@desk/domain/projects.ts';
import { SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { type CreateTicketInput, createTicket } from '@desk/domain/tickets.ts';
import { hold, LOCK_WAIT, waitingAdvisoryLocks } from '@tests/fixtures/lock-hold.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { insertProjects, type ProjectFixture } from '@tests/fixtures/projects.ts';
import { type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { asc } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const PROJECTS: readonly ProjectFixture[] = [
  { key: 'SHOP', name: 'Online shop', isDefault: false, repos: [] },
  { key: 'INF', name: 'Infrastructure', isDefault: false, repos: [] },
];

function filing(project: string, fingerprintId: string | null = null): CreateTicketInput {
  return {
    source: 'desk',
    actor: SYSTEM_JOB_ACTOR,
    project: { key: project },
    fields: { title: `Ticket of ${project}`, fingerprintId },
  };
}

function refusedByTheDatabase(deps: TicketDeps, project: string): Promise<unknown> {
  return createTicket(deps, filing(project, 'no-such-fingerprint'));
}

function rolledBackByTheCaller(deps: TicketDeps, project: string): Promise<unknown> {
  return deps.db.transaction(async (tx) => {
    await createTicket({ ...deps, db: tx }, filing(project));
    throw new Error('the caller gave up');
  });
}

async function withProjects(run: (h: ReleaseHarness) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    await insertProjects(h.ticketDeps, PROJECTS);
    await run(h);
  });
}

function counters(h: ReleaseHarness) {
  return h.db
    .select({ key: projects.key, next: projects.nextNumber, revision: projects.revision })
    .from(projects)
    .orderBy(asc(projects.key));
}

describe('ticket numbers', () => {
  test.concurrent('50 tickets in each of two projects, created in parallel with failures, leave no gap', async () => {
    await withProjects(async (h) => {
      const attempts = ['SHOP', 'INF'].flatMap((project) =>
        Array.from({ length: 60 }, (_, index) => {
          if (index % 12 === 5) return refusedByTheDatabase(h.ticketDeps, project);
          if (index % 12 === 11) return rolledBackByTheCaller(h.ticketDeps, project);
          return createTicket(h.ticketDeps, filing(project));
        }),
      );

      const results = await Promise.allSettled(attempts);

      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(20);
      const stored = await h.db.select({ key: tickets.key, number: tickets.number }).from(tickets);
      for (const project of ['SHOP', 'INF']) {
        const held = stored.filter((ticket) => ticket.key.startsWith(`${project}-`));
        expect(held.sort((left, right) => left.number - right.number)).toEqual(
          Array.from({ length: 50 }, (_, index) => ({ key: `${project}-${index + 1}`, number: index + 1 })),
        );
      }
      expect(stored).toHaveLength(100);
      expect(await counters(h)).toEqual([
        { key: 'DESK', next: 1, revision: 1 },
        { key: 'INF', next: 51, revision: 1 },
        { key: 'SHOP', next: 51, revision: 1 },
      ]);
    });
  });

  test.concurrent('a creation waits while a project is edited and goes on when the edit ends', async ({ expect }) => {
    await withProjects(async (h) => {
      const edit = hold(h.db, lockProjectsExclusive);
      let created: ReturnType<typeof createTicket> | undefined;
      try {
        await edit.ready;
        created = createTicket(h.ticketDeps, filing('SHOP'));
        await expect.poll(() => waitingAdvisoryLocks(h.db), LOCK_WAIT).toBe(1);
      } finally {
        edit.release();
        await edit.done;
      }

      expect(await created).toMatchObject({ status: 'created', ticket: { key: 'SHOP-1' } });
    });
  });

  test.concurrent('edits of a project beside creations in it never deadlock and lose no number', async () => {
    await withProjects(async (h) => {
      const edits = async () => {
        const statuses: string[] = [];
        for (let revision = 1; revision <= 10; revision += 1) {
          const input = { key: 'SHOP', revision, workRules: `Rule ${revision}` };
          statuses.push((await updateProject({ ...h.ticketDeps, log: silentLog }, input, SYSTEM_JOB_ACTOR)).status);
        }
        return statuses;
      };

      const [statuses, ...created] = await Promise.all([
        edits(),
        ...Array.from({ length: 30 }, () => createTicket(h.ticketDeps, filing('SHOP')).then((made) => made.status)),
      ]);

      expect(statuses).toEqual(Array.from({ length: 10 }, () => 'updated'));
      expect(created).toEqual(Array.from({ length: 30 }, () => 'created'));
      expect((await counters(h)).find((project) => project.key === 'SHOP')).toEqual({
        key: 'SHOP',
        next: 31,
        revision: 11,
      });
    });
  });
});
