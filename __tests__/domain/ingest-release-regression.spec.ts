import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { recordPoll } from '@desk/domain/environment-polling.ts';
import { setFixRequired } from '@desk/domain/fix-requirements.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { judgeRelease } from '@desk/domain/release-regression.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { liveFixes, recordFixes, supersedeFixes } from '@desk/domain/ticket-fixes.ts';
import { updateFields } from '@desk/domain/tickets.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import { defaultProjectId } from '@tests/fixtures/projects.ts';
import {
  RELEASE_REPO,
  type ReleaseHarness,
  type SeededTicket,
  shaOf,
  withRelease,
} from '@tests/fixtures/release-harness.ts';
import { addKiosk, idOf, KIOSK_REPO } from '@tests/fixtures/two-projects.ts';
import { asc, eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const GRACE_MS = 10 * 60_000;
const SEEDED_AT = '2026-11-25T06:00:00.000Z';
const DEPLOYED_AT = '2026-11-25T08:30:00.000Z';

async function errorSources(h: ReleaseHarness): Promise<void> {
  await h.addErrorSource('dev-source', { environmentTag: 'dev' });
  await h.addErrorSource('staging-source', { environmentTag: 'staging' });
  await h.addErrorSource('production-source', { environmentTag: 'production' });
}

async function deploy(
  h: ReleaseHarness,
  ticket: SeededTicket,
  environment: string,
  version: string,
  deployedAt = DEPLOYED_AT,
  fixIds: readonly string[] = ticket.fixIds,
): Promise<void> {
  const environmentId = h.environmentIds[environment];
  if (environmentId === undefined) throw new Error(`environment ${environment} is not configured`);
  const outcome = await recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId,
      version,
      deployedAt: new Date(deployedAt),
      fixIds,
      mode: 'record_only',
    },
  );
  if (outcome.status !== 'recorded' || outcome.statesRecorded !== fixIds.length) {
    throw new Error(`deployment was not recorded: ${JSON.stringify(outcome)}`);
  }
}

async function polled(
  h: ReleaseHarness,
  environment: string,
  version: string | null,
  at: string,
  error: string | null = null,
) {
  h.clock.set(Temporal.Instant.from(at));
  await recordPoll(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    { environmentId: h.environmentIds[environment] ?? '', result: { version, error } },
  );
}

async function ticketRow(h: ReleaseHarness, key: string) {
  const [row] = await h.db
    .select({
      environments: tickets.environments,
      labels: tickets.labels,
      regressedAt: tickets.regressedAt,
      closedAt: tickets.closedAt,
      category: workflowStatuses.category,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

describe('ingest: a ticket with live fixes and a regression in a fixed environment', () => {
  test.concurrent(
    'reopens it to the initial status, supersedes the fixes and names the environment and the version',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { graceMs: GRACE_MS } });
        await errorSources(h);
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
        await deploy(h, ticket, 'staging', '1.116.1');
        const seen = '2026-11-25T08:45:00.000Z';

        const ingested = await h.ingestOccurrence('staging-source', seen, 'again');

        expect(ingested.needsTriage).toEqual([
          { fingerprintId: expect.any(String), ticketKey: key, trigger: 'regression' },
        ]);
        expect(await h.statusOf(key)).toBe('backlog');
        expect(await liveFixes(h.db, ticket.id)).toEqual([]);
        expect(await h.historyOf(key, 'fixes')).toEqual([
          expect.objectContaining({ to: { live: [`${RELEASE_REPO}#100`] } }),
          {
            from: { live: [`${RELEASE_REPO}#100`] },
            to: { live: [], reason: 'regression' },
            actorKind: 'system',
            forced: false,
          },
        ]);
        expect(await h.historyOf(key, 'release_regression')).toEqual([
          {
            from: null,
            to: { environment: 'staging', serviceVersion: 'development', fixVersion: '1.116.1', prNumber: 100 },
            actorKind: 'system',
            forced: false,
          },
        ]);
        expect((await h.commentsOf(key)).at(-1)).toBe(
          'The error came back in staging, from staging-source. Version 1.116.1 has fix #100.',
        );
        const row = await ticketRow(h, key);
        expect(row.labels).toContain('regression');
        expect(row.regressedAt).not.toBeNull();
        expect(row.environments).toEqual(['dev', 'staging']);
      });
    },
  );

  test.concurrent('the grace of its environment is inclusive: an event inside it is an occurrence', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { graceMs: GRACE_MS } });
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
      await deploy(h, ticket, 'staging', '1.116.1');

      const inside = await h.ingestOccurrence('staging-source', '2026-11-25T08:40:00.000Z', 'at-the-edge');

      expect(inside.needsTriage).toEqual([]);
      expect(await h.statusOf(key)).toBe('ready-on-staging');
      expect(await liveFixes(h.db, ticket.id)).toHaveLength(1);
      expect((await ticketRow(h, key)).regressedAt).toBeNull();

      const after = await h.ingestOccurrence('staging-source', '2026-11-25T08:40:00.001Z', 'past-the-edge');

      expect(after.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
      expect(await h.statusOf(key)).toBe('backlog');
      expect(await liveFixes(h.db, ticket.id)).toEqual([]);
    });
  });

  test.concurrent('a closed ticket whose fix runs in production reopens when production reports it', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const ticket = await h.adopt(key, { status: 'closed', fixes: [{ prNumber: 100 }], closedAtOffsetMs: -3_600_000 });
      await deploy(h, ticket, 'production', '1.116.1');

      const elsewhere = await h.ingestOccurrence('dev-source', '2026-11-25T09:00:00.000Z', 'dev-still-old');
      expect(elsewhere.needsTriage).toEqual([]);
      expect(await h.statusOf(key)).toBe('closed');
      expect(await liveFixes(h.db, ticket.id)).toHaveLength(1);

      const again = await h.ingestOccurrence('production-source', '2026-11-25T09:30:00.000Z', 'prod');

      expect(again.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
      expect(await h.statusOf(key)).toBe('backlog');
      expect(await liveFixes(h.db, ticket.id)).toEqual([]);
      expect((await h.commentsOf(key)).at(-1)).toContain('Version 1.116.1 has fix #100.');
      expect((await ticketRow(h, key)).closedAt).toBeNull();
    });
  });
});

describe('ingest: a ticket with live fixes and an event that is only an occurrence', () => {
  test.concurrent(
    'an environment the fix has not reached counts and shows, but neither reopens nor comments on the issue',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        await errorSources(h);
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
        await deploy(h, ticket, 'staging', '1.116.1');

        const sameEnvironment = await h.ingestOccurrence('dev-source', '2026-11-25T09:00:00.000Z', 'dev-again');
        const newEnvironment = await h.ingestOccurrence('production-source', '2026-11-25T09:05:00.000Z', 'prod-old');

        expect(sameEnvironment.needsTriage).toEqual([]);
        expect(newEnvironment.needsTriage).toEqual([]);
        expect(await h.statusOf(key)).toBe('ready-on-staging');
        expect(await liveFixes(h.db, ticket.id)).toHaveLength(1);
        const row = await ticketRow(h, key);
        expect(row.environments).toEqual(['dev', 'production']);
        expect(row.regressedAt).toBeNull();
        expect((await h.commentsOf(key)).at(-1)).toMatch(/^Seen in production for the first time/);
      });
    },
  );

  test.concurrent('a state that only a superseded fix has does not make the environment fixed', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const first = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
      await deploy(h, first, 'staging', '1.116.1');
      await supersedeFixes(h.fixDeps, { ticketId: first.id, actor: SYSTEM_JOB_ACTOR, reason: 'regression' });
      const second = await h.adopt(key, { status: 'fix-merged', fixes: [{ prNumber: 101 }] });

      const ingested = await h.ingestOccurrence('staging-source', '2026-11-25T09:00:00.000Z', 'staging-again');

      expect(ingested.needsTriage).toEqual([]);
      expect(await h.statusOf(key)).toBe('fix-merged');
      expect((await liveFixes(h.db, second.id)).map((fix) => fix.prNumber)).toEqual([101]);
    });
  });
});

describe('ingest: a ticket whose fix is several pull requests', () => {
  const FIRST_AT = '2026-11-25T08:30:00.000Z';
  const SECOND_AT = '2026-11-25T09:00:00.000Z';

  async function twoFixTicket(h: ReleaseHarness, key: string) {
    const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }, { prNumber: 101 }] });
    const [first, second] = ticket.fixIds;
    if (first === undefined || second === undefined) throw new Error('two fixes expected');
    return { ticket, first, second };
  }

  test.concurrent('an environment that holds only part of the set sees an occurrence, never a regression', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { graceMs: GRACE_MS } });
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const { ticket, first } = await twoFixTicket(h, key);
      await deploy(h, ticket, 'staging', '1.116.1', FIRST_AT, [first]);

      const ingested = await h.ingestOccurrence('staging-source', '2026-11-25T10:00:00.000Z', 'partial');

      expect(ingested.needsTriage).toEqual([]);
      expect(await h.statusOf(key)).toBe('ready-on-staging');
      expect(await liveFixes(h.db, ticket.id)).toHaveLength(2);
      expect((await ticketRow(h, key)).regressedAt).toBeNull();
      expect(await h.historyOf(key, 'release_regression')).toEqual([]);
    });
  });

  test.concurrent(
    'the grace runs from the moment the last required pull request arrived, and the regression names it',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { graceMs: GRACE_MS } });
        await errorSources(h);
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const { ticket, first, second } = await twoFixTicket(h, key);
        await deploy(h, ticket, 'staging', '1.116.1', FIRST_AT, [first]);
        await deploy(h, ticket, 'staging', '1.116.2', SECOND_AT, [second]);

        const inside = await h.ingestOccurrence('staging-source', '2026-11-25T09:10:00.000Z', 'inside-grace');
        expect(inside.needsTriage).toEqual([]);
        expect(await h.statusOf(key)).toBe('ready-on-staging');

        const after = await h.ingestOccurrence('staging-source', '2026-11-25T09:10:00.001Z', 'after-grace');

        expect(after.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
        expect(await h.statusOf(key)).toBe('backlog');
        expect(await liveFixes(h.db, ticket.id)).toEqual([]);
        expect((await h.commentsOf(key)).at(-1)).toContain('Version 1.116.2 has fix #101.');
      });
    },
  );

  test.concurrent('taking the missing pull request out of the set makes the environment count as fixed', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { graceMs: GRACE_MS } });
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const { ticket, first } = await twoFixTicket(h, key);
      await deploy(h, ticket, 'staging', '1.116.1', FIRST_AT, [first]);
      const before = await h.ingestOccurrence('staging-source', '2026-11-25T10:00:00.000Z', 'before');
      expect(before.needsTriage).toEqual([]);

      const excluded = await setFixRequired(h.ticketDeps, {
        key,
        url: `https://github.com/${RELEASE_REPO}/pull/101`,
        required: false,
        reason: 'only mentions the issue',
        actor: SYSTEM_JOB_ACTOR,
      });
      const after = await h.ingestOccurrence('staging-source', '2026-11-25T10:05:00.000Z', 'after');

      expect(excluded.status).toBe('updated');
      expect(after.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
      expect(await h.statusOf(key)).toBe('backlog');
    });
  });

  test.concurrent(
    'a pull request that joins the set after the environment was complete makes it partial again',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { graceMs: GRACE_MS } });
        await errorSources(h);
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
        await deploy(h, ticket, 'staging', '1.116.1', FIRST_AT);
        await recordFixes(h.fixDeps, {
          ticketId: ticket.id,
          repo: RELEASE_REPO,
          fixes: [{ prNumber: 102, mergeSha: shaOf(102), mergedAt: null, source: 'pr_link', backportOfPr: null }],
          actor: SYSTEM_JOB_ACTOR,
        });

        const ingested = await h.ingestOccurrence('staging-source', '2026-11-25T10:00:00.000Z', 'grown');

        expect(ingested.needsTriage).toEqual([]);
        expect(await h.statusOf(key)).toBe('ready-on-staging');
        expect(await liveFixes(h.db, ticket.id)).toHaveLength(2);
      });
    },
  );
});

describe('ingest: an environment that no enabled release environment lists', () => {
  test.concurrent(
    'is an occurrence on a ticket with fixes and is logged once per environment, never as a regression',
    async () => {
      const recorded = recordingLog();
      await withRelease(
        async (h) => {
          await h.configure();
          await errorSources(h);
          await h.addErrorSource('qa-source', { environmentTag: 'qa' });
          await h.addErrorSource('qa-two-source', { environmentTag: 'qa-two' });
          const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
          const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
          await deploy(h, ticket, 'staging', '1.116.1');

          const first = await h.ingestOccurrence('qa-source', '2026-11-25T09:00:00.000Z', 'qa-1');
          await h.ingestOccurrence('qa-source', '2026-11-25T09:01:00.000Z', 'qa-2');
          await h.ingestOccurrence('qa-two-source', '2026-11-25T09:02:00.000Z', 'qa-3');

          expect(first.needsTriage).toEqual([]);
          expect(await h.statusOf(key)).toBe('ready-on-staging');
          expect(await liveFixes(h.db, ticket.id)).toHaveLength(1);
          expect((await ticketRow(h, key)).environments).toEqual(['dev', 'qa', 'qa-two']);
          expect(recorded.lines.filter((line) => line.level === 'warn')).toEqual([
            expect.objectContaining({ attributes: { environment: 'qa' } }),
            expect.objectContaining({ attributes: { environment: 'qa-two' } }),
          ]);
        },
        { log: recorded.log, warnedEnvironments: new Set<string>() },
      );
    },
  );

  test.concurrent('an environment name that fails the allowlist is logged as a code, never by value', async () => {
    const recorded = recordingLog();
    await withRelease(
      async (h) => {
        await h.configure();
        await errorSources(h);
        await h.addErrorSource('odd-source', { environmentTag: 'Eu-123456' });
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
        await deploy(h, ticket, 'staging', '1.116.1');

        await h.ingestOccurrence('odd-source', '2026-11-25T09:00:00.000Z', 'odd-1');
        await h.ingestOccurrence('odd-source', '2026-11-25T09:01:00.000Z', 'odd-2');

        expect(await h.statusOf(key)).toBe('ready-on-staging');
        const warnings = recorded.lines.filter((line) => line.level === 'warn');
        expect(warnings).toEqual([expect.objectContaining({ attributes: { code: 'environment_not_allowlisted' } })]);
        expect(JSON.stringify(recorded.lines)).not.toContain('123456');
      },
      { log: recorded.log, warnedEnvironments: new Set<string>() },
    );
  });

  test.concurrent('an environment disabled in the settings counts as unmapped', async () => {
    const recorded = recordingLog();
    await withRelease(
      async (h) => {
        await h.configure({ dev: { enabled: false } });
        await errorSources(h);
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
        await deploy(h, ticket, 'staging', '1.116.1');

        const ingested = await h.ingestOccurrence('dev-source', '2026-11-25T09:00:00.000Z', 'dev-again');

        expect(ingested.needsTriage).toEqual([]);
        expect(await h.statusOf(key)).toBe('ready-on-staging');
        expect(recorded.lines.filter((line) => line.level === 'warn')).toEqual([
          expect.objectContaining({ attributes: { environment: 'dev' } }),
        ]);
      },
      { log: recorded.log, warnedEnvironments: new Set<string>() },
    );
  });
});

describe('ingest: a ticket without live fixes or without a configured lifecycle keeps the old rule', () => {
  test.concurrent(
    'only superseded fixes: an event after the close reopens it without the version, one before it does not',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        await errorSources(h);
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, {
          status: 'closed',
          fixes: [{ prNumber: 100 }],
          closedAtOffsetMs: -3_600_000,
        });
        await deploy(h, ticket, 'staging', '1.116.1');
        await supersedeFixes(h.fixDeps, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR, reason: 'reopened_on_github' });
        const fixHistory = (await h.historyOf(key, 'fixes')).length;

        const before = await h.ingestOccurrence('dev-source', '2026-11-25T06:30:00.000Z', 'before-close');
        expect(before.needsTriage).toEqual([]);
        expect(await h.statusOf(key)).toBe('closed');

        const after = await h.ingestOccurrence('dev-source', '2026-11-25T07:30:00.000Z', 'after-close');

        expect(after.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
        expect(await h.statusOf(key)).toBe('backlog');
        expect((await h.commentsOf(key)).at(-1)).toBe('The error came back in dev, from dev-source.');
        expect(await h.historyOf(key, 'fixes')).toHaveLength(fixHistory);
      });
    },
  );

  test.concurrent(
    'an open ticket without fixes is an occurrence that queues nothing for GitHub and says the environment is new on the desk',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        await errorSources(h);
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        await h.adopt(key, { status: 'in-progress' });

        const ingested = await h.ingestOccurrence('production-source', '2026-11-25T09:00:00.000Z', 'prod-first');

        expect(ingested.needsTriage).toEqual([]);
        expect(await h.statusOf(key)).toBe('in-progress');
        expect((await h.commentsOf(key)).at(-1)).toMatch(/^Seen in production for the first time/);
      });
    },
  );

  test.concurrent(
    'without a fix-merged status a closed ticket with live fixes reopens on any later event',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        await errorSources(h);
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, {
          status: 'closed',
          fixes: [{ prNumber: 100 }],
          closedAtOffsetMs: -3_600_000,
        });
        await deploy(h, ticket, 'production', '1.116.1');
        await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'fix-merged'));

        const ingested = await h.ingestOccurrence('dev-source', '2026-11-25T07:30:00.000Z', 'dev-again');

        expect(ingested.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
        expect(await h.statusOf(key)).toBe('backlog');
        expect((await h.commentsOf(key)).at(-1)).toContain('The error came back in dev, from dev-source.');
        expect(await liveFixes(h.db, ticket.id)).toHaveLength(1);
      });
    },
  );
});

describe('ingest: an error ticket that was moved, or whose project has no lifecycle', () => {
  const AFTER_CLOSE = '2026-11-25T09:00:00.000Z';
  const CLOSED = { status: 'closed', closedAtOffsetMs: -3_600_000 };

  async function filed(h: ReleaseHarness) {
    return h.db
      .select({ key: tickets.key, count: fingerprints.count })
      .from(tickets)
      .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
      .orderBy(asc(tickets.id));
  }

  async function move(h: ReleaseHarness, key: string, project: string): Promise<void> {
    const moved = await updateFields(h.ticketDeps, { key, patch: { project }, actor: SYSTEM_JOB_ACTOR });
    if (moved.status !== 'updated') throw new Error(`move: ${moved.status}`);
  }

  test.concurrent(
    'a moved ticket keeps collecting its errors and reopens, though its fix is live where it came from',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        await addKiosk(h);
        await errorSources(h);
        const { key } = await h.ingestOccurrence('production-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, { ...CLOSED, fixes: [{ prNumber: 100 }] });
        await deploy(h, ticket, 'production', '1.116.1');
        await move(h, key, 'KIOSK');

        const ingested = await h.ingestOccurrence('production-source', AFTER_CLOSE, 'again');

        expect(ingested.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
        expect(await h.statusOf(key)).toBe('backlog');
        expect(await filed(h)).toEqual([{ key, count: 2 }]);
      });
    },
  );

  test.concurrent(
    'a ticket that was deployed only in the project it went to is not judged by the project it returned to',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const kiosk = await addKiosk(h);
        await errorSources(h);
        const { key } = await h.ingestOccurrence('production-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, { ...CLOSED, fixes: [{ prNumber: 100, repo: KIOSK_REPO }] });
        await move(h, key, 'KIOSK');
        const deployed = await recordDeployment(
          { ...h.fixDeps, access: SYSTEM_ACCESS },
          {
            ticketId: ticket.id,
            environmentId: idOf(kiosk.environmentIds, 'production'),
            version: '1.1.0',
            deployedAt: new Date(DEPLOYED_AT),
            fixIds: ticket.fixIds,
            mode: 'record_only',
          },
        );
        expect(deployed).toMatchObject({ status: 'recorded', statesRecorded: 1 });
        await move(h, key, 'DESK');

        await h.ingestOccurrence('production-source', AFTER_CLOSE, 'again');

        expect(await h.statusOf(key)).toBe('backlog');
      });
    },
  );

  test.concurrent('an error from another project is not judged by an environment of the same name', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await addKiosk(h);
      await errorSources(h);
      const { key } = await h.ingestOccurrence('production-source', SEEDED_AT, 'seed');
      await h.adopt(key, { ...CLOSED, fixes: [{ prNumber: 100 }] });
      await move(h, key, 'KIOSK');

      await h.ingestOccurrence('production-source', AFTER_CLOSE, 'again');

      expect(await h.statusOf(key)).toBe('backlog');
      expect(await filed(h)).toEqual([{ key, count: 2 }]);
    });
  });

  test.concurrent('environments switched off after the close do not keep the ticket closed', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await addKiosk(h);
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const ticket = await h.adopt(key, { ...CLOSED, fixes: [{ prNumber: 100 }] });
      await deploy(h, ticket, 'staging', '1.116.1');
      await h.configure({ dev: { enabled: false }, staging: { enabled: false }, production: { enabled: false } });

      await h.ingestOccurrence('production-source', AFTER_CLOSE, 'again');

      expect(await h.statusOf(key)).toBe('backlog');
      expect(await filed(h)).toEqual([{ key, count: 2 }]);
    });
  });

  test.concurrent.each([
    { environment: 'an environment the project does not define', changes: {}, source: 'qa-source' },
    { environment: 'a switched-off environment', changes: { dev: { enabled: false } }, source: 'dev-source' },
  ])('an error from $environment reopens the closed ticket, and only after the close', async ({ changes, source }) => {
    await withRelease(async (h) => {
      await h.configure(changes);
      await errorSources(h);
      await h.addErrorSource('qa-source', { environmentTag: 'qa' });
      const { key } = await h.ingestOccurrence('staging-source', SEEDED_AT, 'seed');
      const ticket = await h.adopt(key, { ...CLOSED, fixes: [{ prNumber: 100 }] });
      await deploy(h, ticket, 'staging', '1.116.1');

      await h.ingestOccurrence(source, '2026-11-25T06:30:00.000Z', 'before-close');
      expect(await h.statusOf(key)).toBe('closed');
      await h.ingestOccurrence(source, AFTER_CLOSE, 'after-close');

      expect(await h.statusOf(key)).toBe('backlog');
      expect(await filed(h)).toEqual([{ key, count: 3 }]);
    });
  });

  test.concurrent('in a project without environments a new error after the close reopens the ticket', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await addKiosk(h, { environments: [] });
      await h.addErrorSource('kiosk-source', { project: 'KIOSK', environmentTag: 'production' });
      const { key } = await h.ingestOccurrence('kiosk-source', SEEDED_AT, 'seed');
      await h.adopt(key, { ...CLOSED, fixes: [{ prNumber: 5, repo: KIOSK_REPO }] });

      await h.ingestOccurrence('kiosk-source', AFTER_CLOSE, 'again');

      expect(key).toBe('KIOSK-1');
      expect(await h.statusOf(key)).toBe('backlog');
      expect(await filed(h)).toEqual([{ key, count: 2 }]);
    });
  });

  test.concurrent.each([
    { reached: 'no environment yet', environments: [] },
    { reached: 'staging only', environments: ['staging'] },
  ])('a merged fix that reached $reached leaves an error from production as a count', async ({ environments }) => {
    await withRelease(async (h) => {
      await h.configure();
      await addKiosk(h);
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const ticket = await h.adopt(key, { ...CLOSED, fixes: [{ prNumber: 100 }] });
      for (const environment of environments) await deploy(h, ticket, environment, '1.116.1');

      const ingested = await h.ingestOccurrence('production-source', AFTER_CLOSE, 'again');

      expect(ingested.needsTriage).toEqual([]);
      expect(await h.statusOf(key)).toBe('closed');
      expect(await filed(h)).toEqual([{ key, count: 2 }]);
    });
  });
});

describe('ingest: an environment that no longer runs the fix', () => {
  async function stagingJudgement(h: ReleaseHarness) {
    return { projectId: await defaultProjectId(h.db), environment: 'staging' };
  }

  async function candidateOnStaging(h: ReleaseHarness) {
    await h.configure({ staging: { graceMs: GRACE_MS } });
    await errorSources(h);
    const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
    const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
    await polled(h, 'staging', '1.116.0', '2026-11-25T08:00:00.000Z');
    await polled(h, 'staging', '1.116.1', '2026-11-25T08:30:00.000Z');
    await deploy(h, ticket, 'staging', '1.116.1', '2026-11-25T08:30:00.000Z');
    return { key, ticket };
  }

  test.concurrent(
    'after a reset the same error is an occurrence, the ticket and its fix stay, and the history of the deployment is kept',
    async () => {
      await withRelease(async (h) => {
        const { key, ticket } = await candidateOnStaging(h);
        await polled(h, 'staging', '1.116.0', '2026-11-25T09:00:00.000Z');
        const judged = await judgeRelease(
          { db: h.db, clock: h.clock, access: SYSTEM_ACCESS },
          { ticketId: ticket.id, ...(await stagingJudgement(h)), occurredAt: new Date('2026-11-25T09:30:00.000Z') },
        );

        const ingested = await h.ingestOccurrence('staging-source', '2026-11-25T09:30:00.000Z', 'after-reset');

        expect(judged).toEqual({ kind: 'occurrence', reason: 'fix_not_running_there' });
        expect(ingested.needsTriage).toEqual([]);
        expect(await h.statusOf(key)).toBe('ready-on-staging');
        expect(await liveFixes(h.db, ticket.id)).toHaveLength(1);
        expect((await ticketRow(h, key)).regressedAt).toBeNull();
        expect((await h.commentsOf(key)).at(-1)).toMatch(/^Seen in staging for the first time/);
        expect(
          await h.db.select().from(ticketEnvironmentStates).where(eq(ticketEnvironmentStates.ticketId, ticket.id)),
        ).toHaveLength(1);
      });
    },
  );

  test.concurrent(
    'the candidate coming back is fixed again from that moment: the new grace holds an error, the first one after it is a regression',
    async () => {
      await withRelease(async (h) => {
        const { key, ticket } = await candidateOnStaging(h);
        await polled(h, 'staging', '1.116.0', '2026-11-25T09:00:00.000Z');
        await polled(h, 'staging', '1.116.1', '2026-11-25T09:20:00.000Z');

        const inside = await h.ingestOccurrence('staging-source', '2026-11-25T09:30:00.000Z', 'inside-new-grace');
        expect(inside.needsTriage).toEqual([]);
        expect(await h.statusOf(key)).toBe('ready-on-staging');
        expect(
          await judgeRelease(
            { db: h.db, clock: h.clock, access: SYSTEM_ACCESS },
            { ticketId: ticket.id, ...(await stagingJudgement(h)), occurredAt: new Date('2026-11-25T09:30:00.000Z') },
          ),
        ).toEqual({ kind: 'occurrence', reason: 'within_grace' });

        const after = await h.ingestOccurrence('staging-source', '2026-11-25T09:30:00.001Z', 'after-new-grace');

        expect(after.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
        expect(await h.statusOf(key)).toBe('backlog');
        expect((await h.commentsOf(key)).at(-1)).toContain('Version 1.116.1 has fix #100.');
      });
    },
  );

  test.concurrent('a closed ticket whose production was rolled back by hand stays closed', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const ticket = await h.adopt(key, { status: 'closed', fixes: [{ prNumber: 100 }], closedAtOffsetMs: -3_600_000 });
      await polled(h, 'production', '1.116.0', '2026-11-25T08:00:00.000Z');
      await polled(h, 'production', '1.116.1', '2026-11-25T08:30:00.000Z');
      await deploy(h, ticket, 'production', '1.116.1', '2026-11-25T08:30:00.000Z');
      await polled(h, 'production', '1.116.0', '2026-11-25T09:00:00.000Z');

      const ingested = await h.ingestOccurrence('production-source', '2026-11-25T09:30:00.000Z', 'prod-rolled-back');

      expect(ingested.needsTriage).toEqual([]);
      expect(await h.statusOf(key)).toBe('closed');
      expect(await liveFixes(h.db, ticket.id)).toHaveLength(1);
      expect((await ticketRow(h, key)).closedAt).not.toBeNull();
    });
  });

  test.concurrent(
    'while the frontend and the backend disagree the running version is not known: an occurrence, then a regression once they agree',
    async () => {
      await withRelease(async (h) => {
        const { key, ticket } = await candidateOnStaging(h);
        await polled(h, 'staging', null, '2026-11-25T09:00:00.000Z', 'backend_differs');
        const judged = await judgeRelease(
          { db: h.db, clock: h.clock, access: SYSTEM_ACCESS },
          { ticketId: ticket.id, ...(await stagingJudgement(h)), occurredAt: new Date('2026-11-25T09:30:00.000Z') },
        );

        const half = await h.ingestOccurrence('staging-source', '2026-11-25T09:30:00.000Z', 'half-deployed');
        await polled(h, 'staging', '1.116.1', '2026-11-25T09:31:00.000Z');
        const agreed = await h.ingestOccurrence('staging-source', '2026-11-25T09:32:00.000Z', 'deployed');

        expect(judged).toEqual({ kind: 'occurrence', reason: 'version_unconfirmed' });
        expect(half.needsTriage).toEqual([]);
        expect(agreed.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
        expect(await h.statusOf(key)).toBe('backlog');
      });
    },
  );

  test.concurrent('a poll that failed for another reason does not hold a regression back', async () => {
    await withRelease(async (h) => {
      const { key } = await candidateOnStaging(h);
      await polled(h, 'staging', null, '2026-11-25T09:00:00.000Z', 'timeout');

      const ingested = await h.ingestOccurrence('staging-source', '2026-11-25T09:30:00.000Z', 'slow-poll');

      expect(ingested.needsTriage).toEqual([expect.objectContaining({ ticketKey: key, trigger: 'regression' })]);
    });
  });
});

describe('ingest: every superseded fix keeps its history when a regression supersedes the live ones', () => {
  test.concurrent('a backport next to its origin is superseded together', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await errorSources(h);
      const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
      const ticket = await h.adopt(key, { status: 'ready-on-staging', fixes: [{ prNumber: 100 }] });
      await recordFixes(h.fixDeps, {
        ticketId: ticket.id,
        repo: RELEASE_REPO,
        fixes: [{ prNumber: 101, mergeSha: null, mergedAt: null, source: 'backport', backportOfPr: 100 }],
        actor: SYSTEM_JOB_ACTOR,
      });
      await deploy(h, ticket, 'staging', '1.116.1');

      await h.ingestOccurrence('staging-source', '2026-11-25T09:00:00.000Z', 'again');

      expect(await liveFixes(h.db, ticket.id)).toEqual([]);
      expect((await h.historyOf(key, 'fixes')).at(-1)).toMatchObject({
        from: { live: [`${RELEASE_REPO}#100`, `${RELEASE_REPO}#101`] },
        to: { live: [], reason: 'regression' },
      });
    });
  });
});
