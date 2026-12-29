import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { lessons } from '@desk/database/schemas/lessons.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { lessonStats, recordFeedback } from '@desk/domain/lessons.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { recordFixes } from '@desk/domain/ticket-fixes.ts';
import { createTicket, moveTicket } from '@desk/domain/tickets.ts';
import type { IssueWatcher } from '@desk/github/issue-watcher.ts';
import {
  createLessonHarvester,
  type LessonHarvester,
  type LessonHarvestOptions,
} from '@desk/github/lessons-harvest.ts';
import type { GithubAppTransport } from '@desk/resources/github-app-transport.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { PHI_CORPUS } from '@tests/fixtures/phi-corpus.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { githubWrites, REPO, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const FRAME = 'apps/backend/flows/stock-get.ts';

type LessonTicket = { id: string; key: string };

function harvester(
  h: WatcherHarness,
  extra: { transport?: GithubAppTransport } = {},
  options: Partial<LessonHarvestOptions> = {},
): LessonHarvester {
  const { transport = h.transport } = extra;
  return createLessonHarvester(
    {
      db: h.db,
      clock: h.clock,
      ids: h.ids,
      redact: h.redact,
      repos: { list: async () => [REPO], paused: () => false, transport: () => transport },
      log: silentLog,
    },
    options,
  );
}

function letters(label: number): string {
  return [...String(label)].map((digit) => String.fromCharCode(97 + Number(digit))).join('');
}

function errorEvent(label: number, frames: string[] = [FRAME]) {
  const spanId = label.toString(16).padStart(16, '0');
  return erroredSpanEvent({
    naturalKey: `6bf92f3577b34da6a3ce929d0e0e4738|${spanId}`,
    rawDigest: spanId.repeat(4),
    spanId,
    operation: `flow.case-${letters(label)}`,
    frames: frames.map((file) => ({ file, line: 12 })),
  });
}

async function ticketByKey(h: WatcherHarness, key: string): Promise<LessonTicket> {
  const [row] = await h.db.select({ id: tickets.id, key: tickets.key }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

async function errorTicket(h: WatcherHarness, label: number, frames?: string[]): Promise<LessonTicket> {
  const [key] = await h.ingest([errorEvent(label, frames)]);
  if (key === undefined) throw new Error(`no ticket for error ${label}`);
  return ticketByKey(h, key);
}

function ticketDeps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids, events: createTicketEvents({ onListenerError: () => undefined }) };
}

async function move(h: WatcherHarness, key: string, to: string): Promise<void> {
  h.clock.advance(60_000);
  const result = await moveTicket(
    { ...ticketDeps(h), access: SYSTEM_ACCESS },
    { key, to, force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
  );
  if (result.status !== 'moved') throw new Error(`move to ${to}: ${result.status}`);
}

async function recordPull(h: WatcherHarness, ticket: LessonTicket, prNumber: number, mergeSha: string | null) {
  h.clock.advance(60_000);
  const recorded = await recordFixes(
    { db: h.db, clock: h.clock, ids: h.ids },
    {
      ticketId: ticket.id,
      repo: 'acme/shop',
      fixes: [{ prNumber, mergeSha, mergedAt: h.clock.nowDate(), source: 'cross_reference', backportOfPr: null }],
      actor: SYSTEM_JOB_ACTOR,
    },
  );
  if (recorded.status !== 'recorded') throw new Error(`recordFixes: ${recorded.status}`);
}

async function fixWith(h: WatcherHarness, ticket: LessonTicket, files: string[], title = 'fix stock read fallback') {
  const pull = h.fake.seedPull({ title, files });
  await recordPull(h, ticket, pull.number, pull.mergeCommitSha);
  return pull.number;
}

async function closedTicket(
  h: WatcherHarness,
  label: number,
  files: string[] | null,
  frames?: string[],
): Promise<LessonTicket & { pull: number | null }> {
  const ticket = await errorTicket(h, label, frames);
  const pull = files === null ? null : await fixWith(h, ticket, files);
  await move(h, ticket.key, 'closed');
  return { ...ticket, pull };
}

async function rows(h: WatcherHarness) {
  const found = await h.db
    .select({ lesson: lessons, ticketKey: tickets.key })
    .from(lessons)
    .innerJoin(tickets, eq(tickets.id, lessons.ticketId))
    .orderBy(asc(tickets.number));
  return found.map(({ lesson, ticketKey }) => ({ ...lesson, ticketKey }));
}

function feedback(h: WatcherHarness, key: string, verdict: 'correct' | 'partly' | 'wrong') {
  return recordFeedback(
    { db: h.db, clock: h.clock, ids: h.ids, redact: h.redact, access: SYSTEM_ACCESS },
    { key, verdict, note: null, actorUserId: 'u1' },
  );
}

function pullReads(h: WatcherHarness) {
  return h.fake.calls.filter((call) => call.method === 'GET' && call.path.startsWith('/repos/acme/shop/pulls/')).length;
}

describe('lesson harvest from closed desk tickets', () => {
  test.concurrent('the merged fix of a closed error ticket yields confirmed, missed and no_fix_pr', async () => {
    await withWatcher(async (h) => {
      const confirmed = await errorTicket(h, 1);
      await h.db
        .update(tickets)
        .set({ labels: ['bug', 'backend'], severity: 'S2', confidence: 'high', component: 'c3-201 backend flows' })
        .where(eq(tickets.id, confirmed.id));
      const pull = await fixWith(h, confirmed, [FRAME, 'apps/backend/__tests__/stock-get.spec.ts']);
      await move(h, confirmed.key, 'closed');
      const missed = await closedTicket(h, 2, ['apps/backend/x.ts'], ['apps/frontend/pages/stock.tsx']);
      const noFix = await closedTicket(h, 3, null);
      await errorTicket(h, 4);
      const filed = await createTicket(
        { ...ticketDeps(h), access: SYSTEM_ACCESS },
        {
          source: 'desk',
          fields: { title: 'Filed by a person' },
          actor: SYSTEM_JOB_ACTOR,
        },
      );
      if (filed.status !== 'created') throw new Error(`createTicket: ${filed.status}`);
      await move(h, filed.ticket.key, 'closed');

      const outcome = await harvester(h).pass();

      expect(outcome).toEqual({ status: 'ok', harvested: 3 });
      const harvested = await rows(h);
      expect(harvested.map((row) => [row.ticketKey, row.computedVerdict, row.verdict])).toEqual([
        [confirmed.key, 'confirmed', 'confirmed'],
        [missed.key, 'missed', 'missed'],
        [noFix.key, 'no_fix_pr', 'no_fix_pr'],
      ]);
      expect(harvested[0]).toMatchObject({
        service: 'shop-backend',
        operation: 'flow.case-b',
        errorCode: 'REALTIME-GET_READ_FAILED',
        fixPrNumber: pull,
        fixPrTitle: 'fix stock read fallback',
        fixPaths: ['apps/backend/__tests__/stock-get.spec.ts', FRAME],
        predictedPaths: [FRAME],
        predictedArea: 'backend',
        predictedSeverity: 'S2',
        predictedConfidence: 'high',
        component: 'c3-201',
      });
      expect(harvested[0]?.fingerprintRef).toMatch(/^ed-[0-9a-f]{16}$/);
      expect(harvested[0]?.fixMergedSha).toMatch(/^[0-9a-f]{40}$/);
      expect(harvested[0]?.closedAt).toBeInstanceOf(Date);
      expect(harvested[2]?.fixPrNumber).toBeNull();
      expect(githubWrites(h)).toEqual([]);
    });
  });

  test.concurrent('a sibling file is partial, and a ticket with no stack frame is no_prediction', async () => {
    await withWatcher(async (h) => {
      await closedTicket(h, 1, ['apps/backend/flows/stock-list.ts']);
      await closedTicket(h, 2, [FRAME], []);

      await harvester(h).pass();

      const harvested = await rows(h);
      expect(harvested.map((row) => row.verdict)).toEqual(['partial', 'no_prediction']);
      expect(harvested[1]?.predictedPaths).toEqual([]);
    });
  });

  test.concurrent('a lesson keeps only allowlisted values of an edited ticket and its events', async () => {
    await withWatcher(async (h) => {
      const ticket = await closedTicket(h, 1, [FRAME]);
      await h.db
        .update(tickets)
        .set({
          component: 'Erika Mustermann, Geburtsdatum 12.04.1980',
          labels: ['Erika Mustermann', 'Backend'],
        })
        .where(eq(tickets.id, ticket.id));
      await h.db.update(errorEvents).set({
        errorCode: 'E11.9 Erika Mustermann',
        exceptionType: 'Erika Mustermann',
        frames: [
          { file: FRAME, line: 12, function: null },
          { file: 'Erika Mustermann', line: 11, function: 'Mustermann' },
        ],
      });

      await harvester(h).pass();

      const harvested = await rows(h);
      expect(harvested[0]).toMatchObject({
        component: null,
        errorCode: null,
        exceptionType: null,
        predictedArea: 'backend',
        predictedPaths: [FRAME],
      });
      for (const value of PHI_CORPUS) expect(JSON.stringify(harvested), value).not.toContain(value);
    });
  });

  test.concurrent(
    'the predicted area is one the project of the ticket lists, never one of another project',
    async () => {
      await withWatcher(async (h) => {
        await insertProjects(h, [
          { key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [], areaLabels: ['kiosk-screen'] },
        ]);
        const ticket = await closedTicket(h, 1, [FRAME]);
        await h.db
          .update(tickets)
          .set({ labels: ['kiosk-screen'] })
          .where(eq(tickets.id, ticket.id));

        await harvester(h).pass();

        expect((await rows(h))[0]).toMatchObject({ predictedArea: null });
      });
    },
  );

  test.concurrent('a grouped ticket is not a lesson, and is one again once it is ungrouped', async () => {
    await withWatcher(async (h) => {
      const canonical = await closedTicket(h, 1, [FRAME]);
      const member = await closedTicket(h, 2, null);
      await harvester(h).pass();
      expect((await lessonStats(h.db, SYSTEM_ACCESS, { months: 12 })).overall).toMatchObject({ total: 2 });

      await h.db.update(tickets).set({ canonicalTicketId: canonical.id }).where(eq(tickets.id, member.id));
      await harvester(h).pass();

      const [kept, dropped] = await rows(h);
      expect(kept).toMatchObject({ ticketKey: canonical.key, deletedAt: null });
      expect(dropped).toMatchObject({ ticketKey: member.key });
      expect(dropped?.deletedAt).not.toBeNull();
      expect((await lessonStats(h.db, SYSTEM_ACCESS, { months: 12 })).overall).toMatchObject({ total: 1 });
      expect(await feedback(h, member.key, 'correct')).toMatchObject({ status: 'recorded', ticketKey: canonical.key });

      await h.db.update(tickets).set({ canonicalTicketId: null }).where(eq(tickets.id, member.id));
      await harvester(h).pass();

      expect((await rows(h))[1]).toMatchObject({ ticketKey: member.key, deletedAt: null });
    });
  });

  test.concurrent('feedback by the fingerprint ref of an error finds its lesson', async () => {
    await withWatcher(async (h) => {
      const ticket = await closedTicket(h, 1, [FRAME]);
      await harvester(h).pass();
      const [row] = await rows(h);

      expect(await feedback(h, row?.fingerprintRef ?? '', 'wrong')).toMatchObject({
        status: 'recorded',
        ticketKey: ticket.key,
        verdict: 'missed',
      });
    });
  });

  test.concurrent('a second pass never duplicates a lesson and does not read an unchanged ticket again', async () => {
    await withWatcher(async (h) => {
      await closedTicket(h, 1, [FRAME]);
      const harvest = harvester(h);
      await harvest.pass();
      const before = pullReads(h);

      const again = await harvest.pass();

      expect(again).toEqual({ status: 'ok', harvested: 0 });
      expect(pullReads(h)).toBe(before);
      expect(await rows(h)).toHaveLength(1);
    });
  });

  test.concurrent('a reopened and re-closed ticket updates its lesson and keeps a human verdict', async () => {
    await withWatcher(async (h) => {
      const ticket = await closedTicket(h, 1, ['apps/frontend/a.ts']);
      const harvest = harvester(h);
      await harvest.pass();
      expect((await rows(h))[0]).toMatchObject({ verdict: 'missed' });
      await feedback(h, ticket.key, 'partly');

      await move(h, ticket.key, 'ready');
      const second = await fixWith(h, ticket, [FRAME]);
      await move(h, ticket.key, 'closed');
      expect(await harvest.pass()).toEqual({ status: 'ok', harvested: 1 });

      const harvested = await rows(h);
      expect(harvested).toHaveLength(1);
      expect(harvested[0]).toMatchObject({ fixPrNumber: second, computedVerdict: 'confirmed', verdict: 'partial' });
    });
  });

  test.concurrent('PR titles that could carry patient data are omitted, never stored', async () => {
    await withWatcher(async (h) => {
      const keys = await h.ingest(PHI_CORPUS.map((_, index) => errorEvent(index + 1)));
      for (const [index, value] of PHI_CORPUS.entries()) {
        const ticket = await ticketByKey(h, keys[index] ?? '');
        await fixWith(h, ticket, [FRAME], index % 2 === 0 ? `fix billing for ${value}` : `${value}: fix billing`);
        await move(h, ticket.key, 'closed');
      }

      await harvester(h, {}, { maxTicketsPerPass: PHI_CORPUS.length }).pass();

      const harvested = await rows(h);
      expect(harvested).toHaveLength(PHI_CORPUS.length);
      const stored = JSON.stringify(harvested);
      for (const value of PHI_CORPUS) expect(stored, value).not.toContain(value);
      expect(harvested.every((row) => row.fixPrTitle === null)).toBe(true);
    });
  });

  test.concurrent('a transient PR lookup failure stores nothing and is retried on the next pass', async () => {
    await withWatcher(async (h) => {
      const closed = await closedTicket(h, 1, [FRAME]);
      let failures = 1;
      const harvest = harvester(h, {
        transport: {
          ...h.transport,
          getPullRequest: async (number) => {
            if (failures > 0) {
              failures -= 1;
              return { status: 'http_error', code: 503 };
            }
            return h.transport.getPullRequest(number);
          },
        },
      });

      expect(await harvest.pass()).toEqual({ status: 'http_error', code: 503 });
      expect(await rows(h)).toHaveLength(0);

      await harvest.pass();
      expect((await rows(h))[0]).toMatchObject({ ticketKey: closed.key, verdict: 'confirmed' });
    });
  });

  test.concurrent('a fix whose pull request is gone does not stop the pass', async () => {
    await withWatcher(async (h) => {
      const gone = await errorTicket(h, 1);
      await recordPull(h, gone, 999, null);
      await move(h, gone.key, 'closed');
      await closedTicket(h, 2, [FRAME]);

      expect(await harvester(h).pass()).toEqual({ status: 'ok', harvested: 2 });

      const harvested = await rows(h);
      expect(harvested.map((row) => row.verdict)).toEqual(['no_fix_pr', 'confirmed']);
      expect(harvested[0]).toMatchObject({ fixPrNumber: 999, fixPrTitle: null, fixPaths: [] });
    });
  });

  test.concurrent('a predicted path is stored only when the fix changed it', async () => {
    await withWatcher(async (h) => {
      await closedTicket(h, 1, [FRAME], [FRAME, 'apps/backend/real.ts', 'apps/backend/removed.ts']);

      await harvester(h).pass();

      expect((await rows(h))[0]?.predictedPaths).toEqual([FRAME]);
    });
  });

  test.concurrent('a pass stops at its ticket limit and the next one takes the rest', async () => {
    await withWatcher(async (h) => {
      for (const label of [1, 2, 3]) await closedTicket(h, label, null);
      const harvest = harvester(h, {}, { maxTicketsPerPass: 2 });

      expect(await harvest.pass()).toEqual({ status: 'ok', harvested: 2 });
      expect(await harvest.pass()).toEqual({ status: 'ok', harvested: 1 });
    });
  });

  test.concurrent('a rate limit is reported to the watcher and nothing is stored for that repository', async () => {
    await withWatcher(async (h) => {
      await closedTicket(h, 1, [FRAME]);
      h.fake.rateLimitNext(1, 30);

      expect(await harvester(h).pass()).toEqual({ status: 'rate_limited', retryAfterMs: 30_000 });
      expect(await rows(h)).toHaveLength(0);
    });
  });

  test.concurrent('the issue watcher runs the harvest on its sync interval', async () => {
    await withWatcher(async (h) => {
      await closedTicket(h, 1, [FRAME]);
      const poller = h.watcher({ options: { syncIntervalMs: 60_000 }, lessons: harvester(h) });

      await poller.tick();

      expect(await rows(h)).toHaveLength(1);
    });
  });
});

const SYNC_MS = 60_000;

function harvestLogs(h: WatcherHarness) {
  return h.logs.filter((line) => line.level !== 'info' && line.msg.startsWith('desk lessons harvest'));
}

async function failingHarvestPass(h: WatcherHarness, poller: IssueWatcher, status: number): Promise<void> {
  h.fake.failWith(status, { times: 1, match: 'GET /repos/acme/shop/pulls' });
  h.clock.advance(SYNC_MS);
  await poller.tick();
}

describe('lessons harvest: transient GitHub failures', () => {
  test.concurrent(
    'a one-off 502 on the lessons harvest warns, the next pass harvests, and a later 502 counts from 1 again',
    async () => {
      await withWatcher(async (h) => {
        await closedTicket(h, 1, [FRAME]);
        const poller = h.watcher({ options: { syncIntervalMs: SYNC_MS }, lessons: harvester(h) });

        await failingHarvestPass(h, poller, 502);
        expect(harvestLogs(h)).toEqual([
          {
            level: 'warn',
            msg: 'desk lessons harvest will retry',
            attributes: { code: 'http_502', failures: 1 },
          },
        ]);
        expect(await rows(h)).toHaveLength(0);

        h.clock.advance(SYNC_MS);
        await poller.tick();
        expect(await rows(h)).toHaveLength(1);
        expect(harvestLogs(h)).toHaveLength(1);

        await closedTicket(h, 2, [FRAME]);
        await failingHarvestPass(h, poller, 502);
        expect(harvestLogs(h).at(-1)).toEqual({
          level: 'warn',
          msg: 'desk lessons harvest will retry',
          attributes: { code: 'http_502', failures: 1 },
        });
        expect(h.logs.filter((line) => line.attributes?.['error.source'] === 'lessons.harvest')).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a third consecutive transient failure is a lessons.harvest error, and later failures stay errors',
    async () => {
      await withWatcher(async (h) => {
        await closedTicket(h, 1, [FRAME]);
        const poller = h.watcher({ options: { syncIntervalMs: SYNC_MS }, lessons: harvester(h) });

        for (const status of [504, 502, 500, 503]) await failingHarvestPass(h, poller, status);

        expect(harvestLogs(h)).toEqual([
          {
            level: 'warn',
            msg: 'desk lessons harvest will retry',
            attributes: { code: 'http_504', failures: 1 },
          },
          {
            level: 'warn',
            msg: 'desk lessons harvest will retry',
            attributes: { code: 'http_502', failures: 2 },
          },
          {
            level: 'error',
            msg: 'desk lessons harvest failed',
            attributes: { code: 'http_500', failures: 3, 'error.source': 'lessons.harvest' },
          },
          {
            level: 'error',
            msg: 'desk lessons harvest failed',
            attributes: { code: 'http_503', failures: 4, 'error.source': 'lessons.harvest' },
          },
        ]);
      });
    },
  );

  test.concurrent('a permanent 422 is a lessons.harvest error on its first failure', async () => {
    await withWatcher(async (h) => {
      await closedTicket(h, 1, [FRAME]);
      const poller = h.watcher({ options: { syncIntervalMs: SYNC_MS }, lessons: harvester(h) });

      await failingHarvestPass(h, poller, 422);

      expect(harvestLogs(h)).toEqual([
        {
          level: 'error',
          msg: 'desk lessons harvest failed',
          attributes: { code: 'http_422', failures: 1, 'error.source': 'lessons.harvest' },
        },
      ]);
    });
  });
});
