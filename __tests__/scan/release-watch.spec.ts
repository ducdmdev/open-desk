import { environmentEpisodes } from '@desk/database/schemas/environment-episodes.ts';
import { environmentVersions } from '@desk/database/schemas/environment-versions.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { environmentCoverage, loadCoverage } from '@desk/domain/fix-coverage.ts';
import type { LinkedPullClassifier, LinkedPullVerdict } from '@desk/domain/fix-linked-pulls.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { ContainmentCheck, ContainmentInput, ContainmentOutcome } from '@desk/domain/release-containment.ts';
import { projectEnvironments } from '@desk/domain/release-environments.ts';
import { createTicketEvents, type StatusChangedEvent, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { type BackportFinder, type BackportSearch, supersedeFixes } from '@desk/domain/ticket-fixes.ts';
import { ticketLifecycle } from '@desk/domain/ticket-lifecycle.ts';
import {
  createBackportFinder,
  createContainmentCheck,
  createLinkedPullClassifier,
} from '@desk/github/fix-containment.ts';
import { createGithubAppTransports } from '@desk/resources/github-app-transport.ts';
import type { ReleaseTimer } from '@desk/resources/release-timer.ts';
import {
  createReleaseVersionHttp,
  type ReleaseVersionHttp,
  type ReleaseVersionRead,
} from '@desk/resources/release-version-http.ts';
import {
  createReleaseWatch,
  RELEASE_WATCH_LOCK,
  type ReleaseWatch,
  type ReleaseWatchDeps,
  type ReleaseWatchOptions,
  type ReleaseWatchReport,
} from '@desk/scan/release-watch.ts';
import { inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { createFakeGithubApi, type FakeGithubApi, type FakeGithubPull } from '@tests/fixtures/fake-github-api.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import {
  DEV_URL,
  type FakeVersions,
  fakeVersions,
  POLL_MS,
  PRODUCTION_URL,
  RELEASE_REPO,
  type ReleaseHarness,
  type SeededTicket,
  STAGING_URL,
  shaOf,
  type TicketSeed,
  withRelease,
} from '@tests/fixtures/release-harness.ts';
import { addKiosk, KIOSK_REPO, kioskUrl } from '@tests/fixtures/two-projects.ts';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const HOUR_MS = 3_600_000;
const NOT_CONTAINED: ContainmentOutcome = { status: 'not_contained', cached: false };
const CONTAINED: ContainmentOutcome = { status: 'contained', cached: false };

type Scripted = { check: ContainmentCheck; calls: ContainmentInput[] };

function scriptedContainment(
  answer: (input: ContainmentInput) => ContainmentOutcome | Promise<ContainmentOutcome>,
): Scripted {
  const calls: ContainmentInput[] = [];
  return {
    calls,
    check: async (input) => {
      calls.push(input);
      return answer(input);
    },
  };
}

type ScriptedBackports = { find: BackportFinder; calls: Parameters<BackportFinder>[0][] };

function scriptedBackports(
  answer: (input: Parameters<BackportFinder>[0]) => BackportSearch = () => ({ status: 'ok', data: [] }),
): ScriptedBackports {
  const calls: Parameters<BackportFinder>[0][] = [];
  return {
    calls,
    find: async (input) => {
      calls.push(input);
      return answer(input);
    },
  };
}

type ManualTimer = { timer: ReleaseTimer; scheduled: { ms: number; run: () => void; cancelled: boolean }[] };

function manualTimer(): ManualTimer {
  const scheduled: ManualTimer['scheduled'] = [];
  return {
    scheduled,
    timer: {
      after: (ms, run) => {
        const entry = { ms, run, cancelled: false };
        scheduled.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    },
  };
}

type Rig = {
  h: ReleaseHarness;
  versions: FakeVersions;
  logs: LoggedLine[];
  moves: StatusChangedEvent[];
  timer: ManualTimer;
  watch: ReleaseWatch;
};

type RigParts = {
  versions?: ReleaseVersionHttp;
  containment?: ContainmentCheck;
  backports?: BackportFinder;
  linkedPulls?: LinkedPullClassifier;
  repos?: ReleaseWatchDeps['repos'];
  options?: Partial<ReleaseWatchOptions>;
};

function rigOf(h: ReleaseHarness, parts: RigParts = {}): Rig {
  const versions = fakeVersions();
  const recorded = recordingLog();
  const timer = manualTimer();
  const bus = createTicketEvents({ onListenerError: () => undefined });
  const moves: StatusChangedEvent[] = [];
  bus.onStatusChanged((event) => {
    moves.push(event);
  });
  const watch = createReleaseWatch(
    {
      db: h.db,
      clock: h.clock,
      ids: h.auth.ids,
      log: recorded.log,
      timer: timer.timer,
      events: bus,
      versions: parts.versions ?? versions,
      containment: parts.containment ?? (async () => NOT_CONTAINED),
      backports: parts.backports ?? (async () => ({ status: 'ok', data: [] })),
      linkedPulls: parts.linkedPulls ?? (async () => ({ status: 'pending' })),
      repos: parts.repos ?? { paused: () => false },
    },
    {
      intervalMs: 60_000,
      maxComparesPerTick: 50,
      maxBackportChecksPerTick: 5,
      maxLinkedReadsPerTick: 10,
      backportRecheckMs: HOUR_MS,
      ...parts.options,
    },
  );
  return { h, versions, logs: recorded.lines, moves, timer, watch };
}

function ran(report: ReleaseWatchReport) {
  if (report.status !== 'ran') throw new Error(`the tick did not run: ${report.status}`);
  return report;
}

async function envRow(h: ReleaseHarness, key: string) {
  const [row] = await h.db.select().from(releaseEnvironments).where(eq(releaseEnvironments.key, key));
  if (row === undefined) throw new Error(`no environment ${key}`);
  return row;
}

async function versionRows(h: ReleaseHarness, key: string) {
  const row = await envRow(h, key);
  return h.db
    .select()
    .from(environmentVersions)
    .where(eq(environmentVersions.releaseEnvironmentId, row.id))
    .orderBy(asc(environmentVersions.firstSeenAt), asc(environmentVersions.version));
}

async function episodesOf(h: ReleaseHarness, key: string) {
  const row = await envRow(h, key);
  const rows = await h.db
    .select()
    .from(environmentEpisodes)
    .where(eq(environmentEpisodes.releaseEnvironmentId, row.id))
    .orderBy(asc(environmentEpisodes.firstSeenAt), asc(environmentEpisodes.createdAt));
  const versionOf = new Map(rows.map((episode) => [episode.id, episode.version]));
  return rows.map((episode) => ({
    version: episode.version,
    firstSeenAt: episode.firstSeenAt,
    lastSeenAt: episode.lastSeenAt,
    endedAt: episode.endedAt,
    endedBy: episode.endedByEpisodeId === null ? null : (versionOf.get(episode.endedByEpisodeId) ?? null),
  }));
}

async function statesOf(h: ReleaseHarness, ticket: SeededTicket) {
  const rows = await h.db
    .select({
      environment: releaseEnvironments.key,
      version: ticketEnvironmentStates.version,
      deployedAt: ticketEnvironmentStates.deployedAt,
      fixId: ticketEnvironmentStates.fixId,
    })
    .from(ticketEnvironmentStates)
    .innerJoin(releaseEnvironments, eq(releaseEnvironments.id, ticketEnvironmentStates.releaseEnvironmentId))
    .where(eq(ticketEnvironmentStates.ticketId, ticket.id))
    .orderBy(asc(releaseEnvironments.position), asc(ticketEnvironmentStates.createdAt));
  return rows;
}

function seedAll(rig: Rig, answers: { dev?: string; staging?: string; production?: string } = {}): void {
  if (answers.dev !== undefined) rig.versions.set(DEV_URL, answers.dev);
  if (answers.staging !== undefined) rig.versions.set(STAGING_URL, answers.staging);
  if (answers.production !== undefined) rig.versions.set(PRODUCTION_URL, answers.production);
}

function renamed(change: { versionUrl: string } | { versionField: string }): { url: string } | { field: string } {
  return 'versionUrl' in change ? { url: change.versionUrl } : { field: change.versionField };
}

describe('release watch poll', () => {
  test.concurrent('reads every enabled environment and stores what it read', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const rig = rigOf(h);
      seedAll(rig, { dev: '1.116.0', staging: '1.115.4', production: '1.115.0' });

      const report = ran(await rig.watch.tick());

      expect(report).toMatchObject({ polled: 2, compares: 0, statesRecorded: 0, moved: 0 });
      expect(rig.versions.reads).toEqual([
        { url: DEV_URL, field: 'appVersion' },
        { url: PRODUCTION_URL, field: 'appVersion' },
      ]);
      const dev = await envRow(h, 'dev');
      expect(dev).toMatchObject({ lastPolledAt: h.clock.nowDate(), lastPollError: null, lastVersion: '1.116.0' });
      expect(await versionRows(h, 'dev')).toEqual([
        expect.objectContaining({ version: '1.116.0', firstSeenAt: h.clock.nowDate(), lastSeenAt: h.clock.nowDate() }),
      ]);
      expect(await envRow(h, 'staging')).toMatchObject({ lastPolledAt: null, lastVersion: null });
      expect(await versionRows(h, 'staging')).toEqual([]);
    });
  });

  test.concurrent('polls an environment again only when its own interval has passed', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { pollIntervalMs: 2 * POLL_MS }, staging: { enabled: false } });
      const rig = rigOf(h);
      seedAll(rig, { dev: '1.116.0', production: '1.116.0' });
      const first = h.clock.nowDate();

      await rig.watch.tick();
      h.clock.advance(POLL_MS - 1);
      expect(ran(await rig.watch.tick()).polled).toBe(0);
      h.clock.advance(1);
      expect(ran(await rig.watch.tick()).polled).toBe(1);
      expect(rig.versions.reads.map((read) => read.url)).toEqual([DEV_URL, PRODUCTION_URL, PRODUCTION_URL]);
      h.clock.advance(POLL_MS);
      expect(ran(await rig.watch.tick()).polled).toBe(2);

      const dev = await versionRows(h, 'dev');
      expect(dev).toHaveLength(1);
      expect(dev[0]?.firstSeenAt).toEqual(first);
      expect(dev[0]?.lastSeenAt).toEqual(h.clock.nowDate());
    });
  });

  test.concurrent.for([
    ['address', { versionUrl: 'https://moved.example.test/api/config' }, 'a version'],
    ['address', { versionUrl: 'https://moved.example.test/api/config' }, 'a failure'],
    ['field', { versionField: 'build' }, 'a version'],
  ] as const)(
    'a changed version %s while the old one is read: %o gets nothing of %s that arrives late',
    async ([, change, late], { expect }) => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const answers = fakeVersions();
        answers.set(PRODUCTION_URL, '1.0.0');
        if (late === 'a version') answers.set(DEV_URL, '1.116.0');
        let changed = false;
        const rig = rigOf(h, {
          versions: {
            read: async (input) => {
              const answer = await answers.read(input);
              if (input.url === DEV_URL && !changed) {
                changed = true;
                await h.configure({ staging: { enabled: false }, dev: change });
              }
              return answer;
            },
          },
        });

        const report = ran(await rig.watch.tick());

        expect(report.polled).toBe(1);
        expect(await envRow(h, 'dev')).toMatchObject({
          lastPolledAt: null,
          lastPollError: null,
          lastVersion: null,
          lastFrontendVersion: null,
        });
        expect(await versionRows(h, 'dev')).toEqual([]);
        expect(await episodesOf(h, 'dev')).toEqual([]);
        expect(rig.logs.filter((line) => line.attributes?.environment === 'dev')).toEqual([]);

        expect(ran(await rig.watch.tick()).polled).toBe(1);
        expect(answers.reads.at(-1)).toEqual({ url: DEV_URL, field: 'appVersion', ...renamed(change) });
        expect((await envRow(h, 'dev')).lastPolledAt).toEqual(h.clock.nowDate());
      });
    },
  );

  test.concurrent(
    'what was read from an address is dropped when the address changes, and kept on any other save',
    async ({ expect }) => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const rig = rigOf(h);
        seedAll(rig, { dev: '1.116.0', production: '1.0.0' });
        await rig.watch.tick();
        const moved = 'https://moved.example.test/api/config';

        await h.configure({ staging: { enabled: false }, dev: { name: 'Development' } });
        expect(await envRow(h, 'dev')).toMatchObject({ lastVersion: '1.116.0', lastPolledAt: h.clock.nowDate() });

        await h.configure({ staging: { enabled: false }, dev: { versionUrl: moved } });
        expect(await envRow(h, 'dev')).toMatchObject({ lastVersion: null, lastPolledAt: null });
        expect(await envRow(h, 'production')).toMatchObject({ lastVersion: '1.0.0' });

        rig.versions.set(moved, '2.0.0');
        await rig.watch.tick();
        expect(await envRow(h, 'dev')).toMatchObject({ lastVersion: '2.0.0' });
      });
    },
  );

  test.concurrent('a new version is a new row and keeps the first sighting of the old one', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const rig = rigOf(h);
      rig.versions.set(DEV_URL, '1.116.0');
      const first = h.clock.nowDate();
      await rig.watch.tick();
      h.clock.advance(POLL_MS);
      const second = h.clock.nowDate();
      rig.versions.set(DEV_URL, '1.116.1');
      await rig.watch.tick();
      h.clock.advance(POLL_MS);
      const third = h.clock.nowDate();
      rig.versions.set(DEV_URL, '1.116.0');
      await rig.watch.tick();

      const rows = await versionRows(h, 'dev');
      expect(rows.map((row) => [row.version, row.firstSeenAt, row.lastSeenAt])).toEqual([
        ['1.116.0', first, third],
        ['1.116.1', second, second],
      ]);
      expect((await envRow(h, 'dev')).lastVersion).toBe('1.116.0');
    });
  });

  test.concurrent('keeps the last version and stores the code when a poll fails, then clears it', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const rig = rigOf(h);
      seedAll(rig, { dev: '1.116.0', staging: '1.116.0', production: '1.116.0' });
      await rig.watch.tick();

      h.clock.advance(POLL_MS);
      rig.versions.set(DEV_URL, { kind: 'unreachable', code: 'http_502' });
      rig.versions.set(STAGING_URL, { kind: 'other', code: 'not_a_version' });
      await rig.watch.tick();
      expect(await envRow(h, 'dev')).toMatchObject({ lastPollError: 'http_502', lastVersion: '1.116.0' });
      expect(await envRow(h, 'staging')).toMatchObject({ lastPollError: 'not_a_version', lastVersion: '1.116.0' });

      h.clock.advance(POLL_MS);
      await rig.watch.tick();
      expect(rig.logs.filter((line) => line.level === 'warn')).toEqual([
        expect.objectContaining({ attributes: { project: 'DESK', environment: 'dev', code: 'http_502' } }),
        expect.objectContaining({ attributes: { project: 'DESK', environment: 'staging', code: 'not_a_version' } }),
      ]);

      h.clock.advance(POLL_MS);
      seedAll(rig, { dev: '1.116.1', staging: '1.116.1' });
      await rig.watch.tick();
      expect(await envRow(h, 'dev')).toMatchObject({ lastPollError: null, lastVersion: '1.116.1' });
      expect(rig.logs.filter((line) => line.msg === 'desk release environment version poll recovered')).toHaveLength(2);
    });
  });

  test.concurrent('records every failure code a reader can answer, each in last_poll_error', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const rig = rigOf(h);
      rig.versions.set(PRODUCTION_URL, '1.0.0');
      const codes = ['timeout', 'network', 'not_json', 'field_missing', 'too_large', 'http_404'] as const;
      for (const code of codes) {
        rig.versions.set(DEV_URL, { kind: 'unreachable', code });
        await rig.watch.tick();
        expect((await envRow(h, 'dev')).lastPollError).toBe(code);
        h.clock.advance(POLL_MS);
      }
      expect((await envRow(h, 'dev')).lastVersion).toBeNull();
      expect(rig.logs.filter((line) => line.level === 'warn')).toHaveLength(codes.length);
    });
  });
});

describe('release watch episodes', () => {
  async function advanceTo(h: ReleaseHarness, rig: Rig, url: string, version: string) {
    h.clock.advance(POLL_MS);
    rig.versions.set(url, version);
    await rig.watch.tick();
    return { at: h.clock.nowDate() };
  }

  test.concurrent(
    'the first reading opens an episode, and the same version again, a redeploy, only moves its last sighting',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const rig = rigOf(h);
        rig.versions.set(DEV_URL, '1.116.0');
        rig.versions.set(PRODUCTION_URL, '1.116.0');
        const first = h.clock.nowDate();
        await rig.watch.tick();
        h.clock.advance(POLL_MS);
        await rig.watch.tick();
        const second = h.clock.nowDate();

        expect(await episodesOf(h, 'dev')).toEqual([
          { version: '1.116.0', firstSeenAt: first, lastSeenAt: second, endedAt: null, endedBy: null },
        ]);
        expect(await episodesOf(h, 'staging')).toEqual([]);
      });
    },
  );

  test.concurrent('a new version ends the episode, names the one that ended it and starts the next', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const rig = rigOf(h);
      rig.versions.set(DEV_URL, '1.116.0');
      rig.versions.set(PRODUCTION_URL, '1.116.0');
      const first = h.clock.nowDate();
      await rig.watch.tick();
      const second = await advanceTo(h, rig, DEV_URL, '1.117.0');

      expect(await episodesOf(h, 'dev')).toEqual([
        { version: '1.116.0', firstSeenAt: first, lastSeenAt: first, endedAt: second.at, endedBy: '1.117.0' },
        { version: '1.117.0', firstSeenAt: second.at, lastSeenAt: second.at, endedAt: null, endedBy: null },
      ]);
      expect((await envRow(h, 'dev')).lastVersion).toBe('1.117.0');
    });
  });

  test.concurrent(
    'a reset to the older version and the candidate coming back are three episodes, one version row each',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const rig = rigOf(h);
        rig.versions.set(DEV_URL, '1.116.0');
        rig.versions.set(PRODUCTION_URL, '1.116.0');
        await rig.watch.tick();
        const candidate = await advanceTo(h, rig, DEV_URL, '1.117.0');
        const reset = await advanceTo(h, rig, DEV_URL, '1.116.0');
        const back = await advanceTo(h, rig, DEV_URL, '1.117.0');

        expect(
          (await episodesOf(h, 'dev')).map((episode) => [episode.version, episode.firstSeenAt, episode.endedBy]),
        ).toEqual([
          ['1.116.0', expect.any(Date), '1.117.0'],
          ['1.117.0', candidate.at, '1.116.0'],
          ['1.116.0', reset.at, '1.117.0'],
          ['1.117.0', back.at, null],
        ]);
        expect((await versionRows(h, 'dev')).map((row) => row.version)).toEqual(['1.116.0', '1.117.0']);
      });
    },
  );

  test.concurrent(
    'a poll that fails ends nothing and starts nothing, so a failed restore that returns the same version stays one episode',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const rig = rigOf(h);
        rig.versions.set(DEV_URL, '1.117.0');
        rig.versions.set(PRODUCTION_URL, '1.116.0');
        const first = h.clock.nowDate();
        await rig.watch.tick();
        for (const code of ['network', 'http_502', 'timeout'] as const) {
          h.clock.advance(POLL_MS);
          rig.versions.set(DEV_URL, { kind: 'unreachable', code });
          await rig.watch.tick();
        }
        const failing = await episodesOf(h, 'dev');
        const back = await advanceTo(h, rig, DEV_URL, '1.117.0');

        expect(failing).toEqual([
          { version: '1.117.0', firstSeenAt: first, lastSeenAt: first, endedAt: null, endedBy: null },
        ]);
        expect(await episodesOf(h, 'dev')).toEqual([
          { version: '1.117.0', firstSeenAt: first, lastSeenAt: back.at, endedAt: null, endedBy: null },
        ]);
      });
    },
  );

  test.concurrent(
    'a restore that fails and then answers with the older version ends the candidate episode only then',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const rig = rigOf(h);
        rig.versions.set(DEV_URL, '1.117.0');
        rig.versions.set(PRODUCTION_URL, '1.116.0');
        await rig.watch.tick();
        h.clock.advance(POLL_MS);
        rig.versions.set(DEV_URL, { kind: 'unreachable', code: 'network' });
        await rig.watch.tick();
        const restored = await advanceTo(h, rig, DEV_URL, '1.116.0');

        expect(
          (await episodesOf(h, 'dev')).map((episode) => [episode.version, episode.endedAt, episode.endedBy]),
        ).toEqual([
          ['1.117.0', restored.at, '1.116.0'],
          ['1.116.0', null, null],
        ]);
      });
    },
  );

  test.concurrent(
    'a desk restart in the middle of an episode keeps it, and a version change after it ends it',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const before = rigOf(h);
        before.versions.set(DEV_URL, '1.116.0');
        before.versions.set(PRODUCTION_URL, '1.116.0');
        const first = h.clock.nowDate();
        await before.watch.tick();
        await before.watch.stop();

        h.clock.advance(POLL_MS);
        const after = rigOf(h);
        after.versions.set(DEV_URL, '1.116.0');
        after.versions.set(PRODUCTION_URL, '1.116.0');
        await after.watch.tick();
        const restarted = h.clock.nowDate();
        const kept = await episodesOf(h, 'dev');
        const next = await advanceTo(h, after, DEV_URL, '1.116.1');

        expect(kept).toEqual([
          { version: '1.116.0', firstSeenAt: first, lastSeenAt: restarted, endedAt: null, endedBy: null },
        ]);
        expect((await episodesOf(h, 'dev')).map((episode) => [episode.version, episode.endedAt])).toEqual([
          ['1.116.0', next.at],
          ['1.116.1', null],
        ]);
      });
    },
  );

  test.concurrent(
    'after a reset the ticket shows what the restored version covers, keeps its column and its history, and nothing is said twice when the candidate returns',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const containment = scriptedContainment((input) => (input.version === '1.117.0' ? CONTAINED : NOT_CONTAINED));
        const rig = rigOf(h, { containment: containment.check });
        seedAll(rig, { dev: '1.117.0', staging: '1.116.0', production: '1.116.0' });
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 201 }] });
        await rig.watch.tick();
        const candidate = await advanceTo(h, rig, STAGING_URL, '1.117.0');
        const announced = await h.commentsOf(ticket.key);
        const stagingId = h.environmentIds.staging ?? '';
        const reading = async (view: 'current' | 'history') => {
          const coverage = (await loadCoverage(h.db, [ticket.id], view)).get(ticket.id);
          return environmentCoverage(coverage ?? { required: [], environments: new Map() }, stagingId);
        };

        const reset = await advanceTo(h, rig, STAGING_URL, '1.116.0');

        expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
        expect(await h.commentsOf(ticket.key)).toEqual(announced);
        expect(await reading('current')).toMatchObject({
          covered: 0,
          complete: false,
          lapsed: { version: '1.117.0', completedAt: candidate.at },
        });
        expect(await reading('history')).toMatchObject({ covered: 1, complete: true, completedAt: candidate.at });
        const lifecycle = await ticketLifecycle({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, ticket.id);
        expect(lifecycle.environments.find((environment) => environment.key === 'staging')).toMatchObject({
          runningVersion: '1.116.0',
          fixed: null,
          lapsed: { version: '1.117.0', deployedAt: h.auth.clock.fromDate(candidate.at).toString() },
          coverage: { covered: 0, total: 1 },
        });
        expect(await statesOf(h, ticket)).toEqual([
          expect.objectContaining({ environment: 'dev', version: '1.117.0' }),
          expect.objectContaining({ environment: 'staging', version: '1.117.0', deployedAt: candidate.at }),
        ]);

        const back = await advanceTo(h, rig, STAGING_URL, '1.117.0');

        expect(reset.at.getTime()).toBeLessThan(back.at.getTime());
        expect(await reading('current')).toMatchObject({
          covered: 1,
          complete: true,
          completedAt: back.at,
          lapsed: null,
        });
        expect(await statesOf(h, ticket)).toHaveLength(2);
        expect(await h.commentsOf(ticket.key)).toEqual(announced);
        expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
      });
    },
  );

  test.concurrent(
    'a fix the restored version contains is recorded for it, at the time that episode began',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const containment = scriptedContainment((input) => (input.version === '1.116.0' ? CONTAINED : NOT_CONTAINED));
        const rig = rigOf(h, { containment: containment.check });
        rig.versions.set(DEV_URL, '1.117.0');
        rig.versions.set(PRODUCTION_URL, '1.117.0');
        await rig.watch.tick();
        const restored = await advanceTo(h, rig, DEV_URL, '1.116.0');
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 201 }] });

        await advanceTo(h, rig, DEV_URL, '1.116.0');

        expect(await statesOf(h, ticket)).toEqual([
          { environment: 'dev', version: '1.116.0', deployedAt: restored.at, fixId: ticket.fixIds[0] },
        ]);
      });
    },
  );
});

describe('release watch compare', () => {
  test.concurrent(
    'records the state with the version and the first sighting, then moves the ticket and says so',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const containment = scriptedContainment(() => CONTAINED);
        const rig = rigOf(h, { containment: containment.check });
        rig.versions.set(DEV_URL, '1.116.0');
        const firstSighting = h.clock.nowDate();
        await rig.watch.tick();
        h.clock.advance(10 * 60_000);
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 201 }] });

        const report = ran(await rig.watch.tick());

        expect(report).toMatchObject({ polled: 2, compares: 1, statesRecorded: 1, moved: 1, stoppedBy: null });
        expect(containment.calls).toEqual([{ repo: RELEASE_REPO, sha: shaOf(201), version: '1.116.0' }]);
        expect(await statesOf(h, ticket)).toEqual([
          { environment: 'dev', version: '1.116.0', deployedAt: firstSighting, fixId: ticket.fixIds[0] },
        ]);
        expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
        expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Dev in v1.116.0 (fix #201).']);
        expect(rig.moves.map((event) => [event.ticketKey, event.from.key, event.to.key])).toEqual([
          [ticket.key, 'fix-merged', 'ready-on-dev'],
        ]);

        h.clock.advance(POLL_MS);
        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 0, statesRecorded: 0, moved: 0 });
        expect(containment.calls).toHaveLength(1);
      });
    },
  );

  test.concurrent(
    'asks about fix-merged, deployed and recently closed tickets of the environment repository only',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const containment = scriptedContainment(() => NOT_CONTAINED);
        const rig = rigOf(h, { containment: containment.check });
        rig.versions.set(DEV_URL, '1.116.0');
        await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 211 }] });
        await h.ticket({ status: 'ready-on-dev', fixes: [{ prNumber: 212 }] });
        await h.ticket({ status: 'in-progress', fixes: [{ prNumber: 213 }] });
        await h.ticket({ status: 'closed', fixes: [{ prNumber: 214 }] });
        await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 215, repo: 'acme/kiosk' }] });
        await h.ticket({ status: 'fix-merged', fixes: [] });

        await rig.watch.tick();

        expect(containment.calls.map((call) => call.sha)).toEqual([shaOf(211), shaOf(212), shaOf(214)]);
      });
    },
  );

  test.concurrent('without a fix-merged status only the versions are recorded', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment(() => CONTAINED);
      const rig = rigOf(h, { containment: containment.check, backports: scriptedBackports().find });
      rig.versions.set(DEV_URL, '1.116.0');
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 221 }] });
      await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'fix-merged'));

      const report = ran(await rig.watch.tick());

      expect(report).toMatchObject({ polled: 2, compares: 0, statesRecorded: 0, backportChecks: 0 });
      expect(containment.calls).toEqual([]);
      expect(await versionRows(h, 'dev')).toHaveLength(1);
      expect(await statesOf(h, ticket)).toEqual([]);
    });
  });

  test.concurrent('an environment whose last poll failed is not compared, the others are', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const containment = scriptedContainment(() => NOT_CONTAINED);
      const rig = rigOf(h, { containment: containment.check });
      seedAll(rig, { dev: '1.116.0' });
      rig.versions.set(STAGING_URL, { kind: 'unreachable', code: 'timeout' });
      await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 231 }] });

      await rig.watch.tick();

      expect(containment.calls.map((call) => call.version)).toEqual(['1.116.0']);
      expect((await envRow(h, 'staging')).lastPollError).toBe('timeout');
      h.clock.advance(POLL_MS);
      seedAll(rig, { dev: '1.116.0', staging: '1.115.9' });
      await rig.watch.tick();
      expect(containment.calls.map((call) => call.version)).toEqual(['1.116.0', '1.116.0', '1.115.9']);
    });
  });

  test.concurrent('a refusal is remembered for the version, a new version asks again', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const { fake, pulls, check } = githubRig(h);
      const [pull] = pulls(1);
      if (pull === undefined) throw new Error('a pull is needed');
      fake.setTag('v1.116.0', { contains: [] });
      fake.setTag('v1.116.1', { contains: [pull.mergeCommitSha ?? ''] });
      const rig = rigOf(h, { containment: check });
      rig.versions.set(DEV_URL, '1.116.0');
      const ticket = await h.ticket({
        status: 'fix-merged',
        fixes: [{ prNumber: pull.number, mergeSha: pull.mergeCommitSha }],
      });

      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 1, statesRecorded: 0 });
      h.clock.advance(POLL_MS);
      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 0, statesRecorded: 0 });
      expect(compareCalls(fake)).toBe(1);

      h.clock.advance(POLL_MS);
      rig.versions.set(DEV_URL, '1.116.1');
      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 1, statesRecorded: 1, moved: 1 });
      expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
    });
  });

  test.concurrent('a rollout that reached dev and staging together moves through both columns', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const containment = scriptedContainment(() => CONTAINED);
      const rig = rigOf(h, { containment: containment.check });
      seedAll(rig, { dev: '1.116.0', staging: '1.116.0' });
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 241 }] });

      expect(ran(await rig.watch.tick())).toMatchObject({ statesRecorded: 2, moved: 2 });

      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
      expect(rig.moves.map((event) => event.to.key)).toEqual(['ready-on-dev', 'ready-on-staging']);
      expect(await h.commentsOf(ticket.key)).toEqual([
        'Deployed to Dev in v1.116.0 (fix #241).',
        'Deployed to Staging in v1.116.0 (fix #241).',
      ]);
    });
  });

  test.concurrent('a hotfix that only staging runs shows the chip and leaves the column', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const rig = rigOf(h, {
        containment: scriptedContainment((input) => (input.version === '1.116.1' ? CONTAINED : NOT_CONTAINED)).check,
      });
      seedAll(rig, { dev: '1.116.0', staging: '1.116.1' });
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 242 }] });

      expect(ran(await rig.watch.tick())).toMatchObject({ statesRecorded: 1, moved: 0 });

      expect((await statesOf(h, ticket)).map((state) => state.environment)).toEqual(['staging']);
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');
      expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Staging in v1.116.1 (fix #242).']);
    });
  });

  test.concurrent('production running the fix closes the ticket', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const rig = rigOf(h, { containment: scriptedContainment(() => CONTAINED).check });
      seedAll(rig, { dev: '1.116.0', staging: '1.116.0', production: '1.116.0' });
      const ticket = await h.ticket({ status: 'ready-on-staging', fixes: [{ prNumber: 243 }] });

      expect(ran(await rig.watch.tick())).toMatchObject({ statesRecorded: 3, moved: 1 });

      expect(await h.statusOf(ticket.key)).toBe('closed');
    });
  });

  test.concurrent('the fix a release line carries is the one compared for an environment on that line', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { enabled: false } });
      const rig = rigOf(h, {
        containment: scriptedContainment((input) => (input.sha === shaOf(252) ? CONTAINED : NOT_CONTAINED)).check,
      });
      rig.versions.set(STAGING_URL, '1.115.3');
      const ticket = await h.ticket({
        status: 'fix-merged',
        fixes: [{ prNumber: 251 }, { prNumber: 252, source: 'backport', backportOf: 251 }],
      });

      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 2, statesRecorded: 1, moved: 1 });

      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
      expect(await statesOf(h, ticket)).toEqual([
        expect.objectContaining({ environment: 'staging', version: '1.115.3', fixId: ticket.fixIds[1] }),
      ]);
      expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Staging in v1.115.3 (fix #252).']);
    });
  });
});

describe('release watch with a frontend that serves /release-version', () => {
  const DEV_ROUTE = DEV_URL.replace('/api/config', '/release-version');
  const confirmed = (version: string) => ({
    frontend: { version },
    backend: { version, status: 'ok' },
  });

  function frontends() {
    const documents = new Map<string, unknown>();
    const configs = new Map<string, string>();
    const requested: string[] = [];
    const versions = createReleaseVersionHttp(async (url) => {
      requested.push(url);
      const document = documents.get(url);
      if (document !== undefined) return Response.json(document);
      const config = configs.get(url);
      if (config !== undefined) return Response.json({ appVersion: config });
      return new Response('missing', { status: 404 });
    });
    return { documents, configs, requested, versions };
  }

  test.concurrent(
    'a frontend whose backend still runs the old version is not compared; the fix is recorded once the backend follows',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const world = frontends();
        const containment = scriptedContainment(() => CONTAINED);
        const rig = rigOf(h, { containment: containment.check, versions: world.versions });
        world.documents.set(DEV_ROUTE, {
          frontend: { version: '1.116.0' },
          backend: { version: '1.115.0', status: 'ok' },
        });
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 201 }] });

        await rig.watch.tick();

        expect(await envRow(h, 'dev')).toMatchObject({ lastPollError: 'backend_differs', lastVersion: null });
        expect(containment.calls).toEqual([]);
        expect(await statesOf(h, ticket)).toEqual([]);
        expect(await h.statusOf(ticket.key)).toBe('fix-merged');
        expect(rig.logs.filter((line) => line.level === 'warn')).toContainEqual(
          expect.objectContaining({ attributes: { project: 'DESK', environment: 'dev', code: 'backend_differs' } }),
        );

        h.clock.advance(POLL_MS);
        world.documents.set(DEV_ROUTE, confirmed('1.116.0'));
        await rig.watch.tick();

        expect(await envRow(h, 'dev')).toMatchObject({ lastPollError: null, lastVersion: '1.116.0' });
        expect(containment.calls.map((call) => call.version)).toEqual(['1.116.0']);
        expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
      });
    },
  );

  test.concurrent(
    'a rollback only the frontend has made starts no episode and ends none, until the backend follows',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const world = frontends();
        const rig = rigOf(h, { versions: world.versions });
        world.documents.set(DEV_ROUTE, confirmed('1.116.0'));
        const first = h.clock.nowDate();
        await rig.watch.tick();
        h.clock.advance(POLL_MS);
        world.documents.set(DEV_ROUTE, {
          frontend: { version: '1.115.0' },
          backend: { version: '1.116.0', status: 'ok' },
        });
        await rig.watch.tick();
        const half = await episodesOf(h, 'dev');
        h.clock.advance(POLL_MS);
        world.documents.set(DEV_ROUTE, confirmed('1.115.0'));
        await rig.watch.tick();
        const agreed = h.clock.nowDate();

        expect(half).toEqual([
          { version: '1.116.0', firstSeenAt: first, lastSeenAt: first, endedAt: null, endedBy: null },
        ]);
        expect(await episodesOf(h, 'dev')).toEqual([
          { version: '1.116.0', firstSeenAt: first, lastSeenAt: first, endedAt: agreed, endedBy: '1.115.0' },
          { version: '1.115.0', firstSeenAt: agreed, lastSeenAt: agreed, endedAt: null, endedBy: null },
        ]);
      });
    },
  );

  test.concurrent.each([
    ['unreachable', 'backend_unreachable'],
    ['unconfigured', 'backend_unconfigured'],
  ] as const)(
    'a backend the frontend reports as %s keeps the last version and is not compared (%s)',
    async (status, code) => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const world = frontends();
        const containment = scriptedContainment(() => CONTAINED);
        const rig = rigOf(h, { containment: containment.check, versions: world.versions });
        world.documents.set(DEV_ROUTE, confirmed('1.115.0'));
        await rig.watch.tick();
        h.clock.advance(POLL_MS);
        world.documents.set(DEV_ROUTE, { frontend: { version: '1.116.0' }, backend: { version: null, status } });
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 201 }] });
        containment.calls.length = 0;

        await rig.watch.tick();

        expect(await envRow(h, 'dev')).toMatchObject({ lastPollError: code, lastVersion: '1.115.0' });
        expect(containment.calls).toEqual([]);
        expect(await statesOf(h, ticket)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a frontend before the route is read from its version URL, the frontend alone, as before',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const world = frontends();
        const containment = scriptedContainment(() => CONTAINED);
        const rig = rigOf(h, { containment: containment.check, versions: world.versions });
        world.configs.set(DEV_URL, '1.116.0');
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 201 }] });

        await rig.watch.tick();

        expect(world.requested.slice(0, 2)).toEqual([DEV_ROUTE, DEV_URL]);
        expect(await envRow(h, 'dev')).toMatchObject({ lastPollError: null, lastVersion: '1.116.0' });
        expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
      });
    },
  );
});

describe('release watch budgets', () => {
  test.concurrent('does at most the budget of GitHub comparisons per tick and continues on the next', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const { fake, pulls, check } = githubRig(h);
      fake.setTag('v1.116.0', { contains: [] });
      const rig = rigOf(h, { containment: check, options: { maxComparesPerTick: 3 } });
      rig.versions.set(DEV_URL, '1.116.0');
      for (const pull of pulls(5)) {
        await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: pull.number, mergeSha: pull.mergeCommitSha }] });
      }

      expect(ran(await rig.watch.tick()).compares).toBe(3);
      expect(compareCalls(fake)).toBe(3);
      expect(ran(await rig.watch.tick()).compares).toBe(2);
      expect(ran(await rig.watch.tick()).compares).toBe(0);
      expect(compareCalls(fake)).toBe(5);
    });
  });

  test.concurrent('answers from the cache cost no budget', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment(() => ({ status: 'contained', cached: true }));
      const rig = rigOf(h, { containment: containment.check, options: { maxComparesPerTick: 1 } });
      rig.versions.set(DEV_URL, '1.116.0');
      for (const number of [261, 262, 263, 264])
        await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: number }] });

      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 0, statesRecorded: 4 });
      expect(containment.calls).toHaveLength(4);
    });
  });

  test.concurrent(
    'a tag that is not there yet counts once, is not asked again for an hour, and is reported once',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const containment = scriptedContainment(() => ({ status: 'tag_not_found' }));
        const rig = rigOf(h, { containment: containment.check, options: { maxComparesPerTick: 2 } });
        rig.versions.set(DEV_URL, '1.117.0');
        for (const number of [271, 272, 273]) await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: number }] });

        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 2, statesRecorded: 0 });
        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 1, statesRecorded: 0 });
        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 0, statesRecorded: 0 });
        expect(containment.calls.map((call) => call.sha)).toEqual([shaOf(271), shaOf(272), shaOf(273)]);

        h.clock.advance(HOUR_MS - 1);
        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 0 });
        h.clock.advance(1);
        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 2 });

        expect(containment.calls.map((call) => call.sha)).toEqual([
          shaOf(271),
          shaOf(272),
          shaOf(273),
          shaOf(271),
          shaOf(272),
        ]);
        expect(rig.logs.filter((line) => line.msg.includes('release tag'))).toEqual([
          expect.objectContaining({
            level: 'warn',
            attributes: { project: 'DESK', environment: 'dev', version: '1.117.0' },
          }),
        ]);
      });
    },
  );

  test.concurrent('fixes whose tag is missing do not keep a later fix from being compared', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment((input) =>
        input.sha === shaOf(283) ? CONTAINED : { status: 'tag_not_found' },
      );
      const rig = rigOf(h, { containment: containment.check, options: { maxComparesPerTick: 2 } });
      rig.versions.set(DEV_URL, '1.117.0');
      for (const number of [281, 282]) await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: number }] });
      const reachable = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 283 }] });

      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 2, statesRecorded: 0 });
      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 1, statesRecorded: 1, moved: 1 });

      expect(await h.statusOf(reachable.key)).toBe('ready-on-dev');
    });
  });

  test.concurrent('a missing tag is remembered for its sha and version, a new version asks again', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment(() => ({ status: 'tag_not_found' }));
      const rig = rigOf(h, { containment: containment.check });
      rig.versions.set(DEV_URL, '1.117.0');
      await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 291 }] });

      await rig.watch.tick();
      h.clock.advance(POLL_MS);
      rig.versions.set(DEV_URL, '1.117.1');
      await rig.watch.tick();
      h.clock.advance(POLL_MS);
      await rig.watch.tick();

      expect(containment.calls.map((call) => [call.sha, call.version])).toEqual([
        [shaOf(291), '1.117.0'],
        [shaOf(291), '1.117.1'],
      ]);
    });
  });

  test.concurrent.each(['rate_limited', 'http_error'] as const)(
    'a %s answer stops the comparisons of the tick, keeps what was found and retries the rest',
    async (failure) => {
      await withRelease(async (h) => {
        await h.configure();
        const outcome: ContainmentOutcome =
          failure === 'rate_limited'
            ? { status: 'rate_limited', retryAfterMs: 30_000 }
            : { status: 'http_error', code: 502 };
        let calls = 0;
        const containment = scriptedContainment(() => {
          calls += 1;
          if (calls === 1) return CONTAINED;
          return calls === 2 ? outcome : NOT_CONTAINED;
        });
        const rig = rigOf(h, { containment: containment.check });
        seedAll(rig, { dev: '1.116.0', staging: '1.116.0' });
        const first = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 281 }] });
        const second = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 282 }] });

        const report = ran(await rig.watch.tick());

        expect(report).toMatchObject({ compares: 1, statesRecorded: 1, stoppedBy: failure });
        expect(containment.calls).toHaveLength(2);
        expect(await h.statusOf(first.key)).toBe('ready-on-dev');
        expect(await h.statusOf(second.key)).toBe('fix-merged');
        expect(rig.logs.filter((line) => line.level === 'warn' && line.attributes?.code === failure)).toHaveLength(1);

        const retry = ran(await rig.watch.tick());
        expect(retry.stoppedBy).toBeNull();
        expect(containment.calls.length).toBeGreaterThan(2);
      });
    },
  );
});

describe('release watch closed tickets', () => {
  const CLOSED_WINDOW_MS = 90 * 24 * HOUR_MS;

  test.concurrent(
    'a ticket closed by a production hotfix gets its dev and staging states without moves or comments',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const containment = scriptedContainment(() => CONTAINED);
        const rig = rigOf(h, { containment: containment.check });
        seedAll(rig, { dev: '1.116.0', staging: '1.116.0', production: '1.116.0' });
        const ticket = await h.ticket({ status: 'closed', fixes: [{ prNumber: 401 }] });

        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 3, statesRecorded: 3, moved: 0 });

        expect((await statesOf(h, ticket)).map((state) => [state.environment, state.version])).toEqual([
          ['dev', '1.116.0'],
          ['staging', '1.116.0'],
          ['production', '1.116.0'],
        ]);
        expect(await h.statusOf(ticket.key)).toBe('closed');
        expect(await h.commentsOf(ticket.key)).toEqual([]);
        expect(rig.moves).toEqual([]);
        expect((await h.historyOf(ticket.key, 'environment_state')).map((row) => [row.actorKind, row.to])).toEqual(
          ['dev', 'staging', 'production'].map((environment) => [
            'system',
            { environment, version: '1.116.0', fix: `${RELEASE_REPO}#401` },
          ]),
        );
      });
    },
  );

  test.concurrent('only the environments that are missing a state are asked about', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment(() => CONTAINED);
      const rig = rigOf(h, { containment: containment.check });
      seedAll(rig, { dev: '1.116.0', production: '1.116.0' });
      await h.ticket({ status: 'closed', fixes: [{ prNumber: 411 }] });
      await rig.watch.tick();
      expect(containment.calls).toHaveLength(2);

      h.clock.advance(POLL_MS);
      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 0, statesRecorded: 0 });
      expect(containment.calls).toHaveLength(2);
    });
  });

  test.concurrent(
    'a fix that the environment does not run yet is left alone until it runs a newer version',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ dev: { enabled: false }, staging: { enabled: false } });
        const containment = scriptedContainment((input) => (input.version === '1.116.1' ? CONTAINED : NOT_CONTAINED));
        const rig = rigOf(h, { containment: containment.check });
        rig.versions.set(PRODUCTION_URL, '1.116.0');
        const ticket = await h.ticket({ status: 'closed', fixes: [{ prNumber: 421 }] });

        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 1, statesRecorded: 0 });
        expect(await statesOf(h, ticket)).toEqual([]);
        h.clock.advance(POLL_MS);
        rig.versions.set(PRODUCTION_URL, '1.116.1');
        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 1, statesRecorded: 1 });

        expect((await statesOf(h, ticket)).map((state) => [state.environment, state.version])).toEqual([
          ['production', '1.116.1'],
        ]);
        expect(await h.statusOf(ticket.key)).toBe('closed');
      });
    },
  );

  test.concurrent('a ticket closed more than 90 days ago is ignored, one closed inside the window is not', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment(() => CONTAINED);
      const rig = rigOf(h, { containment: containment.check });
      rig.versions.set(DEV_URL, '1.116.0');
      const stale = await h.ticket({
        status: 'closed',
        fixes: [{ prNumber: 431 }],
        closedAtOffsetMs: -(CLOSED_WINDOW_MS + 1),
      });
      const edge = await h.ticket({
        status: 'closed',
        fixes: [{ prNumber: 432 }],
        closedAtOffsetMs: -CLOSED_WINDOW_MS,
      });
      const fresh = await h.ticket({ status: 'closed', fixes: [{ prNumber: 433 }], closedAtOffsetMs: -HOUR_MS });

      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 2, statesRecorded: 2 });

      expect(containment.calls.map((call) => call.sha)).toEqual([shaOf(432), shaOf(433)]);
      expect(await statesOf(h, stale)).toEqual([]);
      expect(await statesOf(h, edge)).toHaveLength(1);
      expect(await statesOf(h, fresh)).toHaveLength(1);
    });
  });

  test.concurrent('a closed ticket without live fixes or with superseded ones is never asked about', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment(() => CONTAINED);
      const rig = rigOf(h, { containment: containment.check });
      rig.versions.set(DEV_URL, '1.116.0');
      await h.ticket({ status: 'closed' });
      const superseded = await h.ticket({ status: 'closed', fixes: [{ prNumber: 441 }] });
      await supersedeFixes(h.fixDeps, { ticketId: superseded.id, actor: SYSTEM_JOB_ACTOR, reason: 'regression' });

      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 0, statesRecorded: 0 });
      expect(containment.calls).toEqual([]);
    });
  });

  test.concurrent('lifecycle tickets use the budget first and closed tickets share what is left', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment(() => CONTAINED);
      const rig = rigOf(h, { containment: containment.check, options: { maxComparesPerTick: 2 } });
      rig.versions.set(DEV_URL, '1.116.0');
      await h.ticket({ status: 'closed', fixes: [{ prNumber: 451 }] });
      await h.ticket({ status: 'closed', fixes: [{ prNumber: 452 }] });
      await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 453 }] });

      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 2, statesRecorded: 2, moved: 1 });
      expect(containment.calls.map((call) => call.sha)).toEqual([shaOf(453), shaOf(451)]);
      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 1, statesRecorded: 1, moved: 0 });
    });
  });

  test.concurrent('a rate limit while reading closed tickets stops the tick like any other', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const containment = scriptedContainment(() => ({ status: 'rate_limited', retryAfterMs: 30_000 }));
      const rig = rigOf(h, { containment: containment.check });
      rig.versions.set(DEV_URL, '1.116.0');
      await h.ticket({ status: 'closed', fixes: [{ prNumber: 461 }] });

      expect(ran(await rig.watch.tick())).toMatchObject({ compares: 0, stoppedBy: 'rate_limited' });
      expect(containment.calls).toHaveLength(1);
    });
  });
});

describe('release watch lock and failure', () => {
  test.concurrent('a tick that cannot take the advisory lock reads and writes nothing', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const rig = rigOf(h);
      seedAll(rig, { dev: '1.116.0', staging: '1.116.0', production: '1.116.0' });

      const held = await h.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${RELEASE_WATCH_LOCK}))`);
        return rig.watch.tick();
      });

      expect(held).toEqual({ status: 'locked' });
      expect(rig.versions.reads).toEqual([]);
      expect((await envRow(h, 'dev')).lastPolledAt).toBeNull();
      expect(ran(await rig.watch.tick()).polled).toBe(3);
    });
  });

  test.concurrent('concurrent ticks of one watch share the running tick', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const rig = rigOf(h);
      rig.versions.set(DEV_URL, '1.116.0');

      const [first, second] = await Promise.all([rig.watch.tick(), rig.watch.tick()]);

      expect(first).toBe(second);
      expect(rig.versions.reads.map((read) => read.url)).toEqual([DEV_URL, PRODUCTION_URL]);
    });
  });

  test.concurrent('an unexpected failure is one error line with the exception name and no value', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { enabled: false } });
      const rig = rigOf(h, {
        containment: async () => {
          throw new RangeError('secret patient value');
        },
      });
      rig.versions.set(DEV_URL, '1.116.0');
      await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 291 }] });

      expect(await rig.watch.tick()).toEqual({ status: 'failed' });

      expect(rig.logs.filter((line) => line.level === 'error')).toEqual([
        {
          level: 'error',
          msg: 'desk release watch tick failed',
          attributes: { 'error.source': 'release.watch', 'exception.type': 'RangeError' },
        },
      ]);
      expect(JSON.stringify(rig.logs)).not.toContain('secret');
      expect((await envRow(h, 'dev')).lastVersion).toBe('1.116.0');
    });
  });
});

describe('release watch problems that stay local', () => {
  test.concurrent(
    'a version GitHub would not have accepted is recorded and announced on the desk, and queues nothing for GitHub',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const rig = rigOf(h, { containment: scriptedContainment(() => CONTAINED).check });
        rig.versions.set(DEV_URL, '1.116.1234');
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 341 }] });

        expect(ran(await rig.watch.tick())).toMatchObject({ statesRecorded: 1, moved: 1 });

        expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
        expect(rig.logs.filter((line) => line.attributes?.code === 'deployed_comment_dropped')).toEqual([]);
        expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Dev in v1.116.1234 (fix #341).']);
      });
    },
  );

  test.concurrent(
    'a ticket whose rollout cannot be stored is one error line and does not stop the others',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const rig = rigOf(h, { containment: scriptedContainment(() => CONTAINED).check });
        rig.versions.set(DEV_URL, '1.116.0');
        const first = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 351 }] });
        const second = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 352 }] });
        await h.db.execute(
          sql.raw(
            `alter table ticket_environment_states add constraint refuse_first check (fix_id <> '${first.fixIds[0] ?? ''}') not valid`,
          ),
        );

        expect(ran(await rig.watch.tick())).toMatchObject({ statesRecorded: 1, moved: 1 });

        expect(await h.statusOf(first.key)).toBe('fix-merged');
        expect(await h.statusOf(second.key)).toBe('ready-on-dev');
        const errors = rig.logs.filter((line) => line.level === 'error');
        expect(errors).toEqual([
          {
            level: 'error',
            msg: 'desk release rollout could not be recorded for a ticket',
            attributes: {
              'error.source': 'release.watch',
              'exception.type': expect.stringMatching(/Error$/),
              project: 'DESK',
              environment: 'dev',
            },
          },
        ]);
        expect(JSON.stringify(errors)).not.toMatch(/insert|select|refuse_first/i);
      });
    },
  );

  test.concurrent(
    'a poll that cannot be stored is one error line and the other environments are still polled',
    async () => {
      await withRelease(async (h) => {
        await h.configure({
          production: { enabled: false, isClosing: false },
          staging: { isClosing: true, statusKey: null },
        });
        const rig = rigOf(h);
        seedAll(rig, { dev: '1.116.0', staging: '1.116.0' });
        await h.db.execute(
          sql`alter table release_environments add constraint refuse_dev check (key <> 'dev' or last_polled_at is null) not valid`,
        );

        expect(ran(await rig.watch.tick()).polled).toBe(1);

        expect((await envRow(h, 'dev')).lastPolledAt).toBeNull();
        expect((await envRow(h, 'staging')).lastVersion).toBe('1.116.0');
        expect(rig.logs.filter((line) => line.level === 'error')).toEqual([
          {
            level: 'error',
            msg: 'desk release environment poll could not be stored',
            attributes: {
              'error.source': 'release.watch',
              'exception.type': expect.stringMatching(/Error$/),
              project: 'DESK',
              environment: 'dev',
            },
          },
        ]);
      });
    },
  );
});

describe('release watch backports', () => {
  const origin = 301;
  const backportPull = (number: number, from = origin) => ({
    prNumber: number,
    mergeSha: shaOf(number),
    mergedAt: new Date('2026-11-25T07:00:00Z'),
    from,
  });

  async function lifecycleTicket(h: ReleaseHarness, seed: Partial<TicketSeed> = {}) {
    return h.ticket({ status: 'fix-merged', fixes: [{ prNumber: origin }], ...seed });
  }

  test.concurrent('searches again for backports at most once per fix per hour and records the new ones', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { enabled: false }, staging: { enabled: false }, production: { enabled: false } });
      const ticket = await lifecycleTicket(h);
      let answer: BackportSearch = { status: 'ok', data: [] };
      const backports = scriptedBackports(() => answer);
      const rig = rigOf(h, { backports: backports.find });

      expect(ran(await rig.watch.tick()).backportChecks).toBe(0);
      h.clock.advance(HOUR_MS - 1);
      expect(ran(await rig.watch.tick()).backportChecks).toBe(0);
      expect(backports.calls).toEqual([]);

      h.clock.advance(1);
      answer = {
        status: 'ok',
        data: [{ prNumber: 302, mergeSha: shaOf(302), mergedAt: new Date('2026-11-25T08:30:00Z') }],
      };
      expect(ran(await rig.watch.tick())).toMatchObject({ backportChecks: 1, backportsRecorded: 1 });
      expect(backports.calls).toEqual([{ repo: RELEASE_REPO, prNumber: origin, excludedPulls: [origin] }]);
      h.clock.advance(HOUR_MS - 1);
      await rig.watch.tick();
      expect(backports.calls).toHaveLength(1);

      h.clock.advance(1);
      answer = { status: 'ok', data: [] };
      expect(ran(await rig.watch.tick())).toMatchObject({ backportChecks: 1, backportsRecorded: 0 });
      expect(backports.calls[1]).toEqual({ repo: RELEASE_REPO, prNumber: origin, excludedPulls: [origin, 302] });

      const fixes = await h.db.select().from(ticketFixes).orderBy(asc(ticketFixes.prNumber));
      expect(fixes.map((fix) => [fix.prNumber, fix.source, fix.backportOfFixId === ticket.fixIds[0]])).toEqual([
        [301, 'close_commit', false],
        [302, 'backport', true],
      ]);
      expect(fixes[0]?.backportsCheckedAt).toEqual(h.clock.nowDate());
      expect(fixes[1]?.backportsCheckedAt).toBeNull();
    });
  });

  test.concurrent.each(['rate_limited', 'http_error'] as const)(
    'a %s search is not remembered, stops the phase and is retried on the next tick',
    async (failure) => {
      await withRelease(async (h) => {
        await h.configure({ dev: { enabled: false }, staging: { enabled: false }, production: { enabled: false } });
        await lifecycleTicket(h);
        await h.ticket({ status: 'ready-on-dev', fixes: [{ prNumber: 311 }] });
        let answer: BackportSearch =
          failure === 'rate_limited'
            ? { status: 'rate_limited', retryAfterMs: 60_000 }
            : { status: 'http_error', code: 502 };
        const backports = scriptedBackports(() => answer);
        const rig = rigOf(h, { backports: backports.find });
        h.clock.advance(HOUR_MS);

        expect(ran(await rig.watch.tick())).toMatchObject({
          backportChecks: 0,
          backportsRecorded: 0,
          backportStoppedBy: failure,
        });
        expect(backports.calls).toHaveLength(1);

        answer = { status: 'ok', data: [] };
        expect(ran(await rig.watch.tick())).toMatchObject({ backportChecks: 2, backportStoppedBy: null });
        expect(
          rig.logs.filter((line) => line.level === 'warn' && line.msg.startsWith('desk backport search failed')),
        ).toEqual([expect.objectContaining({ attributes: { code: failure } })]);
      });
    },
  );

  test.concurrent('checks a bounded number of fixes per tick, the longest unchecked first', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { enabled: false }, staging: { enabled: false }, production: { enabled: false } });
      for (const number of [321, 322, 323]) await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: number }] });
      const backports = scriptedBackports();
      const rig = rigOf(h, { backports: backports.find, options: { maxBackportChecksPerTick: 2 } });
      h.clock.advance(HOUR_MS);

      expect(ran(await rig.watch.tick()).backportChecks).toBe(2);
      expect(ran(await rig.watch.tick()).backportChecks).toBe(1);
      expect(ran(await rig.watch.tick()).backportChecks).toBe(0);
      expect(backports.calls.map((call) => call.prNumber)).toEqual([321, 322, 323]);
    });
  });

  test.concurrent('ignores fixes of tickets outside the lifecycle, backport fixes and superseded fixes', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { enabled: false }, staging: { enabled: false }, production: { enabled: false } });
      await h.ticket({ status: 'closed', fixes: [{ prNumber: 331 }] });
      await h.ticket({ status: 'in-progress', fixes: [{ prNumber: 332 }] });
      await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 333, source: 'backport' }] });
      const backports = scriptedBackports();
      const rig = rigOf(h, { backports: backports.find });
      h.clock.advance(HOUR_MS);

      expect(ran(await rig.watch.tick()).backportChecks).toBe(0);
      expect(backports.calls).toEqual([]);
    });
  });

  test.concurrent('a backport found later is compared like any other fix', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { enabled: false } });
      const ticket = await lifecycleTicket(h);
      const found = backportPull(302);
      const rig = rigOf(h, {
        backports: scriptedBackports(() => ({
          status: 'ok',
          data: [{ prNumber: found.prNumber, mergeSha: found.mergeSha, mergedAt: found.mergedAt }],
        })).find,
        containment: scriptedContainment((input) => (input.sha === shaOf(302) ? CONTAINED : NOT_CONTAINED)).check,
      });
      rig.versions.set(STAGING_URL, '1.115.3');
      h.clock.advance(HOUR_MS);

      expect(ran(await rig.watch.tick())).toMatchObject({ backportsRecorded: 1, statesRecorded: 1 });

      const states = await statesOf(h, ticket);
      expect(states.map((state) => [state.environment, state.version])).toEqual([['staging', '1.115.3']]);
      expect(await h.commentsOf(ticket.key)).toEqual(['Deployed to Staging in v1.115.3 (fix #302).']);
    });
  });
});

describe('release watch fix sets', () => {
  const linkedPull = (number: number): LinkedPullVerdict => ({
    status: 'required',
    prNumber: number,
    mergeSha: shaOf(number),
    mergedAt: null,
  });
  const NO_FIX_ENVIRONMENTS = { dev: { enabled: false }, staging: { enabled: false }, production: { enabled: false } };

  async function linkMerged(
    h: ReleaseHarness,
    ticket: SeededTicket,
    number: number,
    overrides: { state?: string; repo?: string } = {},
  ): Promise<void> {
    await h.db.insert(ticketLinks).values({
      id: h.auth.ids.generate(),
      ticketId: ticket.id,
      kind: 'pr',
      url: `https://github.com/${overrides.repo ?? RELEASE_REPO}/pull/${number}`,
      number,
      state: overrides.state ?? 'merged',
      createdAt: h.clock.nowDate(),
      createdBy: 'github',
    });
  }

  function scriptedClassifier(answer: (input: Parameters<LinkedPullClassifier>[0]) => LinkedPullVerdict) {
    const calls: Parameters<LinkedPullClassifier>[0][] = [];
    const classify: LinkedPullClassifier = async (input) => {
      calls.push(input);
      return answer(input);
    };
    return { calls, classify };
  }

  async function fixRows(h: ReleaseHarness, ticket: SeededTicket) {
    const rows = await h.db
      .select({
        prNumber: ticketFixes.prNumber,
        source: ticketFixes.source,
        excludedReason: ticketFixes.excludedReason,
        excludedBy: ticketFixes.excludedBy,
      })
      .from(ticketFixes)
      .where(eq(ticketFixes.ticketId, ticket.id))
      .orderBy(asc(ticketFixes.prNumber));
    return rows;
  }

  test.concurrent(
    'a merged pull request linked to a ticket in its lifecycle joins the required set, keeps the environment partial and completes it when it arrives',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const { fake, check, classifier, pulls } = githubRig(h);
        const [first, second] = pulls(2);
        if (first === undefined || second === undefined) throw new Error('two pulls expected');
        fake.setTag('v1.116.0', { contains: [first.mergeCommitSha ?? ''] });
        fake.setTag('v1.116.1', { contains: [first.mergeCommitSha ?? '', second.mergeCommitSha ?? ''] });
        const rig = rigOf(h, { containment: check, linkedPulls: classifier });
        rig.versions.set(DEV_URL, '1.116.0');
        const ticket = await h.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: first.number, mergeSha: first.mergeCommitSha }],
        });
        await linkMerged(h, ticket, second.number);

        expect(ran(await rig.watch.tick())).toMatchObject({
          linkedReads: 1,
          linkedRecorded: 1,
          compares: 2,
          statesRecorded: 1,
          moved: 0,
        });

        expect(await fixRows(h, ticket)).toEqual([
          { prNumber: first.number, source: 'close_commit', excludedReason: null, excludedBy: null },
          { prNumber: second.number, source: 'pr_link', excludedReason: null, excludedBy: null },
        ]);
        expect(await h.statusOf(ticket.key)).toBe('fix-merged');
        expect(await h.commentsOf(ticket.key)).toEqual([]);
        expect((await statesOf(h, ticket)).map((state) => [state.environment, state.version])).toEqual([
          ['dev', '1.116.0'],
        ]);

        rig.versions.set(DEV_URL, '1.116.1');
        h.clock.advance(POLL_MS);
        expect(ran(await rig.watch.tick())).toMatchObject({ linkedReads: 0, statesRecorded: 1, moved: 1 });

        expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
        expect(await h.commentsOf(ticket.key)).toEqual([`Deployed to Dev in v1.116.1 (fix #${second.number}).`]);
      });
    },
  );

  test.concurrent(
    'a linked pull request that is not a fix of its own is recorded once as excluded, with the reason',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const { fake, check, classifier, pulls } = githubRig(h);
        const [primary, wanted] = pulls(2);
        if (primary === undefined || wanted === undefined) throw new Error('two pulls expected');
        const feature = fake.seedPull({ title: 'into a feature branch', files: [], baseRef: 'feature/x' });
        const backport = fake.seedPull({
          title: 'backport',
          files: [],
          body: `Backport of #${primary.number} (url) to release/1.115.x`,
        });
        const open = fake.seedPull({ title: 'still open', files: [], merged: false });
        const rig = rigOf(h, { containment: check, linkedPulls: classifier });
        rig.versions.set(DEV_URL, '1.116.0');
        fake.setTag('v1.116.0', { contains: [] });
        const ticket = await h.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: primary.number, mergeSha: primary.mergeCommitSha }],
        });
        const vanished = 9999;
        for (const number of [wanted.number, feature.number, backport.number, open.number, vanished]) {
          await linkMerged(h, ticket, number);
        }

        expect(ran(await rig.watch.tick())).toMatchObject({ linkedReads: 5, linkedRecorded: 5 });
        expect(ran(await rig.watch.tick())).toMatchObject({ linkedReads: 0, linkedRecorded: 0 });

        expect(await fixRows(h, ticket)).toEqual([
          { prNumber: primary.number, source: 'close_commit', excludedReason: null, excludedBy: null },
          { prNumber: wanted.number, source: 'pr_link', excludedReason: null, excludedBy: null },
          { prNumber: feature.number, source: 'pr_link', excludedReason: 'not_on_main', excludedBy: 'system' },
          { prNumber: backport.number, source: 'pr_link', excludedReason: 'backport', excludedBy: 'system' },
          { prNumber: open.number, source: 'pr_link', excludedReason: 'not_merged', excludedBy: 'system' },
          { prNumber: vanished, source: 'pr_link', excludedReason: 'unreadable', excludedBy: 'system' },
        ]);
        expect(
          (await h.historyOf(ticket.key, 'fix_required')).map((entry) => (entry.to as { reason: string }).reason),
        ).toEqual(['not_on_main', 'backport', 'not_merged', 'unreadable']);
        expect(compareCalls(fake)).toBe(2);
      });
    },
  );

  test.concurrent(
    'only a merged link of a ticket with a live fix of its own, in its lifecycle or recently closed, is read',
    async () => {
      await withRelease(async (h) => {
        await h.configure(NO_FIX_ENVIRONMENTS);
        const wanted = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 501 }] });
        const recent = await h.ticket({ status: 'closed', fixes: [{ prNumber: 502 }], closedAtOffsetMs: -86_400_000 });
        const old = await h.ticket({
          status: 'closed',
          fixes: [{ prNumber: 503 }],
          closedAtOffsetMs: -100 * 86_400_000,
        });
        const noFix = await h.ticket({ status: 'in-progress' });
        const withBackport = await h.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: 505 }, { prNumber: 506, source: 'backport', backportOf: 505 }],
        });
        const openLink = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 507 }] });
        const otherRepo = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 508 }] });
        const superseded = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 509 }] });
        await supersedeFixes(h.fixDeps, { ticketId: superseded.id, actor: SYSTEM_JOB_ACTOR, reason: 'regression' });
        const known = await h.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: 510 }, { prNumber: 511, source: 'pr_link' }],
        });
        await linkMerged(h, wanted, 601);
        await linkMerged(h, recent, 602);
        await linkMerged(h, old, 603);
        await linkMerged(h, noFix, 604);
        await linkMerged(h, withBackport, 605);
        const backportOnly = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 512, source: 'backport' }] });
        await linkMerged(h, backportOnly, 612);
        await linkMerged(h, openLink, 606, { state: 'open' });
        await linkMerged(h, openLink, 607, { state: 'unlinked' });
        await linkMerged(h, otherRepo, 608, { repo: 'acme/other' });
        await linkMerged(h, superseded, 609);
        await linkMerged(h, known, 511);
        const classifier = scriptedClassifier(() => ({ status: 'pending' }));
        const rig = rigOf(h, { linkedPulls: classifier.classify, options: { maxLinkedReadsPerTick: 20 } });

        ran(await rig.watch.tick());

        expect(classifier.calls.map((call) => call.prNumber)).toEqual([601, 602, 605]);
      });
    },
  );

  test.concurrent(
    'reads a bounded number of linked pull requests per tick, and one with no merge commit yet waits an hour',
    async () => {
      await withRelease(async (h) => {
        await h.configure(NO_FIX_ENVIRONMENTS);
        for (const number of [701, 702, 703, 704, 705]) {
          const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: number }] });
          await linkMerged(h, ticket, number + 100);
        }
        const classifier = scriptedClassifier(() => ({ status: 'pending' }));
        const rig = rigOf(h, { linkedPulls: classifier.classify, options: { maxLinkedReadsPerTick: 2 } });

        expect(ran(await rig.watch.tick()).linkedReads).toBe(2);
        expect(ran(await rig.watch.tick()).linkedReads).toBe(2);
        expect(ran(await rig.watch.tick()).linkedReads).toBe(1);
        expect(ran(await rig.watch.tick()).linkedReads).toBe(0);
        expect(classifier.calls.map((call) => call.prNumber)).toEqual([801, 802, 803, 804, 805]);

        h.clock.advance(HOUR_MS);
        expect(ran(await rig.watch.tick()).linkedReads).toBe(2);
        expect(classifier.calls.slice(5).map((call) => call.prNumber)).toEqual([801, 802]);
      });
    },
  );

  test.concurrent.each(['rate_limited', 'http_error'] as const)(
    'a %s answer stops the step, is logged and is retried on the next tick',
    async (failure) => {
      await withRelease(async (h) => {
        await h.configure(NO_FIX_ENVIRONMENTS);
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 711 }] });
        await linkMerged(h, ticket, 811);
        await linkMerged(h, ticket, 812);
        let failing = true;
        const classifier = scriptedClassifier((input) => {
          if (!failing) return linkedPull(input.prNumber);
          return failure === 'rate_limited'
            ? { status: 'rate_limited', retryAfterMs: 60_000 }
            : { status: 'http_error', code: 502 };
        });
        const rig = rigOf(h, { linkedPulls: classifier.classify });

        expect(ran(await rig.watch.tick())).toMatchObject({
          linkedReads: 0,
          linkedRecorded: 0,
          linkedStoppedBy: failure,
        });
        expect(classifier.calls).toHaveLength(1);

        failing = false;
        expect(ran(await rig.watch.tick())).toMatchObject({ linkedReads: 2, linkedRecorded: 2, linkedStoppedBy: null });
        expect((await fixRows(h, ticket)).map((fix) => fix.prNumber)).toEqual([711, 811, 812]);
        expect(
          rig.logs.filter(
            (line) => line.level === 'warn' && line.msg.startsWith('desk linked pull request read failed'),
          ),
        ).toEqual([expect.objectContaining({ attributes: { code: failure } })]);
      });
    },
  );

  test.concurrent('without the lifecycle no linked pull request is read', async () => {
    await withRelease(async (h) => {
      await h.configure(NO_FIX_ENVIRONMENTS);
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 721 }] });
      await linkMerged(h, ticket, 821);
      await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'fix-merged'));
      const classifier = scriptedClassifier(() => ({ status: 'pending' }));
      const rig = rigOf(h, { linkedPulls: classifier.classify });

      expect(ran(await rig.watch.tick()).linkedReads).toBe(0);
      expect(classifier.calls).toEqual([]);
    });
  });

  test.concurrent(
    'one backport pull request found for two sources covers both and completes an environment on its line',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ dev: { enabled: false } });
        const first = 901;
        const second = 902;
        const line = 990;
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: first }, { prNumber: second }] });
        const backports = scriptedBackports(() => ({
          status: 'ok',
          data: [{ prNumber: line, mergeSha: shaOf(line), mergedAt: new Date('2026-11-25T07:00:00Z') }],
        }));
        const rig = rigOf(h, {
          backports: backports.find,
          containment: scriptedContainment((input) => (input.sha === shaOf(line) ? CONTAINED : NOT_CONTAINED)).check,
        });
        rig.versions.set(STAGING_URL, '1.115.3');
        h.clock.advance(HOUR_MS);

        expect(ran(await rig.watch.tick())).toMatchObject({
          backportChecks: 2,
          backportsRecorded: 2,
          statesRecorded: 1,
          moved: 1,
        });

        expect(backports.calls.map((call) => [call.prNumber, call.excludedPulls])).toEqual([
          [first, [first, second]],
          [second, [first, second]],
        ]);
        expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
        expect(await h.commentsOf(ticket.key)).toEqual([`Deployed to Staging in v1.115.3 (fix #${line}).`]);
        h.clock.advance(HOUR_MS);
        ran(await rig.watch.tick());
        expect(backports.calls.slice(2).map((call) => [call.prNumber, call.excludedPulls])).toEqual([
          [first, [first, second, line]],
          [second, [first, second, line]],
        ]);
      });
    },
  );

  test.concurrent(
    'a budget that ends inside a ticket leaves it partial and the next tick finishes it from the cache',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const { fake, check, pulls } = githubRig(h);
        const set = pulls(5);
        fake.setTag('v1.116.0', { contains: set.map((pull) => pull.mergeCommitSha ?? '') });
        const rig = rigOf(h, { containment: check, options: { maxComparesPerTick: 3 } });
        rig.versions.set(DEV_URL, '1.116.0');
        const ticket = await h.ticket({
          status: 'fix-merged',
          fixes: set.map((pull) => ({ prNumber: pull.number, mergeSha: pull.mergeCommitSha })),
        });

        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 3, statesRecorded: 3, moved: 0 });
        expect(await h.statusOf(ticket.key)).toBe('fix-merged');
        expect(await h.commentsOf(ticket.key)).toEqual([]);

        expect(ran(await rig.watch.tick())).toMatchObject({ compares: 2, statesRecorded: 2, moved: 1 });
        expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
        expect(compareCalls(fake)).toBe(5);
        expect(await h.commentsOf(ticket.key)).toHaveLength(1);
      });
    },
  );
});

describe('release watch schedule', () => {
  test.concurrent(
    'the first tick is one interval after start, the next follows a finished tick, stop cancels',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ staging: { enabled: false } });
        const rig = rigOf(h);
        rig.versions.set(DEV_URL, '1.116.0');

        rig.watch.start();
        expect(rig.timer.scheduled.map((entry) => entry.ms)).toEqual([60_000]);
        expect(rig.versions.reads).toEqual([]);

        rig.timer.scheduled[0]?.run();
        await rig.watch.tick();
        expect(rig.versions.reads).toHaveLength(2);
        expect(rig.timer.scheduled.map((entry) => [entry.ms, entry.cancelled])).toEqual([
          [60_000, false],
          [60_000, false],
        ]);

        await rig.watch.stop();
        expect(rig.timer.scheduled[1]?.cancelled).toBe(true);
      });
    },
  );
});

function githubRig(h: ReleaseHarness) {
  const fake: FakeGithubApi = createFakeGithubApi(h.clock);
  const transports = createGithubAppTransports(
    { apiBaseUrl: 'http://fake-github.test', appId: '1', privateKey: fake.privateKeyPem },
    (url, init) => fake.request(url, init),
    h.clock,
  );
  return {
    fake,
    transports,
    check: createContainmentCheck({ db: h.db, clock: h.clock, ids: h.auth.ids, transports }),
    finder: createBackportFinder({ transports, clock: h.clock }),
    classifier: createLinkedPullClassifier({ transports, clock: h.clock }),
    pulls: (count: number): FakeGithubPull[] =>
      Array.from({ length: count }, (_, index) => fake.seedPull({ title: `fix ${index}`, files: [] })),
  };
}

function compareCalls(fake: FakeGithubApi): number {
  return fake.calls.filter((call) => call.path.includes('/compare/')).length;
}

function halfDone(frontend: string, backend: string, code: 'backend_differs' = 'backend_differs'): ReleaseVersionRead {
  return { kind: 'other', code, reported: { frontend, backend } };
}

function confirmed(version: string): ReleaseVersionRead {
  return { kind: 'version', version, reported: { frontend: version, backend: version } };
}

describe('release watch with two projects', () => {
  test.concurrent(
    'a project whose address times out and whose comparisons use up its share does not hold up another',
    async ({ expect }) => {
      await withRelease(async (h) => {
        await h.configure();
        const kiosk = await addKiosk(h);
        const { fake, pulls, check } = githubRig(h);
        fake.setTag('v1.116.0', { contains: [] });
        const kioskRepo = fake.addRepo(KIOSK_REPO);
        const kioskPull = kioskRepo.seedPull({ title: 'kiosk fix', files: [] });
        const kioskSha = kioskPull.mergeCommitSha ?? '';
        kioskRepo.setTag('v2.4.0', { contains: [kioskSha] });
        for (const pull of pulls(5)) {
          await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: pull.number, mergeSha: pull.mergeCommitSha }] });
        }
        const other = await kiosk.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: kioskPull.number, mergeSha: kioskSha }],
        });
        const versions = fakeVersions();
        versions.set(DEV_URL, '1.116.0');
        versions.set(PRODUCTION_URL, { kind: 'unreachable', code: 'timeout' });
        versions.set(kioskUrl('dev'), '2.4.0');
        const timeout = Promise.withResolvers<void>();
        const slow: ReleaseVersionHttp = {
          read: async (input) => {
            if (input.url === PRODUCTION_URL) await timeout.promise;
            return versions.read(input);
          },
        };
        const rig = rigOf(h, { versions: slow, containment: check, options: { maxComparesPerTick: 4 } });

        const running = rig.watch.tick();
        let comparesWhileWaiting = 0;
        try {
          await expect.poll(() => h.statusOf(other.key), { timeout: 30_000 }).toBe('ready-on-dev');
          comparesWhileWaiting = compareCalls(fake);
        } finally {
          timeout.resolve();
        }
        const report = ran(await running);

        expect(comparesWhileWaiting).toBe(1);
        expect(report).toMatchObject({ compares: 4, statesRecorded: 1, moved: 1, stoppedBy: null });
        expect(compareCalls(fake)).toBe(4);
        expect((await envRow(h, 'dev')).lastPollError).toBeNull();
      });
    },
  );

  test.concurrent('a budget smaller than the number of projects goes to each of them in turn', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const kiosk = await addKiosk(h);
      const containment = scriptedContainment(() => NOT_CONTAINED);
      const rig = rigOf(h, { containment: containment.check, options: { maxComparesPerTick: 1 } });
      rig.versions.set(DEV_URL, '1.116.0');
      rig.versions.set(kioskUrl('dev'), '2.4.0');
      await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 301 }] });
      await kiosk.ticket({ status: 'fix-merged', fixes: [{ prNumber: 302 }] });

      for (let tick = 0; tick < 4; tick += 1) expect(ran(await rig.watch.tick()).compares).toBe(1);

      expect(containment.calls.map((call) => call.repo)).toEqual([RELEASE_REPO, KIOSK_REPO, RELEASE_REPO, KIOSK_REPO]);
    });
  });
});

describe('release watch stores what the frontend and the backend reported', () => {
  test.concurrent('whole, half, frontend only and nothing', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { enabled: false } });
      const rig = rigOf(h);
      rig.versions.set(PRODUCTION_URL, '1.127.1');
      const reported = async () => {
        const row = await envRow(h, 'staging');
        return [row.lastVersion, row.lastPollError, row.lastFrontendVersion, row.lastBackendVersion];
      };
      const read = async (answer: ReleaseVersionRead | string) => {
        h.clock.advance(POLL_MS);
        rig.versions.set(STAGING_URL, answer);
        await rig.watch.tick();
        return reported();
      };

      const whole = await read(confirmed('1.128.0'));
      const half = await read(halfDone('1.129.0', '1.128.0'));
      const legacy = await read('1.128.0');
      const down = await read({ kind: 'unreachable', code: 'timeout' });

      expect(whole).toEqual(['1.128.0', null, '1.128.0', '1.128.0']);
      expect(half).toEqual(['1.128.0', 'backend_differs', '1.129.0', '1.128.0']);
      expect(legacy).toEqual(['1.128.0', null, '1.128.0', null]);
      expect(down).toEqual(['1.128.0', 'timeout', null, null]);
    });
  });
});

describe('release watch and tickets the rules keep out of the lifecycle', () => {
  const origin = 341;
  const NO_ENVIRONMENTS = { dev: { enabled: false }, staging: { enabled: false }, production: { enabled: false } };

  async function untrack(h: ReleaseHarness, ticket: SeededTicket): Promise<void> {
    await h.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, ticket.id));
  }

  test.concurrent('asks neither for backports nor for linked pull requests of an untracked ticket', async () => {
    await withRelease(async (h) => {
      await h.configure(NO_ENVIRONMENTS);
      const hidden = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: origin }] });
      const shown = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: origin + 1 }] });
      for (const ticket of [hidden, shown]) {
        await h.db.insert(ticketLinks).values({
          id: h.auth.ids.generate(),
          ticketId: ticket.id,
          kind: 'pr',
          url: `https://github.com/${RELEASE_REPO}/pull/${origin + 10}`,
          number: origin + 10,
          state: 'merged',
          createdAt: h.clock.nowDate(),
          createdBy: 'github',
        });
      }
      await untrack(h, hidden);
      h.clock.advance(HOUR_MS);
      const backports = scriptedBackports();
      const classified: number[] = [];
      const rig = rigOf(h, {
        backports: backports.find,
        linkedPulls: async (input) => {
          classified.push(input.prNumber);
          return { status: 'pending' };
        },
      });

      expect(ran(await rig.watch.tick())).toMatchObject({ backportChecks: 1, linkedReads: 1 });

      expect(backports.calls.map((call) => call.prNumber)).toEqual([origin + 1]);
      expect(classified).toEqual([origin + 10]);
    });
  });

  test.concurrent(
    'a ticket that becomes untracked while its backports are searched records none and keeps its last check time',
    async () => {
      await withRelease(async (h) => {
        await h.configure(NO_ENVIRONMENTS);
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: origin }] });
        const seededAt = h.clock.nowDate();
        h.clock.advance(HOUR_MS);
        const rig = rigOf(h, {
          backports: async () => {
            await untrack(h, ticket);
            return {
              status: 'ok',
              data: [{ prNumber: origin + 1, mergeSha: shaOf(origin + 1), mergedAt: new Date('2026-11-25T08:30:00Z') }],
            };
          },
        });

        expect(ran(await rig.watch.tick())).toMatchObject({ backportChecks: 1, backportsRecorded: 0 });

        const fixes = await h.db.select().from(ticketFixes).where(eq(ticketFixes.ticketId, ticket.id));
        expect(fixes.map((fix) => [fix.prNumber, fix.source, fix.backportsCheckedAt])).toEqual([
          [origin, 'close_commit', seededAt],
        ]);
      });
    },
  );
});

describe('release watch and a switched-off environment', () => {
  test.concurrent('a ticket waits while they are off, and follows the deployment made meanwhile once on', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 1 }] });
      const rig = rigOf(h, {
        containment: async ({ version }) => (version === '1.1.0' ? CONTAINED : NOT_CONTAINED),
      });
      seedAll(rig, { dev: '1.0.0', staging: '1.0.0', production: '1.0.0' });
      await rig.watch.tick();
      const deps = { ...h.fixDeps, access: SYSTEM_ACCESS };
      const current = await projectEnvironments(deps, 'DESK');
      const configured = (current?.environments ?? []).map(inputOf);

      const off = await saveEnvironments(
        deps,
        configured.map((environment) => ({ ...environment, enabled: false })),
      );
      seedAll(rig, { dev: '1.1.0', staging: '1.1.0' });
      h.clock.advance(POLL_MS);
      const whileOff = ran(await rig.watch.tick());

      expect(off).toMatchObject({ status: 'ok', closed: { count: 0 } });
      expect(whileOff).toMatchObject({ polled: 0, statesRecorded: 0, moved: 0 });
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');

      const on = await saveEnvironments(deps, configured);
      h.clock.advance(POLL_MS);
      await rig.watch.tick();

      expect(on).toMatchObject({ status: 'ok', closed: { count: 0 } });
      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');

      seedAll(rig, { production: '1.1.0' });
      h.clock.advance(POLL_MS);
      await rig.watch.tick();

      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect(rig.moves.map((move) => move.to.key)).toEqual(['ready-on-dev', 'ready-on-staging', 'closed']);
    });
  });
});
