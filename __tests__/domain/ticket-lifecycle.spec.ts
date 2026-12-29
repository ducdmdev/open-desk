import { deskSchema } from '@desk/database/schema.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { recordPoll } from '@desk/domain/environment-polling.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { recordFixes, supersedeFixes } from '@desk/domain/ticket-fixes.ts';
import { lifecycleSummaries, ticketLifecycle, ticketLifecycleByKey } from '@desk/domain/ticket-lifecycle.ts';
import { RELEASE_REPO, type ReleaseHarness, recordedOf, shaOf, withRelease } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { describe, expect, test } from 'vitest';

function environmentId(h: ReleaseHarness, key: string): string {
  const id = h.environmentIds[key];
  if (id === undefined) throw new Error(`environment ${key} is not configured`);
  return id;
}

function deps(h: ReleaseHarness) {
  return { db: h.db, clock: h.clock };
}

function summary(key: string, name: string, fields: object) {
  return {
    key,
    name,
    statusKey: `ready-on-${key}`,
    isClosing: false,
    runningVersion: null,
    runningSince: null,
    fixed: false,
    lapsed: false,
    covered: 0,
    total: 1,
    ...fields,
  };
}

async function deployTo(
  h: ReleaseHarness,
  ticketId: string,
  key: string,
  version: string,
  fixIds: readonly string[],
  deployedAt = h.clock.nowDate(),
) {
  return recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    { ticketId, environmentId: environmentId(h, key), version, deployedAt, fixIds, mode: 'apply' },
  );
}

async function countingDb(url: string) {
  const client = postgres(url, { max: 1, onnotice: () => undefined });
  const counter = { queries: 0 };
  const db = drizzle(client, {
    schema: deskSchema,
    logger: {
      logQuery: () => {
        counter.queries += 1;
      },
    },
  });
  return { db, counter, end: () => client.end() };
}

describe('ticketLifecycle', () => {
  test.concurrent(
    'lists every fix, and per environment what runs, what is fixed and when the error was last seen',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        await h.addErrorSource('dev-source', { environmentTag: 'dev' });
        await h.addErrorSource('staging-source', { environmentTag: 'staging-tag', environment: 'staging' });
        await h.addErrorSource('eu-source', { environmentTag: 'prod-eu', environment: 'production' });
        await h.addErrorSource('qa-source', { environmentTag: 'qa' });
        const key = await h.occurrence('dev-source', '2026-11-25T06:00:00.000Z', 'n1');
        await h.occurrence('staging-source', '2026-11-25T06:30:00.000Z', 'n2');
        await h.occurrence('dev-source', '2026-11-25T05:00:00.000Z', 'n3');
        await h.occurrence('eu-source', '2026-11-25T07:00:00.000Z', 'n4');
        await h.occurrence('qa-source', '2026-11-25T07:30:00.000Z', 'n5');
        const ticket = await h.adopt(key, { status: 'fix-merged', fixes: [{ prNumber: 400 }] });
        await supersedeFixes(h.fixDeps, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR, reason: 'reopened_on_github' });
        const live = await h.adopt(key, { status: 'fix-merged', fixes: [{ prNumber: 401 }] });
        const backport = recordedOf(
          await recordFixes(h.fixDeps, {
            ticketId: ticket.id,
            repo: RELEASE_REPO,
            fixes: [{ prNumber: 402, mergeSha: shaOf(402), mergedAt: null, source: 'backport', backportOfPr: 401 }],
            actor: SYSTEM_JOB_ACTOR,
          }),
        );
        expect(backport.added).toHaveLength(1);
        await recordPoll(
          { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
          { environmentId: environmentId(h, 'dev'), result: { version: '1.116.0', error: null } },
        );
        await recordPoll(
          { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
          { environmentId: environmentId(h, 'staging'), result: { version: '1.115.0', error: null } },
        );
        await deployTo(h, ticket.id, 'dev', '1.116.0', live.fixIds, new Date('2026-11-25T08:05:00Z'));

        const view = await ticketLifecycle({ ...deps(h), access: SYSTEM_ACCESS }, ticket.id);

        expect(view).toEqual({
          configured: true,
          fixesHidden: false,
          fixMergedAt: '2026-11-25T08:00:00Z',
          fixes: [
            {
              repo: RELEASE_REPO,
              prNumber: 400,
              url: 'https://github.com/acme/shop/pull/400',
              source: 'close_commit',
              mergedAt: '2026-11-25T08:00:00Z',
              backportOfPrNumber: null,
              covers: [],
              required: false,
              excluded: null,
              supersededAt: '2026-11-25T08:00:00Z',
            },
            {
              repo: RELEASE_REPO,
              prNumber: 401,
              url: 'https://github.com/acme/shop/pull/401',
              source: 'close_commit',
              mergedAt: '2026-11-25T08:00:00Z',
              backportOfPrNumber: null,
              covers: [],
              required: true,
              excluded: null,
              supersededAt: null,
            },
            {
              repo: RELEASE_REPO,
              prNumber: 402,
              url: 'https://github.com/acme/shop/pull/402',
              source: 'backport',
              mergedAt: null,
              backportOfPrNumber: 401,
              covers: [401],
              required: false,
              excluded: null,
              supersededAt: null,
            },
          ],
          environments: [
            {
              key: 'dev',
              name: 'Dev',
              position: 0,
              isClosing: false,
              enabled: true,
              runningVersion: '1.116.0',
              runningSince: '2026-11-25T08:00:00Z',
              fixed: { version: '1.116.0', deployedAt: '2026-11-25T08:05:00Z', prNumber: 401 },
              lapsed: null,
              coverage: { covered: 1, total: 1 },
              lastSeenAt: '2026-11-25T06:00:00Z',
            },
            {
              key: 'staging',
              name: 'Staging',
              position: 1,
              isClosing: false,
              enabled: true,
              runningVersion: '1.115.0',
              runningSince: '2026-11-25T08:00:00Z',
              fixed: null,
              lapsed: null,
              coverage: { covered: 0, total: 1 },
              lastSeenAt: '2026-11-25T06:30:00Z',
            },
            {
              key: 'production',
              name: 'Production',
              position: 2,
              isClosing: true,
              enabled: true,
              runningVersion: null,
              runningSince: null,
              fixed: null,
              lapsed: null,
              coverage: { covered: 0, total: 1 },
              lastSeenAt: '2026-11-25T07:00:00Z',
            },
          ],
        });
      });
    },
  );

  test.concurrent(
    'an environment is fixed once every required fix is there, at the time the last one arrived, and a superseded fix no longer counts',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 411 }, { prNumber: 412 }] });
        const [first, second] = ticket.fixIds;
        if (first === undefined || second === undefined) throw new Error('two fixes expected');
        await deployTo(h, ticket.id, 'dev', '1.116.1', [first], new Date('2026-11-25T08:10:00Z'));

        const partly = await ticketLifecycle({ ...deps(h), access: SYSTEM_ACCESS }, ticket.id);
        expect(partly.environments[0]).toMatchObject({ fixed: null, coverage: { covered: 1, total: 2 } });

        await deployTo(h, ticket.id, 'dev', '1.116.0', [second], new Date('2026-11-25T08:02:00Z'));
        const view = await ticketLifecycle({ ...deps(h), access: SYSTEM_ACCESS }, ticket.id);
        expect(view.environments[0]).toMatchObject({
          fixed: { version: '1.116.1', deployedAt: '2026-11-25T08:10:00Z', prNumber: 411 },
          coverage: { covered: 2, total: 2 },
        });

        await supersedeFixes(h.fixDeps, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR, reason: 'reopened_on_github' });
        const after = await ticketLifecycle({ ...deps(h), access: SYSTEM_ACCESS }, ticket.id);
        expect(after.environments.map((environment) => environment.fixed)).toEqual([null, null, null]);
        expect(after.environments.map((environment) => environment.coverage)).toEqual([
          { covered: 0, total: 0 },
          { covered: 0, total: 0 },
          { covered: 0, total: 0 },
        ]);
        expect(after.fixes.map((fix) => [fix.supersededAt !== null, fix.required])).toEqual([
          [true, false],
          [true, false],
        ]);
        expect(after.fixMergedAt).toBeNull();

        await recordFixes(h.fixDeps, {
          ticketId: ticket.id,
          repo: RELEASE_REPO,
          fixes: [
            { prNumber: 413, mergedAt: new Date('2026-11-25T09:00:00Z') },
            { prNumber: 414, mergedAt: new Date('2026-11-25T07:00:00Z') },
          ].map((fix) => ({ ...fix, mergeSha: shaOf(fix.prNumber), source: 'close_commit', backportOfPr: null })),
          actor: SYSTEM_JOB_ACTOR,
        });
        expect((await ticketLifecycle({ ...deps(h), access: SYSTEM_ACCESS }, ticket.id)).fixMergedAt).toBe(
          '2026-11-25T09:00:00Z',
        );
      });
    },
  );

  test.concurrent(
    'a ticket with no fix and an unconfigured lifecycle read as such, disabled environments included',
    async () => {
      await withRelease(async (h) => {
        const ticket = await h.ticket({ status: 'backlog' });
        await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'fix-merged'));

        const view = await ticketLifecycle({ ...deps(h), access: SYSTEM_ACCESS }, ticket.id);

        expect(view.configured).toBe(false);
        expect(view.fixes).toEqual([]);
        expect(
          view.environments.map((environment) => [
            environment.key,
            environment.enabled,
            environment.runningVersion,
            environment.fixed,
            environment.lastSeenAt,
          ]),
        ).toEqual([
          ['dev', false, null, null, null],
          ['staging', false, null, null, null],
          ['production', false, null, null, null],
        ]);
      });
    },
  );

  test.concurrent('by key it answers null for a key that is malformed or unknown', async () => {
    await withRelease(async (h) => {
      const ticket = await h.ticket({ status: 'backlog' });

      expect(await ticketLifecycleByKey({ ...deps(h), access: SYSTEM_ACCESS }, 'nope')).toBeNull();
      expect(await ticketLifecycleByKey({ ...deps(h), access: SYSTEM_ACCESS }, 'DESK-999999')).toBeNull();
      expect((await ticketLifecycleByKey({ ...deps(h), access: SYSTEM_ACCESS }, ticket.key))?.configured).toBe(true);
    });
  });
});

describe('lifecycleSummaries', () => {
  test.concurrent(
    'says per ticket with live fixes which enabled environments are fixed, and skips the rest',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const fixedOnDev = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 421 }] });
        const waiting = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 422 }] });
        const noFix = await h.ticket({ status: 'backlog' });
        const superseded = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 423 }] });
        await deployTo(h, fixedOnDev.id, 'dev', '1.116.0', fixedOnDev.fixIds);
        await supersedeFixes(h.fixDeps, {
          ticketId: superseded.id,
          actor: SYSTEM_JOB_ACTOR,
          reason: 'reopened_on_github',
        });

        const summaries = await lifecycleSummaries({ ...deps(h), access: SYSTEM_ACCESS }, [
          fixedOnDev.id,
          waiting.id,
          noFix.id,
          superseded.id,
        ]);

        expect([...summaries.keys()].sort()).toEqual([fixedOnDev.id, waiting.id].sort());
        expect(summaries.get(fixedOnDev.id)).toEqual({
          fixMergedAt: '2026-11-25T08:00:00Z',
          environments: [
            summary('dev', 'Dev', { fixed: true, covered: 1, fixedAt: h.clock.nowIso(), fixedVersion: '1.116.0' }),
            summary('production', 'Production', { statusKey: null, isClosing: true }),
          ],
        });
        expect(summaries.get(waiting.id)?.environments.map((environment) => environment.fixed)).toEqual([false, false]);
      });
    },
  );

  test.concurrent(
    'marks an environment that held every fix and runs a version without them, and says which',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 441 }] });
        const poll = async (version: string) => {
          h.clock.advance(60_000);
          await recordPoll(
            { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
            { environmentId: environmentId(h, 'dev'), result: { version, error: null } },
          );
        };
        await poll('1.116.0');
        await poll('1.117.0');
        const arrived = h.clock.nowDate();
        await deployTo(h, ticket.id, 'dev', '1.117.0', ticket.fixIds, arrived);

        const running = await lifecycleSummaries({ ...deps(h), access: SYSTEM_ACCESS }, [ticket.id]);
        await poll('1.116.0');
        const reset = await lifecycleSummaries({ ...deps(h), access: SYSTEM_ACCESS }, [ticket.id]);
        const view = await ticketLifecycle({ ...deps(h), access: SYSTEM_ACCESS }, ticket.id);

        const runningAt = h.auth.clock.fromDate(arrived).toString();
        expect(running.get(ticket.id)?.environments[0]).toEqual(
          summary('dev', 'Dev', {
            fixed: true,
            covered: 1,
            runningVersion: '1.117.0',
            runningSince: runningAt,
            fixedAt: runningAt,
            fixedVersion: '1.117.0',
          }),
        );
        expect(reset.get(ticket.id)?.environments).toEqual([
          summary('dev', 'Dev', { lapsed: true, runningVersion: '1.116.0', runningSince: h.clock.nowIso() }),
          summary('production', 'Production', { statusKey: null, isClosing: true }),
        ]);
        expect(view.environments[0]).toMatchObject({
          key: 'dev',
          runningVersion: '1.116.0',
          fixed: null,
          lapsed: { version: '1.117.0', deployedAt: h.auth.clock.fromDate(arrived).toString(), prNumber: 441 },
          coverage: { covered: 0, total: 1 },
        });
      });
    },
  );

  test.concurrent('says since when each environment runs every fix, and with which version', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 451 }] });
      const live = async () =>
        (await lifecycleSummaries({ ...deps(h), access: SYSTEM_ACCESS }, [ticket.id]))
          .get(ticket.id)
          ?.environments.map(({ key, fixedAt, fixedVersion }) => [key, fixedAt ?? null, fixedVersion ?? null]);
      const onDev = h.clock.nowIso();
      await deployTo(h, ticket.id, 'dev', '1.116.0', ticket.fixIds);

      expect(await live()).toEqual([
        ['dev', onDev, '1.116.0'],
        ['staging', null, null],
        ['production', null, null],
      ]);
      h.clock.advance(3_600_000);
      await deployTo(h, ticket.id, 'production', '1.117.0', ticket.fixIds);

      expect((await live())?.at(-1)).toEqual(['production', h.clock.nowIso(), '1.117.0']);
    });
  });

  test.concurrent('says when the newest of the fixes was merged, whatever the status did since', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 461 }] });
      const merged = h.clock.nowIso();
      h.clock.advance(3 * 3_600_000);
      await recordFixes(h.fixDeps, {
        ticketId: ticket.id,
        repo: RELEASE_REPO,
        fixes: [
          {
            prNumber: 462,
            mergeSha: shaOf(462),
            mergedAt: h.clock.nowDate(),
            source: 'close_commit',
            backportOfPr: null,
          },
        ],
        actor: SYSTEM_JOB_ACTOR,
      });
      const second = h.clock.nowIso();
      h.clock.advance(3_600_000);
      const read = async () =>
        (await lifecycleSummaries({ ...deps(h), access: SYSTEM_ACCESS }, [ticket.id])).get(ticket.id)?.fixMergedAt;

      expect(await read()).toBe(second);
      expect(await read()).not.toBe(merged);
    });
  });

  test.concurrent('counts no pull request somebody took out when it says when the fix was merged', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const counted = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 471 }] });
      const merged = h.clock.nowIso();
      const takenOut = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 473, excludedReason: 'a test' }] });
      h.clock.advance(3 * 3_600_000);
      await recordFixes(h.fixDeps, {
        ticketId: counted.id,
        repo: RELEASE_REPO,
        fixes: [
          {
            prNumber: 472,
            mergeSha: shaOf(472),
            mergedAt: h.clock.nowDate(),
            source: 'close_commit',
            backportOfPr: null,
            excludedReason: 'only the docs',
          },
        ],
        actor: SYSTEM_JOB_ACTOR,
      });
      const summaries = await lifecycleSummaries({ ...deps(h), access: SYSTEM_ACCESS }, [counted.id, takenOut.id]);
      const views = await Promise.all(
        [counted, takenOut].map((ticket) => ticketLifecycle({ ...deps(h), access: SYSTEM_ACCESS }, ticket.id)),
      );

      expect(views.map((view) => view.fixMergedAt)).toEqual([merged, null]);
      expect([counted, takenOut].map((ticket) => summaries.get(ticket.id)?.fixMergedAt)).toEqual([merged, null]);
    });
  });

  test.concurrent('is empty without the lifecycle and costs no query without tickets', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 431 }] });
      const counted = await countingDb(h.url);
      try {
        expect(await lifecycleSummaries({ db: counted.db, clock: h.clock, access: SYSTEM_ACCESS }, [])).toEqual(
          new Map(),
        );
        expect(counted.counter.queries).toBe(0);

        await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'fix-merged'));
        expect(
          await lifecycleSummaries({ db: counted.db, clock: h.clock, access: SYSTEM_ACCESS }, [ticket.id]),
        ).toEqual(new Map());
        expect(counted.counter.queries).toBe(1);
      } finally {
        await counted.end();
      }
    });
  });

  test.concurrent('runs the same number of queries for one ticket and for a whole page', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const seeded = [];
      for (let index = 0; index < 12; index += 1) {
        seeded.push(await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 500 + index }] }));
      }
      await deployTo(h, seeded[3]?.id ?? '', 'dev', '1.116.0', seeded[3]?.fixIds ?? []);
      const counted = await countingDb(h.url);
      try {
        const one = await lifecycleSummaries({ db: counted.db, clock: h.clock, access: SYSTEM_ACCESS }, [
          seeded[3]?.id ?? '',
        ]);
        const single = counted.counter.queries;
        counted.counter.queries = 0;
        const page = await lifecycleSummaries(
          { db: counted.db, clock: h.clock, access: SYSTEM_ACCESS },
          seeded.map((ticket) => ticket.id),
        );

        expect(one.size).toBe(1);
        expect(page.size).toBe(12);
        expect(single).toBeGreaterThan(0);
        expect(counted.counter.queries).toBe(single);
        expect(page.get(seeded[3]?.id ?? '')?.environments[0]).toEqual(
          summary('dev', 'Dev', { fixed: true, covered: 1, fixedAt: h.clock.nowIso(), fixedVersion: '1.116.0' }),
        );
        expect(page.get(seeded[4]?.id ?? '')?.environments[0]).toEqual(summary('dev', 'Dev', {}));
      } finally {
        await counted.end();
      }
    });
  });
});
