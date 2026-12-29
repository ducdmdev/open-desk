import { ticketFixCoverage } from '@desk/database/schemas/ticket-fix-coverage.ts';
import {
  type CoverageFix,
  type CoverageLink,
  type CoverageState,
  completeEnvironmentIds,
  coverageOf,
  environmentCoverage,
  loadCoverage,
} from '@desk/domain/fix-coverage.ts';
import { parsePullUrl, setFixRequired } from '@desk/domain/fix-requirements.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listPendingChecks, recordDeployment } from '@desk/domain/release-rollout.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { liveFixes, recordFixes, supersedeFixes } from '@desk/domain/ticket-fixes.ts';
import { RELEASE_REPO, type ReleaseHarness, recordedOf, shaOf, withRelease } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const DEV = 'environment-dev';
const PRODUCTION = 'environment-production';

function fix(id: string, prNumber: number, overrides: Partial<CoverageFix> = {}): CoverageFix {
  return { id, repo: RELEASE_REPO, prNumber, source: 'close_commit', excluded: false, ...overrides };
}

function state(environmentId: string, fixId: string, at: string, version = '1.116.0'): CoverageState {
  return { environmentId, fixId, version, deployedAt: new Date(at) };
}

function cover(fixId: string, coversFixId: string): CoverageLink {
  return { fixId, coversFixId };
}

describe('coverageOf', () => {
  test.concurrent('an environment is complete only when every required pull request is covered', () => {
    const fixes = [fix('a', 1), fix('b', 2), fix('c', 3), fix('d', 4), fix('e', 5)];
    const states = fixes.slice(0, 4).map((entry) => state(DEV, entry.id, '2026-11-25T08:00:00Z'));

    const partly = coverageOf({ fixes, links: [], states });
    const complete = coverageOf({
      fixes,
      links: [],
      states: [...states, state(DEV, 'e', '2026-11-25T09:00:00Z', '1.116.1')],
    });

    expect(environmentCoverage(partly, DEV)).toMatchObject({
      covered: 4,
      total: 5,
      complete: false,
      completedAt: null,
    });
    expect(environmentCoverage(complete, DEV)).toMatchObject({
      covered: 5,
      total: 5,
      complete: true,
      version: '1.116.1',
      prNumber: 5,
    });
    expect(completeEnvironmentIds(partly)).toEqual(new Set());
    expect(completeEnvironmentIds(complete)).toEqual(new Set([DEV]));
  });

  test.concurrent('an environment is complete at the time its last required pull request arrived', () => {
    const fixes = [fix('a', 1), fix('b', 2)];

    const coverage = coverageOf({
      fixes,
      links: [],
      states: [
        state(DEV, 'b', '2026-11-25T08:00:00Z', '1.116.0'),
        state(DEV, 'a', '2026-11-25T10:00:00Z', '1.116.2'),
        state(DEV, 'a', '2026-11-25T09:00:00Z', '1.116.1'),
      ],
    });

    expect(environmentCoverage(coverage, DEV)).toEqual({
      covered: 2,
      total: 2,
      complete: true,
      completedAt: new Date('2026-11-25T09:00:00Z'),
      version: '1.116.1',
      prNumber: 1,
      lapsed: null,
    });
  });

  test.concurrent('a backport covers its source and nothing it was not recorded for', () => {
    const fixes = [
      fix('a', 1),
      fix('b', 2),
      fix('line', 9, { source: 'backport' }),
      fix('orphan', 10, { source: 'backport' }),
    ];
    const links = [cover('line', 'a')];

    const coverage = coverageOf({
      fixes,
      links,
      states: [state(DEV, 'line', '2026-11-25T08:00:00Z'), state(DEV, 'orphan', '2026-11-25T08:00:00Z')],
    });

    expect(environmentCoverage(coverage, DEV)).toMatchObject({ covered: 1, total: 2, complete: false });
    expect(coverage.required.map((entry) => entry.prNumber)).toEqual([1, 2]);
  });

  test.concurrent('one backport covering several sources completes an environment that holds only it', () => {
    const fixes = [fix('a', 1), fix('b', 2), fix('c', 3), fix('line', 9, { source: 'backport' })];
    const links = [cover('line', 'a'), cover('line', 'b'), cover('line', 'c')];

    const coverage = coverageOf({
      fixes,
      links,
      states: [state(PRODUCTION, 'line', '2026-11-25T08:00:00Z', '1.115.4')],
    });

    expect(environmentCoverage(coverage, PRODUCTION)).toMatchObject({
      covered: 3,
      total: 3,
      complete: true,
      version: '1.115.4',
      prNumber: 9,
    });
    expect(environmentCoverage(coverage, DEV)).toMatchObject({ covered: 0, total: 3, complete: false });
  });

  test.concurrent(
    'a source reached through its own commit and through a backport counts once, at the earlier time',
    () => {
      const fixes = [fix('a', 1), fix('line', 9, { source: 'backport' })];

      const coverage = coverageOf({
        fixes,
        links: [cover('line', 'a')],
        states: [
          state(DEV, 'a', '2026-11-25T10:00:00Z', '1.116.1'),
          state(DEV, 'line', '2026-11-25T08:00:00Z', '1.115.4'),
        ],
      });

      expect(environmentCoverage(coverage, DEV)).toMatchObject({
        covered: 1,
        total: 1,
        complete: true,
        completedAt: new Date('2026-11-25T08:00:00Z'),
        version: '1.115.4',
      });
    },
  );

  test.concurrent('an excluded pull request is not required and a state for it covers nothing', () => {
    const fixes = [fix('a', 1), fix('b', 2, { excluded: true })];

    const coverage = coverageOf({
      fixes,
      links: [],
      states: [state(DEV, 'a', '2026-11-25T08:00:00Z'), state(PRODUCTION, 'b', '2026-11-25T08:00:00Z')],
    });

    expect(coverage.required.map((entry) => entry.prNumber)).toEqual([1]);
    expect(completeEnvironmentIds(coverage)).toEqual(new Set([DEV]));
    expect(environmentCoverage(coverage, PRODUCTION)).toMatchObject({ covered: 0, total: 1, complete: false });
  });

  test.concurrent('a state or a link that points at a fix outside the live set is ignored', () => {
    const fixes = [fix('a', 1)];

    const coverage = coverageOf({
      fixes,
      links: [cover('gone', 'a'), cover('a', 'gone')],
      states: [state(DEV, 'gone', '2026-11-25T08:00:00Z')],
    });

    expect(environmentCoverage(coverage, DEV)).toMatchObject({ covered: 0, total: 1, complete: false });
  });

  test.concurrent('with no required pull request nothing is ever complete', () => {
    const fixes = [fix('line', 9, { source: 'backport' }), fix('a', 1, { excluded: true })];

    const coverage = coverageOf({
      fixes,
      links: [cover('line', 'a')],
      states: [state(DEV, 'line', '2026-11-25T08:00:00Z')],
    });

    expect(coverage.required).toEqual([]);
    expect(completeEnvironmentIds(coverage)).toEqual(new Set());
    expect(environmentCoverage(coverage, DEV)).toMatchObject({ covered: 0, total: 0, complete: false });
  });
});

describe('coverageOf in the episode that runs now', () => {
  const T0 = new Date('2026-11-25T08:00:00Z');
  const T1 = new Date('2026-11-25T09:00:00Z');
  const T2 = new Date('2026-11-25T10:00:00Z');
  const T3 = new Date('2026-11-25T11:00:00Z');
  const span = (version: string, firstSeenAt: Date) => ({ version, firstSeenAt });
  const fixes = [fix('a', 1)];

  test.concurrent('a forward deploy keeps the fix and the time it arrived', () => {
    const coverage = coverageOf({
      fixes,
      links: [],
      states: [state(DEV, 'a', T1.toISOString(), '1.117.0')],
      running: new Map([[DEV, [span('1.116.0', T0), span('1.117.0', T1), span('1.118.0', T2)]]]),
    });

    expect(environmentCoverage(coverage, DEV)).toEqual({
      covered: 1,
      total: 1,
      complete: true,
      completedAt: T1,
      version: '1.117.0',
      prNumber: 1,
      lapsed: null,
    });
  });

  test.concurrent('a reset to an older version drops the coverage and says what ran before', () => {
    const coverage = coverageOf({
      fixes,
      links: [],
      states: [state(DEV, 'a', T1.toISOString(), '1.117.0')],
      running: new Map([[DEV, [span('1.116.0', T0), span('1.117.0', T1), span('1.116.0', T2)]]]),
    });

    expect(environmentCoverage(coverage, DEV)).toEqual({
      covered: 0,
      total: 1,
      complete: false,
      completedAt: null,
      version: null,
      prNumber: null,
      lapsed: { version: '1.117.0', completedAt: T1, prNumber: 1 },
    });
    expect(completeEnvironmentIds(coverage)).toEqual(new Set());
  });

  test.concurrent('the version coming back is fixed again, from the time it came back', () => {
    const coverage = coverageOf({
      fixes,
      links: [],
      states: [state(DEV, 'a', T1.toISOString(), '1.117.0')],
      running: new Map([[DEV, [span('1.116.0', T0), span('1.117.0', T1), span('1.116.0', T2), span('1.117.0', T3)]]]),
    });

    expect(environmentCoverage(coverage, DEV)).toMatchObject({
      complete: true,
      completedAt: T3,
      version: '1.117.0',
      lapsed: null,
    });
  });

  test.concurrent('a state recorded after its version appeared keeps the time it was recorded', () => {
    const recordedLate = coverageOf({
      fixes,
      links: [],
      states: [state(DEV, 'a', T2.toISOString(), '1.117.0')],
      running: new Map([[DEV, [span('1.117.0', T1)]]]),
    });

    expect(environmentCoverage(recordedLate, DEV).completedAt).toEqual(T2);
  });

  test.concurrent('a run that may have begun before the oldest episode read moves no recorded time', () => {
    const newest = Array.from({ length: 1_000 }, (_, index) =>
      span(index % 2 === 0 ? '1.118.0' : '1.117.0', new Date(T2.getTime() + index * 60_000)),
    );

    const coverage = coverageOf({
      fixes,
      links: [],
      states: [state(DEV, 'a', T1.toISOString(), '1.117.0')],
      running: new Map([[DEV, newest]]),
    });

    expect(environmentCoverage(coverage, DEV)).toMatchObject({ complete: true, completedAt: T1, lapsed: null });
  });

  test.concurrent('a rollback keeps what the older version already held', () => {
    const both = [fix('a', 1), fix('b', 2)];

    const coverage = coverageOf({
      fixes: both,
      links: [],
      states: [state(DEV, 'a', T0.toISOString(), '1.116.0'), state(DEV, 'b', T1.toISOString(), '1.117.0')],
      running: new Map([[DEV, [span('1.116.0', T0), span('1.117.0', T1), span('1.116.1', T2)]]]),
    });

    expect(environmentCoverage(coverage, DEV)).toMatchObject({
      covered: 1,
      total: 2,
      complete: false,
      lapsed: { version: '1.117.0', completedAt: T1 },
    });
  });

  test.concurrent('each environment reads its own episodes and one with none counts every recorded state', () => {
    const coverage = coverageOf({
      fixes,
      links: [],
      states: [state(DEV, 'a', T1.toISOString(), '1.117.0'), state(PRODUCTION, 'a', T1.toISOString(), '1.117.0')],
      running: new Map([[DEV, [span('1.117.0', T1), span('1.116.0', T2)]]]),
    });

    expect(environmentCoverage(coverage, DEV)).toMatchObject({ complete: false, lapsed: { version: '1.117.0' } });
    expect(environmentCoverage(coverage, PRODUCTION)).toMatchObject({ complete: true, lapsed: null });
  });

  test.concurrent(
    'without episodes the history stands, and a version that is not x.y.z counts only while it runs',
    () => {
      const history = coverageOf({
        fixes,
        links: [],
        states: [state(DEV, 'a', T1.toISOString(), '1.117.0')],
      });
      const odd = coverageOf({
        fixes: [fix('a', 1), fix('b', 2)],
        links: [],
        states: [state(DEV, 'a', T1.toISOString(), 'rc-1'), state(DEV, 'b', T1.toISOString(), 'rc-2')],
        running: new Map([[DEV, [span('rc-2', T1)]]]),
      });

      expect(environmentCoverage(history, DEV)).toMatchObject({ complete: true, lapsed: null });
      expect(environmentCoverage(odd, DEV)).toMatchObject({ covered: 1, total: 2, complete: false });
    },
  );
});

describe('parsePullUrl', () => {
  test.concurrent('reads the repository and number of a pull request URL and nothing else', () => {
    expect(parsePullUrl('https://github.com/acme/shop/pull/12')).toEqual({
      repo: 'acme/shop',
      number: 12,
    });
    expect(parsePullUrl('https://github.com/acme/shop/pull/12/files?x=1#top')).toEqual({
      repo: 'acme/shop',
      number: 12,
    });
    expect(parsePullUrl('https://github.com/acme/shop/issues/12')).toBeNull();
    expect(parsePullUrl('https://github.com/acme/shop/pull/0')).toBeNull();
    expect(parsePullUrl('https://github.com/acme/shop/pull/12x')).toBeNull();
    expect(parsePullUrl('not a url')).toBeNull();
  });
});

function deployDeps(h: ReleaseHarness) {
  return { db: h.db, clock: h.clock, ids: h.auth.ids };
}

describe('recording coverage', () => {
  test.concurrent(
    'one backport pull request carrying several sources is one fix with a coverage row per source',
    async () => {
      await withRelease(async (h) => {
        const ticket = await h.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: 10 }, { prNumber: 11 }, { prNumber: 12 }],
        });
        const backport = (backportOfPr: number) => ({
          prNumber: 90,
          mergeSha: shaOf(90),
          mergedAt: null,
          source: 'backport' as const,
          backportOfPr,
        });

        const first = recordedOf(
          await recordFixes(h.fixDeps, {
            ticketId: ticket.id,
            repo: RELEASE_REPO,
            fixes: [backport(10), backport(11)],
            actor: SYSTEM_JOB_ACTOR,
          }),
        );
        const later = recordedOf(
          await recordFixes(h.fixDeps, {
            ticketId: ticket.id,
            repo: RELEASE_REPO,
            fixes: [backport(11), backport(12)],
            actor: SYSTEM_JOB_ACTOR,
          }),
        );

        expect(first).toMatchObject({ linked: 1 });
        expect(first.added.map((added) => added.prNumber)).toEqual([90]);
        expect(later).toMatchObject({ added: [], linked: 1 });
        const [line] = first.added;
        const rows = await h.db
          .select({ fixId: ticketFixCoverage.fixId, covers: ticketFixCoverage.coversFixId })
          .from(ticketFixCoverage)
          .where(eq(ticketFixCoverage.fixId, line?.id ?? ''));
        expect(rows.map((row) => row.covers).sort()).toEqual([...ticket.fixIds].sort());
        expect(line?.backportOfFixId).toBe(ticket.fixIds[0]);
        expect((await h.historyOf(ticket.key, 'fix_coverage')).map((entry) => entry.to)).toEqual([
          { fix: `${RELEASE_REPO}#90`, covers: `${RELEASE_REPO}#11` },
          { fix: `${RELEASE_REPO}#90`, covers: `${RELEASE_REPO}#12` },
        ]);
        expect((await liveFixes(h.db, ticket.id)).filter((entry) => entry.source === 'backport')).toHaveLength(1);
      });
    },
  );

  test.concurrent('a pull request that is not a backport never gets coverage rows from a backport input', async () => {
    await withRelease(async (h) => {
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 10 }, { prNumber: 11 }] });

      const recorded = await recordFixes(h.fixDeps, {
        ticketId: ticket.id,
        repo: RELEASE_REPO,
        fixes: [{ prNumber: 11, mergeSha: shaOf(11), mergedAt: null, source: 'backport', backportOfPr: 10 }],
        actor: SYSTEM_JOB_ACTOR,
      });

      expect(recorded).toEqual({ status: 'recorded', added: [], linked: 0 });
      expect(await h.db.select().from(ticketFixCoverage)).toEqual([]);
    });
  });

  test.concurrent(
    'a pull request recorded as excluded is not required, is not compared and says why in history',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: 10 }, { prNumber: 11, source: 'pr_link', excludedReason: 'not_on_main' }],
        });

        const coverage = (await loadCoverage(h.db, [ticket.id], 'history')).get(ticket.id);
        const pending = await listPendingChecks(h.db, SYSTEM_ACCESS, {
          environmentId: h.environmentIds.dev ?? '',
          repo: RELEASE_REPO,
          version: '1.116.0',
          limit: 10,
          scope: { kind: 'ticket', ticketId: ticket.id },
        });

        expect(coverage?.required.map((entry) => entry.prNumber)).toEqual([10]);
        expect(pending.map((check) => check.prNumber)).toEqual([10]);
        expect((await h.historyOf(ticket.key, 'fix_required')).map((entry) => entry.to)).toEqual([
          { fix: `${RELEASE_REPO}#11`, required: false, reason: 'not_on_main' },
        ]);
      });
    },
  );
});

describe('setFixRequired', () => {
  const url = (number: number) => `https://github.com/${RELEASE_REPO}/pull/${number}`;

  test.concurrent('excluding and including a fix changes what an environment must hold and is compared', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 10 }, { prNumber: 11 }] });
      const pendingOf = async () =>
        (
          await listPendingChecks(h.db, SYSTEM_ACCESS, {
            environmentId: h.environmentIds.dev ?? '',
            repo: RELEASE_REPO,
            version: '1.116.0',
            limit: 10,
            scope: { kind: 'ticket', ticketId: ticket.id },
          })
        ).map((check) => check.prNumber);
      expect(await pendingOf()).toEqual([10, 11]);

      const excluded = await setFixRequired(h.ticketDeps, {
        key: ticket.key,
        url: url(11),
        required: false,
        reason: '  duplicate of #10  ',
        actor: SYSTEM_JOB_ACTOR,
      });

      expect(excluded).toMatchObject({ status: 'updated', required: 1 });
      expect(await pendingOf()).toEqual([10]);
      const [stored] = (await liveFixes(h.db, ticket.id)).filter((entry) => entry.prNumber === 11);
      expect(stored).toMatchObject({ excludedReason: 'duplicate of #10', excludedBy: 'system' });
      expect(stored?.excludedAt).toEqual(h.clock.nowDate());

      const included = await setFixRequired(h.ticketDeps, {
        key: ticket.key,
        url: url(11),
        required: true,
        reason: null,
        actor: SYSTEM_JOB_ACTOR,
      });

      expect(included).toMatchObject({ status: 'updated', required: 2 });
      expect(await pendingOf()).toEqual([10, 11]);
      expect((await h.historyOf(ticket.key, 'fix_required')).map((entry) => [entry.from, entry.to])).toEqual([
        [
          { fix: `${RELEASE_REPO}#11`, required: true, reason: null },
          { fix: `${RELEASE_REPO}#11`, required: false, reason: 'duplicate of #10' },
        ],
        [
          { fix: `${RELEASE_REPO}#11`, required: false, reason: 'duplicate of #10' },
          { fix: `${RELEASE_REPO}#11`, required: true, reason: null },
        ],
      ]);
    });
  });

  test.concurrent('a superseded fix and a vanished ticket cannot be changed', async () => {
    await withRelease(async (h) => {
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 10 }, { prNumber: 11 }] });
      await supersedeFixes(h.fixDeps, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR, reason: 'reopened_on_github' });

      const superseded = await setFixRequired(h.ticketDeps, {
        key: ticket.key,
        url: url(11),
        required: false,
        reason: 'x',
        actor: SYSTEM_JOB_ACTOR,
      });
      const missing = await setFixRequired(h.ticketDeps, {
        key: 'DESK-999999',
        url: url(11),
        required: false,
        reason: 'x',
        actor: SYSTEM_JOB_ACTOR,
      });

      expect(superseded).toEqual({ status: 'fix_not_found' });
      expect(missing).toEqual({ status: 'not_found' });
      expect(await h.historyOf(ticket.key, 'fix_required')).toEqual([]);
    });
  });

  test.concurrent('the repository of the URL is matched case-insensitively', async () => {
    await withRelease(async (h) => {
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 10 }, { prNumber: 11 }] });

      const result = await setFixRequired(h.ticketDeps, {
        key: ticket.key,
        url: `https://github.com/${RELEASE_REPO.toUpperCase()}/pull/11`,
        required: false,
        reason: 'x',
        actor: SYSTEM_JOB_ACTOR,
      });

      expect(result).toMatchObject({ status: 'updated', fix: { prNumber: 11 } });
    });
  });
});

describe('loadCoverage', () => {
  test.concurrent('answers one entry per ticket with live fixes, for a whole page at once', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const partly = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 10 }, { prNumber: 11 }] });
      const whole = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 20 }] });
      const none = await h.ticket({ status: 'backlog' });
      const superseded = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 30 }] });
      await supersedeFixes(h.fixDeps, { ticketId: superseded.id, actor: SYSTEM_JOB_ACTOR, reason: 'regression' });
      const deploy = (ticketId: string, fixIds: readonly string[]) =>
        recordDeployment(
          { ...deployDeps(h), access: SYSTEM_ACCESS },
          {
            ticketId,
            environmentId: h.environmentIds.dev ?? '',
            version: '1.116.0',
            deployedAt: h.clock.nowDate(),
            fixIds,
            mode: 'record_only',
          },
        );
      await deploy(partly.id, partly.fixIds.slice(0, 1));
      await deploy(whole.id, whole.fixIds);

      const coverage = await loadCoverage(h.db, [partly.id, whole.id, none.id, superseded.id], 'history');

      expect([...coverage.keys()].sort()).toEqual([partly.id, whole.id].sort());
      const dev = h.environmentIds.dev ?? '';
      expect(
        environmentCoverage(coverage.get(partly.id) ?? coverageOf({ fixes: [], links: [], states: [] }), dev),
      ).toMatchObject({
        covered: 1,
        total: 2,
        complete: false,
      });
      expect(completeEnvironmentIds(coverage.get(whole.id))).toEqual(new Set([dev]));
      expect(await loadCoverage(h.db, [], 'history')).toEqual(new Map());
    });
  });
});
