import { releaseContainmentCache } from '@desk/database/schemas/release-containment-cache.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { recordPoll } from '@desk/domain/environment-polling.ts';
import { environmentCoverage, loadCoverage } from '@desk/domain/fix-coverage.ts';
import { setFixRequired } from '@desk/domain/fix-requirements.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  type DeploymentMode,
  type DeploymentOutcome,
  ENVIRONMENT_STATE_HISTORY_FIELD,
  listPendingChecks,
  RELEASE_COMPLETED_FIELD,
  recordDeployment,
} from '@desk/domain/release-rollout.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { supersedeFixes } from '@desk/domain/ticket-fixes.ts';
import {
  RELEASE_REPO,
  type ReleaseHarness,
  type SeededTicket,
  shaOf,
  withRelease,
} from '@tests/fixtures/release-harness.ts';
import { addReleasedStatus } from '@tests/fixtures/released-status.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

function environmentId(h: ReleaseHarness, key: string): string {
  const id = h.environmentIds[key];
  if (id === undefined) throw new Error(`environment ${key} is not configured`);
  return id;
}

function deploy(
  h: ReleaseHarness,
  ticket: SeededTicket,
  key: string,
  version: string,
  options: { mode?: DeploymentMode; fixIds?: readonly string[] } = {},
): Promise<DeploymentOutcome> {
  return recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId: environmentId(h, key),
      version,
      deployedAt: h.clock.nowDate(),
      fixIds: options.fixIds ?? ticket.fixIds,
      mode: options.mode ?? 'apply',
    },
  );
}

function recorded(outcome: DeploymentOutcome) {
  if (outcome.status !== 'recorded') throw new Error(`expected a recorded outcome, got ${outcome.reason}`);
  return outcome;
}

async function stateRows(h: ReleaseHarness, ticket: SeededTicket) {
  return h.db.select().from(ticketEnvironmentStates).where(eq(ticketEnvironmentStates.ticketId, ticket.id));
}

describe('the column rule after a deployment', () => {
  test.concurrent('a normal rollout walks dev, staging, production and ends in the done status', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 101 }] });

      const onDev = recorded(await deploy(h, ticket, 'dev', '1.116.0'));
      expect(onDev).toMatchObject({ statesRecorded: 1, newlyFixed: true, movedTo: 'ready-on-dev', commented: true });
      expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');

      const onStaging = recorded(await deploy(h, ticket, 'staging', '1.116.0'));
      expect(onStaging.movedTo).toBe('ready-on-staging');

      h.clock.advance(1_000);
      const onProduction = recorded(await deploy(h, ticket, 'production', '1.116.1'));
      expect(onProduction.movedTo).toBe('closed');
      expect(await h.statusOf(ticket.key)).toBe('closed');
      const [row] = await h.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.id, ticket.id));
      expect(row?.closedAt).toEqual(h.clock.nowDate());

      expect(await h.commentsOf(ticket.key)).toEqual([
        'Deployed to Dev in v1.116.0 (fix #101).',
        'Deployed to Staging in v1.116.0 (fix #101).',
        'Deployed to Production in v1.116.1 (fix #101).',
      ]);
      expect((await h.historyOf(ticket.key, 'status')).map((entry) => [entry.from, entry.to, entry.forced])).toEqual([
        ['backlog', 'fix-merged', true],
        ['fix-merged', 'ready-on-dev', false],
        ['ready-on-dev', 'ready-on-staging', false],
        ['ready-on-staging', 'closed', false],
      ]);
      expect((await h.historyOf(ticket.key, ENVIRONMENT_STATE_HISTORY_FIELD)).map((entry) => entry.to)).toEqual([
        { environment: 'dev', version: '1.116.0', fix: 'acme/shop#101' },
        { environment: 'staging', version: '1.116.0', fix: 'acme/shop#101' },
        { environment: 'production', version: '1.116.1', fix: 'acme/shop#101' },
      ]);
      expect(await h.historyOf(ticket.key, RELEASE_COMPLETED_FIELD)).toEqual([
        { from: null, to: { environment: 'production', version: '1.116.1' }, actorKind: 'system', forced: false },
      ]);
      expect((await h.historyOf(ticket.key, 'status')).every((entry) => entry.actorKind === 'system')).toBe(true);
      expect([onDev, onStaging, onProduction].map((outcome) => outcome.event)).toEqual([
        expect.objectContaining({
          ticketKey: ticket.key,
          from: expect.objectContaining({ key: 'fix-merged' }),
          to: expect.objectContaining({ key: 'ready-on-dev' }),
          forced: false,
        }),
        expect.objectContaining({
          from: expect.objectContaining({ key: 'ready-on-dev' }),
          to: expect.objectContaining({ key: 'ready-on-staging' }),
        }),
        expect.objectContaining({
          from: expect.objectContaining({ key: 'ready-on-staging' }),
          to: expect.objectContaining({ key: 'closed' }),
        }),
      ]);
    });
  });

  test.concurrent('a hotfix to staging first shows the chip and a comment, and moves nothing', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 102 }] });

      const outcome = recorded(await deploy(h, ticket, 'staging', '1.116.1'));

      expect(outcome).toMatchObject({ newlyFixed: true, movedTo: null, commented: true, event: null });
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');
      expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Staging in v1.116.1 (fix #102).']);

      const later = recorded(await deploy(h, ticket, 'dev', '1.116.1'));
      expect(later.movedTo).toBe('ready-on-staging');
      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
    });
  });

  test.concurrent('the closing environment fixed out of order moves the ticket to done', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 103 }] });

      const outcome = recorded(await deploy(h, ticket, 'production', '1.116.2'));

      expect(outcome.movedTo).toBe('closed');
      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Production in v1.116.2 (fix #103).']);
    });
  });

  test.concurrent('automation never moves a ticket backward past where a person put it', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'ready-on-staging', fixes: [{ prNumber: 104 }] });

      const outcome = recorded(await deploy(h, ticket, 'dev', '1.116.0'));

      expect(outcome).toMatchObject({ newlyFixed: true, movedTo: null, commented: true });
      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
      expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Dev in v1.116.0 (fix #104).']);
    });
  });

  test.concurrent('a ticket outside the lifecycle statuses is left untouched, states included', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const inProgress = await h.ticket({ status: 'in-progress', fixes: [{ prNumber: 105 }] });
      const done = await h.ticket({ status: 'closed', fixes: [{ prNumber: 106 }] });

      expect(await deploy(h, inProgress, 'dev', '1.116.0')).toEqual({ status: 'skipped', reason: 'not_in_lifecycle' });
      expect(await deploy(h, done, 'production', '1.116.0')).toEqual({ status: 'skipped', reason: 'not_in_lifecycle' });

      expect(await stateRows(h, inProgress)).toEqual([]);
      expect(await stateRows(h, done)).toEqual([]);
      expect(await h.statusOf(inProgress.key)).toBe('in-progress');
      expect(await h.statusOf(done.key)).toBe('closed');
      expect(await h.commentsOf(inProgress.key)).toEqual([]);
    });
  });

  test.concurrent('without a fix-merged status the lifecycle is unconfigured and nothing is recorded', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 107 }] });
      await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'fix-merged'));

      expect(await deploy(h, ticket, 'dev', '1.116.0')).toEqual({ status: 'skipped', reason: 'unconfigured' });
      expect(await stateRows(h, ticket)).toEqual([]);
    });
  });

  test.concurrent(
    'an environment is fixed only once every required fix is there: the first of two records its state and nothing else, the second completes it',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 108 }, { prNumber: 109 }] });
        const [first, second] = ticket.fixIds;
        if (first === undefined || second === undefined) throw new Error('two fixes expected');

        const partly = recorded(await deploy(h, ticket, 'dev', '1.116.0', { fixIds: [first] }));
        expect(await h.statusOf(ticket.key)).toBe('fix-merged');
        const completing = recorded(await deploy(h, ticket, 'dev', '1.116.0', { fixIds: [second] }));
        expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
        const repeat = recorded(await deploy(h, ticket, 'dev', '1.116.0', { fixIds: [first, second] }));

        expect(partly).toMatchObject({
          statesRecorded: 1,
          newlyFixed: false,
          movedTo: null,
          commented: false,
          event: null,
        });
        expect(completing).toMatchObject({
          statesRecorded: 1,
          newlyFixed: true,
          movedTo: 'ready-on-dev',
          commented: true,
        });
        expect(repeat.statesRecorded).toBe(0);
        expect(await stateRows(h, ticket)).toHaveLength(2);
        expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Dev in v1.116.0 (fix #109).']);
      });
    },
  );

  test.concurrent('a fix superseded before the write is skipped', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 110 }] });
      await supersedeFixes(h.fixDeps, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR, reason: 'reopened_on_github' });

      expect(await deploy(h, ticket, 'dev', '1.116.0')).toEqual({ status: 'skipped', reason: 'no_live_fix' });
      expect(await stateRows(h, ticket)).toEqual([]);
    });
  });

  test.concurrent('a vanished ticket and an unknown environment are skipped with their own reason', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 111 }] });
      const deps = { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS };
      const base = { version: '1.116.0', deployedAt: h.clock.nowDate(), fixIds: ticket.fixIds, mode: 'apply' } as const;

      expect(
        await recordDeployment(deps, { ...base, ticketId: 'missing', environmentId: environmentId(h, 'dev') }),
      ).toEqual({
        status: 'skipped',
        reason: 'ticket_gone',
      });
      expect(await recordDeployment(deps, { ...base, ticketId: ticket.id, environmentId: 'missing' })).toEqual({
        status: 'skipped',
        reason: 'environment_unknown',
      });
    });
  });
});

describe('a deployment in an environment that went back to an older version', () => {
  async function poll(h: ReleaseHarness, key: string, version: string): Promise<void> {
    h.clock.advance(60_000);
    await recordPoll(
      { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
      { environmentId: environmentId(h, key), result: { version, error: null } },
    );
  }

  test.concurrent(
    'the column rule counts every episode, so the set completed by two versions is announced once, while the current view shows what runs now',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 101 }, { prNumber: 102 }] });
        const [first, second] = ticket.fixIds;
        if (first === undefined || second === undefined) throw new Error('two fixes expected');
        const currently = async () => {
          const coverage = (await loadCoverage(h.db, [ticket.id], 'current')).get(ticket.id);
          return environmentCoverage(coverage ?? { required: [], environments: new Map() }, environmentId(h, 'dev'));
        };
        await poll(h, 'dev', '1.116.0');
        await poll(h, 'dev', '1.117.0');
        const partial = recorded(await deploy(h, ticket, 'dev', '1.117.0', { fixIds: [first] }));
        await poll(h, 'dev', '1.116.0');

        const completing = recorded(await deploy(h, ticket, 'dev', '1.116.0', { fixIds: [second] }));

        expect(partial).toMatchObject({ newlyFixed: false, movedTo: null, commented: false });
        expect(completing).toMatchObject({ newlyFixed: true, movedTo: 'ready-on-dev', commented: true });
        expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Dev in v1.116.0 (fix #102).']);
        expect(await currently()).toMatchObject({
          covered: 1,
          total: 2,
          complete: false,
          lapsed: { version: '1.117.0' },
        });

        await poll(h, 'dev', '1.117.0');

        expect(await currently()).toMatchObject({ covered: 2, total: 2, complete: true, lapsed: null });
        expect(recorded(await deploy(h, ticket, 'dev', '1.117.0', { fixIds: [first, second] }))).toMatchObject({
          statesRecorded: 0,
          newlyFixed: false,
          commented: false,
        });
        expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Dev in v1.116.0 (fix #102).']);
        expect(await stateRows(h, ticket)).toHaveLength(2);
      });
    },
  );
});

describe('a deployment writes nothing for GitHub', () => {
  test.concurrent('a deployment comments on the desk only', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 120 }] });

      const outcome = recorded(await deploy(h, ticket, 'dev', '1.116.0'));

      expect(outcome).toMatchObject({
        statesRecorded: 1,
        newlyFixed: true,
        movedTo: 'ready-on-dev',
        commented: true,
      });
      expect(outcome).not.toHaveProperty('github');
      expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Dev in v1.116.0 (fix #120).']);
      expect(await h.historyOf(ticket.key, 'github_issue_action')).toEqual([]);
    });
  });

  test.concurrent(
    'an environment key and a version that GitHub would refuse still reach the desk comment',
    async () => {
      await withRelease(async (h) => {
        await h.configure({}, [
          {
            key: 'qa-123456',
            name: 'QA',
            versionUrl: 'https://qa.example.test/api/config',
            versionField: 'appVersion',
            repo: 'acme/shop',
            isClosing: false,
            statusKey: null,
            graceMs: 0,
            pollIntervalMs: 60_000,
            enabled: true,
          },
        ]);
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 124 }] });

        const outcome = recorded(await deploy(h, ticket, 'qa-123456', '1.116.1234'));

        expect(outcome).toMatchObject({ statesRecorded: 1, commented: true, movedTo: null });
        expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to QA in v1.116.1234 (fix #124).']);
      });
    },
  );
});

async function holdLabels(h: ReleaseHarness, ticket: SeededTicket, labels: string[], githubLabels: string[] = []) {
  await h.db.update(tickets).set({ labels, githubLabels }).where(eq(tickets.id, ticket.id));
}

async function deskLabelsOf(h: ReleaseHarness, ticket: SeededTicket) {
  const [row] = await h.db
    .select({ labels: tickets.labels, githubLabels: tickets.githubLabels })
    .from(tickets)
    .where(eq(tickets.id, ticket.id));
  if (row === undefined) throw new Error('no ticket');
  return row;
}

describe('the labels of a ticket after a deployment', () => {
  test.concurrent(
    'the closing environment running every required pull request keeps hotfix and production like any other label',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 140 }] });
        await holdLabels(h, ticket, ['bug', 'hotfix', 'Production'], ['bug', 'hotfix']);

        const onProduction = recorded(await deploy(h, ticket, 'production', '1.116.1'));

        expect(onProduction.movedTo).toBe('closed');
        expect(await deskLabelsOf(h, ticket)).toEqual({
          labels: ['bug', 'hotfix', 'Production'],
          githubLabels: ['bug', 'hotfix'],
        });
        expect(await h.historyOf(ticket.key, 'labels')).toEqual([]);
      });
    },
  );
});

describe('recording without acting', () => {
  test.concurrent('record only writes the state and its history, no move and no comment', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'closed', fixes: [{ prNumber: 130 }] });

      const outcome = recorded(await deploy(h, ticket, 'production', '1.116.0', { mode: 'record_only' }));

      expect(outcome).toMatchObject({
        statesRecorded: 1,
        newlyFixed: true,
        movedTo: null,
        commented: false,
      });
      expect(await stateRows(h, ticket)).toHaveLength(1);
      expect(await h.historyOf(ticket.key, ENVIRONMENT_STATE_HISTORY_FIELD)).toHaveLength(1);
      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect(await h.commentsOf(ticket.key)).toEqual([]);
    });
  });
});

describe('the pending checks of an environment', () => {
  test.concurrent(
    'lists live fixes of lifecycle tickets that have no state and no cached refusal for the version',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const waiting = await h.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: 140 }, { prNumber: 141, repo: 'acme/kiosk' }],
        });
        const deployed = await h.ticket({ status: 'ready-on-dev', fixes: [{ prNumber: 142 }] });
        await h.ticket({ status: 'in-progress', fixes: [{ prNumber: 143 }] });
        await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 144, mergeSha: null }] });
        await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 145 }] });
        const dev = environmentId(h, 'dev');
        await deploy(h, deployed, 'dev', '1.116.0');
        await h.db.insert(releaseContainmentCache).values({
          id: h.auth.ids.generate(),
          repo: 'acme/shop',
          sha: shaOf(145),
          version: '1.116.0',
          contained: false,
          checkedAt: h.clock.nowDate(),
          createdAt: h.clock.nowDate(),
          createdBy: 'test',
        });

        const pending = await listPendingChecks(h.db, SYSTEM_ACCESS, {
          environmentId: dev,
          repo: 'Acme/Shop',
          version: '1.116.0',
          limit: 10,
          scope: { kind: 'lifecycle' },
        });

        expect(pending.map((check) => check.prNumber)).toEqual([140]);
        expect(pending[0]).toMatchObject({ ticketId: waiting.id });
        const nextVersion = await listPendingChecks(h.db, SYSTEM_ACCESS, {
          environmentId: dev,
          repo: 'acme/shop',
          version: '1.116.1',
          limit: 10,
          scope: { kind: 'lifecycle' },
        });
        expect(nextVersion.map((check) => check.prNumber)).toEqual([140, 145]);
        const bounded = await listPendingChecks(h.db, SYSTEM_ACCESS, {
          environmentId: dev,
          repo: 'acme/shop',
          version: '1.116.1',
          limit: 1,
          scope: { kind: 'lifecycle' },
        });
        expect(bounded).toHaveLength(1);
      });
    },
  );
});

describe('excluding the last missing pull request', () => {
  const setRequired = (h: ReleaseHarness, ticket: SeededTicket, prNumber: number, required: boolean) =>
    setFixRequired(h.ticketDeps, {
      key: ticket.key,
      url: `https://github.com/${RELEASE_REPO}/pull/${prNumber}`,
      required,
      reason: required ? null : 'only mentions the issue',
      actor: SYSTEM_JOB_ACTOR,
    });

  const movesTo = (h: ReleaseHarness, key: string) =>
    h.events.filter((event) => event.to.key === key).map((event) => [event.actor.kind, event.forced]);

  test.concurrent('completing only staging moves the ticket to the staging column and keeps the labels', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 150 }, { prNumber: 151 }] });
      const [first] = ticket.fixIds;
      if (first === undefined) throw new Error('two fixes expected');
      await holdLabels(h, ticket, ['hotfix']);
      recorded(await deploy(h, ticket, 'dev', '1.116.0'));
      recorded(await deploy(h, ticket, 'staging', '1.116.0', { fixIds: [first] }));
      expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');

      const result = await setRequired(h, ticket, 151, false);

      expect(result).toMatchObject({
        status: 'updated',
        advance: { completed: ['staging'], movedTo: 'ready-on-staging', commented: true },
      });
      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
      expect((await h.commentsOf(ticket.key)).at(-1)).toBe('Fix #151 does not count. The rest runs on Staging.');
      expect((await h.historyOf(ticket.key, 'status')).at(-1)).toMatchObject({
        from: 'ready-on-dev',
        to: 'ready-on-staging',
        actorKind: 'system',
        forced: false,
      });
      expect(movesTo(h, 'ready-on-staging')).toEqual([['system', false]]);
      expect((await deskLabelsOf(h, ticket)).labels).toEqual(['hotfix']);
    });
  });

  test.concurrent('completing the closing environment closes the ticket and keeps its labels', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 160 }, { prNumber: 161 }] });
      const [first] = ticket.fixIds;
      if (first === undefined) throw new Error('two fixes expected');
      await holdLabels(h, ticket, ['bug', 'hotfix', 'production'], ['hotfix']);
      recorded(await deploy(h, ticket, 'production', '1.116.1', { fixIds: [first] }));
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');

      const result = await setRequired(h, ticket, 161, false);

      expect(result).toMatchObject({
        status: 'updated',
        advance: { completed: ['production'], movedTo: 'closed' },
      });
      expect(await h.statusOf(ticket.key)).toBe('closed');
      const [row] = await h.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.id, ticket.id));
      expect(row?.closedAt).toEqual(h.clock.nowDate());
      expect(await deskLabelsOf(h, ticket)).toEqual({
        labels: ['bug', 'hotfix', 'production'],
        githubLabels: ['hotfix'],
      });
      expect(await h.historyOf(ticket.key, 'labels')).toEqual([]);
      expect(await h.historyOf(ticket.key, 'github_issue_action')).toEqual([]);
      expect(movesTo(h, 'closed')).toEqual([['system', false]]);
    });
  });

  test.concurrent(
    'putting the pull request back never moves the ticket back or adds a label, and excluding it again changes nothing',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 162 }, { prNumber: 163 }] });
        const [first] = ticket.fixIds;
        if (first === undefined) throw new Error('two fixes expected');
        await holdLabels(h, ticket, ['hotfix']);
        recorded(await deploy(h, ticket, 'production', '1.116.1', { fixIds: [first] }));
        await setRequired(h, ticket, 163, false);
        const statusRows = (await h.historyOf(ticket.key, 'status')).length;
        const commentRows = (await h.commentsOf(ticket.key)).length;
        expect(await h.statusOf(ticket.key)).toBe('closed');
        expect((await deskLabelsOf(h, ticket)).labels).toEqual(['hotfix']);

        const included = await setRequired(h, ticket, 163, true);
        const repeated = await setRequired(h, ticket, 163, true);
        const excludedAgain = await setRequired(h, ticket, 163, false);

        expect(included).toMatchObject({ status: 'updated', advance: { completed: [], movedTo: null } });
        expect(repeated).toMatchObject({ status: 'unchanged' });
        expect(excludedAgain).toMatchObject({ status: 'updated', advance: { completed: [], movedTo: null } });
        expect(await h.statusOf(ticket.key)).toBe('closed');
        expect((await h.historyOf(ticket.key, 'status')).length).toBe(statusRows);
        expect((await h.commentsOf(ticket.key)).length).toBe(commentRows);
        expect((await deskLabelsOf(h, ticket)).labels).toEqual(['hotfix']);
        expect(await h.historyOf(ticket.key, 'labels')).toEqual([]);
      });
    },
  );

  test.concurrent('putting a pull request back in a ticket that is not done leaves its column alone', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 164 }, { prNumber: 165 }] });
      const [first] = ticket.fixIds;
      if (first === undefined) throw new Error('two fixes expected');
      recorded(await deploy(h, ticket, 'dev', '1.116.0', { fixIds: [first] }));
      await setRequired(h, ticket, 165, false);
      expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
      const statusRows = (await h.historyOf(ticket.key, 'status')).length;

      const included = await setRequired(h, ticket, 165, true);

      expect(included).toMatchObject({ status: 'updated', advance: { completed: [], movedTo: null } });
      expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
      expect((await h.historyOf(ticket.key, 'status')).length).toBe(statusRows);
    });
  });

  test.concurrent('an exclusion that leaves every environment partial changes nothing', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({
        status: 'fix-merged',
        fixes: [{ prNumber: 170 }, { prNumber: 171 }, { prNumber: 172 }],
      });
      const [first] = ticket.fixIds;
      if (first === undefined) throw new Error('three fixes expected');
      await holdLabels(h, ticket, ['hotfix']);
      recorded(await deploy(h, ticket, 'production', '1.116.1', { fixIds: [first] }));
      const comments = await h.commentsOf(ticket.key);

      const result = await setRequired(h, ticket, 172, false);

      expect(result).toMatchObject({ status: 'updated', required: 2, advance: { completed: [], movedTo: null } });
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');
      expect(await h.commentsOf(ticket.key)).toEqual(comments);
      expect((await deskLabelsOf(h, ticket)).labels).toEqual(['hotfix']);
      expect(h.events.filter((event) => event.to.key !== 'fix-merged')).toEqual([]);
    });
  });

  test.concurrent(
    'a done ticket whose states were only recorded keeps its labels when an exclusion completes the closing environment',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'closed', fixes: [{ prNumber: 180 }, { prNumber: 181 }] });
        const [first] = ticket.fixIds;
        if (first === undefined) throw new Error('two fixes expected');
        await holdLabels(h, ticket, ['hotfix']);
        recorded(await deploy(h, ticket, 'production', '1.116.1', { fixIds: [first], mode: 'record_only' }));

        const result = await setRequired(h, ticket, 181, false);

        expect(result).toMatchObject({ status: 'updated', advance: { completed: [] } });
        expect(await h.statusOf(ticket.key)).toBe('closed');
        expect(await h.commentsOf(ticket.key)).toEqual([]);
        expect((await deskLabelsOf(h, ticket)).labels).toEqual(['hotfix']);
      });
    },
  );
});

describe('Released as the rollout target', () => {
  test.concurrent('the closing environment moves the ticket to Released and records when and where', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await addReleasedStatus(h);
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 190 }] });

      recorded(await deploy(h, ticket, 'dev', '1.116.0'));
      recorded(await deploy(h, ticket, 'staging', '1.116.0'));
      h.clock.advance(1_000);
      const onProduction = recorded(await deploy(h, ticket, 'production', '1.116.1'));

      expect(onProduction.movedTo).toBe('released');
      expect(await h.statusOf(ticket.key)).toBe('released');
      const [row] = await h.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.id, ticket.id));
      expect(row?.closedAt).toEqual(h.clock.nowDate());
      expect((await h.historyOf(ticket.key, 'status')).map((entry) => [entry.from, entry.to])).toEqual([
        ['backlog', 'fix-merged'],
        ['fix-merged', 'ready-on-dev'],
        ['ready-on-dev', 'ready-on-staging'],
        ['ready-on-staging', 'released'],
      ]);
      expect(await h.historyOf(ticket.key, RELEASE_COMPLETED_FIELD)).toEqual([
        { from: null, to: { environment: 'production', version: '1.116.1' }, actorKind: 'system', forced: false },
      ]);
      expect(await h.commentsOf(ticket.key)).toEqual([
        'Deployed to Dev in v1.116.0 (fix #190).',
        'Deployed to Staging in v1.116.0 (fix #190).',
        'Deployed to Production in v1.116.1 (fix #190).',
      ]);
    });
  });

  test.concurrent('a done ticket whose states are only recorded gets no completion mark', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await addReleasedStatus(h);
      const ticket = await h.ticket({ status: 'closed', fixes: [{ prNumber: 191 }] });

      const outcome = recorded(await deploy(h, ticket, 'production', '1.116.1', { mode: 'record_only' }));

      expect(outcome).toMatchObject({ movedTo: null, event: null });
      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect(await h.historyOf(ticket.key, RELEASE_COMPLETED_FIELD)).toEqual([]);
    });
  });
});
