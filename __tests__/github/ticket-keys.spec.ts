import { lessons } from '@desk/database/schemas/lessons.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { removeProject } from '@desk/domain/projects.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket, moveTicket, updateFields } from '@desk/domain/tickets.ts';
import { createLessonHarvester } from '@desk/github/lessons-harvest.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { insertProjects, type ProjectFixture } from '@tests/fixtures/projects.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const PROJECTS: readonly ProjectFixture[] = [
  { key: 'SHOP', name: 'Online shop', isDefault: false, repos: ['acme/shop'] },
  { key: 'INF', name: 'Infrastructure', isDefault: false, repos: [] },
];

function ticketDeps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids, events: createTicketEvents({ onListenerError: () => undefined }) };
}

async function file(h: WatcherHarness, project: string): Promise<string> {
  const result = await createTicket(
    { ...ticketDeps(h), access: SYSTEM_ACCESS },
    {
      source: 'desk',
      actor: SYSTEM_JOB_ACTOR,
      project: { key: project },
      fields: { title: `Ticket of ${project}` },
    },
  );
  if (result.status !== 'created') throw new Error(result.status);
  return result.ticket.key;
}

async function move(h: WatcherHarness, key: string, project: string): Promise<void> {
  const result = await updateFields(
    { ...ticketDeps(h), access: SYSTEM_ACCESS },
    { key, patch: { project }, actor: SYSTEM_JOB_ACTOR },
  );
  if (result.status !== 'updated') throw new Error(result.status);
}

async function filed(h: WatcherHarness): Promise<void> {
  await insertProjects(h, PROJECTS);
  for (const project of ['DESK', 'INF', 'SHOP']) {
    for (let index = 0; index < 3; index += 1) await file(h, project);
  }
}

async function board(h: WatcherHarness): Promise<Record<string, { status: string; links: string[] }>> {
  const rows = await h.db
    .select({ key: tickets.key, status: workflowStatuses.key, url: ticketLinks.url })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(ticketLinks, and(eq(ticketLinks.ticketId, tickets.id), isNull(ticketLinks.deletedAt)))
    .orderBy(asc(tickets.id), asc(ticketLinks.id));
  const found: Record<string, { status: string; links: string[] }> = {};
  for (const row of rows) {
    const held = found[row.key] ?? { status: row.status, links: [] };
    if (row.url !== null) held.links.push(row.url);
    found[row.key] = held;
  }
  return found;
}

const closedBy = (number: number) => ({ status: 'closed', links: [`https://github.com/acme/shop/pull/${number}`] });

describe('ticket keys through the mirror', () => {
  test.concurrent('a pull request that names INF-3 moves that ticket and no other', async () => {
    await withWatcher(async (h) => {
      await filed(h);
      const before = await board(h);
      const pull = h.fake.seedPull({ title: 'fix: rotate the certificate (inf-3)', files: [] });

      await h.mirror().pass();

      expect(Object.keys(before)).toHaveLength(9);
      expect(await board(h)).toEqual({ ...before, 'INF-3': closedBy(pull.number) });
    });
  });

  test.concurrent('a ticket that moved to another project is still found by its key in a pull request', async () => {
    await withWatcher(async (h) => {
      await filed(h);
      await move(h, 'INF-3', 'SHOP');
      const before = await board(h);
      const pull = h.fake.seedPull({
        title: 'fix: retry the upload',
        body: 'Fixes INF-3',
        headRef: 'users/alice/inf-3-retry',
        files: [],
      });

      await h.mirror().pass();

      expect(await board(h)).toEqual({ ...before, 'INF-3': closedBy(pull.number) });
      expect([await file(h, 'SHOP'), await file(h, 'INF')]).toEqual(['SHOP-4', 'INF-4']);
    });
  });

  test.concurrent('one pull request names tickets of two projects, and a false friend names none', async () => {
    await withWatcher(async (h) => {
      await filed(h);
      const before = await board(h);
      const pull = h.fake.seedPull({
        title: 'fix: read UTF-8 names (SHOP-1, inf-2)',
        body: 'SHA-256 and ISO-8601 stay as they are.',
        files: [],
      });

      await h.mirror().pass();

      expect(await board(h)).toEqual({
        ...before,
        'SHOP-1': closedBy(pull.number),
        'INF-2': closedBy(pull.number),
      });
    });
  });

  test.concurrent('the lesson harvest, a few tickets per pass, learns from each closed error once', async () => {
    await withWatcher(async (h) => {
      await insertProjects(h, [
        { key: 'SHOP', name: 'Online shop', isDefault: false, repos: [] },
        { key: 'INF', name: 'Infrastructure', isDefault: false, repos: [] },
      ]);
      await h.addErrorSource('shop-source', { project: 'SHOP' });
      await h.addErrorSource('infra-source', { project: 'INF' });
      const eventsOf = (service: string) =>
        ['a', 'b', 'c'].map((letter, index) => {
          const spanId = `${service === 'rack' ? 1 : 2}${index}`.padStart(16, '0');
          return erroredSpanEvent({
            service,
            spanId,
            naturalKey: `6bf92f3577b34da6a3ce929d0e0e4738|${spanId}`,
            rawDigest: spanId.repeat(4),
            operation: `flow.case-${letter}`,
          });
        });
      await h.ingestInto('shop-source', eventsOf('shop-backend'));
      await h.ingestInto('infra-source', eventsOf('rack'));
      const keys = (await h.db.select({ key: tickets.key }).from(tickets)).map((row) => row.key);
      for (const key of keys) {
        await moveTicket(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          { key, to: 'closed', force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
        );
      }
      const harvester = createLessonHarvester(
        {
          db: h.db,
          clock: h.clock,
          ids: h.ids,
          redact: h.redact,
          repos: {
            list: async () => [{ owner: 'acme', name: 'shop' }],
            paused: () => false,
            transport: () => h.transport,
          },
          log: silentLog,
        },
        { maxTicketsPerPass: 2 },
      );

      const passes = [];
      for (let pass = 0; pass < 4; pass += 1) passes.push(await harvester.pass());

      const learned = await h.db
        .select({ key: tickets.key })
        .from(lessons)
        .innerJoin(tickets, eq(tickets.id, lessons.ticketId));
      expect([...keys].sort()).toEqual(['INF-1', 'INF-2', 'INF-3', 'SHOP-1', 'SHOP-2', 'SHOP-3']);
      expect(passes).toEqual([2, 2, 2, 0].map((harvested) => ({ status: 'ok', harvested })));
      expect(learned.map((row) => row.key).sort()).toEqual([...keys].sort());
    });
  });

  test.concurrent('the key of a ticket whose first project was removed still counts', async () => {
    await withWatcher(async (h) => {
      await filed(h);
      await insertProjects(h, [{ key: 'OLD', name: 'Old till', isDefault: false, repos: [] }]);
      const key = await file(h, 'OLD');
      await move(h, key, 'SHOP');
      const [old] = await h.db.select({ revision: projects.revision }).from(projects).where(eq(projects.key, 'OLD'));
      const removed = await removeProject(
        { ...h, access: SYSTEM_ACCESS },
        { key: 'OLD', revision: old?.revision ?? 0 },
        SYSTEM_JOB_ACTOR,
      );
      const before = await board(h);
      const pull = h.fake.seedPull({ title: `fix: the old till (${key})`, files: [] });

      await h.mirror().pass();

      expect(removed).toEqual({ status: 'removed', key: 'OLD' });
      expect(await board(h)).toEqual({ ...before, 'OLD-1': closedBy(pull.number) });
    });
  });
});
