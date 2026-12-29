import { projects } from '@desk/database/schemas/projects.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { getProject, updateProject } from '@desk/domain/projects.ts';
import {
  type EnvironmentChangeDeps,
  environmentOfSource,
  listReleaseEnvironments,
  projectEnvironments,
  projectsByEnvironmentStatus,
  type ReleaseEnvironmentInput,
  type ReleaseEnvironmentView,
  replaceReleaseEnvironments,
} from '@desk/domain/release-environments.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { loadWorkflow, lockWorkflowExclusive } from '@desk/domain/workflow.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { defaultProjectId, insertProjects, nextTicketKey } from '@tests/fixtures/projects.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { eq, isNull, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const VERSION_URL = 'https://dev.example.test/api/config';

type Harness = { deps: EnvironmentChangeDeps; actor: string };

async function withEnvironments<T>(run: (harness: Harness) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    await holdRepos(auth.db, ['acme/shop']);
    return await run({
      deps: {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        access: SYSTEM_ACCESS,
        events: createTicketEvents({ onListenerError: () => undefined }),
      },
      actor: 'admin-user',
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function patched(
  environments: readonly ReleaseEnvironmentInput[],
  changes: Record<string, Partial<ReleaseEnvironmentInput>>,
): ReleaseEnvironmentInput[] {
  return environments.map((environment) => ({ ...environment, ...changes[environment.key] }));
}

function viewOf(key: string, changes: Partial<ReleaseEnvironmentView> = {}): ReleaseEnvironmentView {
  return {
    id: `id-${key}`,
    project: 'DESK',
    key,
    name: key,
    position: 0,
    versionUrl: VERSION_URL,
    versionField: 'appVersion',
    repo: 'acme/shop',
    isClosing: false,
    statusKey: null,
    graceMs: 600_000,
    pollIntervalMs: 300_000,
    enabled: true,
    lastPolledAt: null,
    lastPollError: null,
    lastPollMissing: null,
    lastVersion: null,
    lastGoodAt: null,
    runningSince: null,
    ...changes,
  };
}

const PRODUCTION: ReleaseEnvironmentInput = {
  key: 'production',
  name: 'Production',
  versionUrl: null,
  versionField: 'appVersion',
  repo: 'acme/kiosk',
  isClosing: true,
  statusKey: null,
  graceMs: 0,
  pollIntervalMs: 60_000,
  enabled: false,
};

const QA: ReleaseEnvironmentInput = {
  key: 'qa',
  name: 'QA',
  versionUrl: 'https://qa.example.test/api/config',
  versionField: 'appVersion',
  repo: 'acme/shop',
  isClosing: false,
  statusKey: null,
  graceMs: 0,
  pollIntervalMs: 60_000,
  enabled: false,
};

describe('listReleaseEnvironments', () => {
  test.concurrent(
    'lists the seeded environments in rollout order, disabled, without a version URL or a repository',
    async () => {
      await withEnvironments(async ({ deps }) => {
        const listed = await listReleaseEnvironments(deps);

        expect(listed.map((environment) => [environment.key, environment.position, environment.isClosing])).toEqual([
          ['dev', 0, false],
          ['staging', 1, false],
          ['production', 2, true],
        ]);
        expect(listed[0]).toEqual({
          id: expect.any(String),
          project: 'DESK',
          key: 'dev',
          name: 'Dev',
          position: 0,
          versionUrl: null,
          versionField: 'appVersion',
          repo: '',
          isClosing: false,
          statusKey: 'ready-on-dev',
          graceMs: 600_000,
          pollIntervalMs: 300_000,
          enabled: false,
          lastPolledAt: null,
          lastPollError: null,
          lastPollMissing: null,
          lastVersion: null,
          lastGoodAt: null,
          runningSince: null,
        });
      });
    },
  );
});

describe('replaceReleaseEnvironments validation', () => {
  test.concurrent('names the first rule a list breaks and stores nothing', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const before = await listReleaseEnvironments(deps);
      const seeded = before.map(inputOf);
      const live = { versionUrl: VERSION_URL, enabled: true, repo: 'acme/shop' };
      const refuse = async (environments: readonly ReleaseEnvironmentInput[]) =>
        saveEnvironments(deps, environments, { actor });

      const results = {
        invalidKey: await refuse(patched(seeded, { dev: { key: 'Bad Key' } })),
        longKey: await refuse(patched(seeded, { dev: { key: `a${'b'.repeat(64)}` } })),
        duplicateKey: await refuse([...seeded, { ...QA, key: 'dev' }]),
        urlNotParsable: await refuse(patched(seeded, { dev: { versionUrl: 'not a url' } })),
        urlNotHttp: await refuse(patched(seeded, { dev: { versionUrl: 'ftp://dev.example.test/version' } })),
        urlWithCredentials: await refuse(
          patched(seeded, { dev: { versionUrl: 'https://user:secret@dev.example.test/' } }),
        ),
        enabledWithoutUrl: await refuse(patched(seeded, { dev: { enabled: true } })),
        invalidRepo: await refuse(patched(seeded, { dev: { repo: 'shop' } })),
        graceNegative: await refuse(patched(seeded, { dev: { graceMs: -1 } })),
        graceAboveDay: await refuse(patched(seeded, { dev: { graceMs: 86_400_001 } })),
        graceFractional: await refuse(patched(seeded, { dev: { graceMs: 1.5 } })),
        intervalBelowMinute: await refuse(patched(seeded, { dev: { pollIntervalMs: 59_999 } })),
        intervalAboveDay: await refuse(patched(seeded, { dev: { pollIntervalMs: 86_400_001 } })),
        twoClosing: await refuse(patched(seeded, { dev: { isClosing: true } })),
        enabledWithoutClosing: await refuse(patched(seeded, { dev: live, production: { isClosing: false } })),
        closingNotEnabled: await refuse(patched(seeded, { dev: live })),
        closingWithStatus: await refuse(patched(seeded, { production: { statusKey: 'ready-on-dev' } })),
        unknownStatus: await refuse(patched(seeded, { dev: { statusKey: 'nowhere' } })),
        statusWithoutTheDeployedRole: await refuse(patched(seeded, { dev: { statusKey: 'fix-merged' } })),
        repoOfNoProject: await refuse(
          patched(seeded, { dev: { repo: 'acme/kiosk' }, staging: { repo: 'ACME/Kiosk' } }),
        ),
      };

      expect(results).toEqual({
        invalidKey: { status: 'invalid', reason: 'invalid_key' },
        longKey: { status: 'invalid', reason: 'invalid_key' },
        duplicateKey: { status: 'invalid', reason: 'duplicate_key' },
        urlNotParsable: { status: 'invalid', reason: 'invalid_url' },
        urlNotHttp: { status: 'invalid', reason: 'invalid_url' },
        urlWithCredentials: { status: 'invalid', reason: 'invalid_url' },
        enabledWithoutUrl: { status: 'invalid', reason: 'enabled_without_url' },
        invalidRepo: { status: 'invalid', reason: 'invalid_repo' },
        graceNegative: { status: 'invalid', reason: 'invalid_grace' },
        graceAboveDay: { status: 'invalid', reason: 'invalid_grace' },
        graceFractional: { status: 'invalid', reason: 'invalid_grace' },
        intervalBelowMinute: { status: 'invalid', reason: 'invalid_interval' },
        intervalAboveDay: { status: 'invalid', reason: 'invalid_interval' },
        twoClosing: { status: 'invalid', reason: 'closing_count' },
        enabledWithoutClosing: { status: 'invalid', reason: 'closing_count' },
        closingNotEnabled: { status: 'invalid', reason: 'closing_count' },
        closingWithStatus: { status: 'invalid', reason: 'closing_has_status' },
        unknownStatus: { status: 'invalid', reason: 'status_not_deployed' },
        statusWithoutTheDeployedRole: { status: 'invalid', reason: 'status_not_deployed' },
        repoOfNoProject: { status: 'repo_not_in_project', repos: ['acme/kiosk', 'ACME/Kiosk'] },
      });
      expect(await listReleaseEnvironments(deps)).toEqual(before);
    });
  });

  test.concurrent('seeds no repository, and only a disabled environment may stay without one', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const before = await listReleaseEnvironments(deps);
      const seeded = before.map(inputOf);
      const live = { versionUrl: VERSION_URL, enabled: true };
      const replace = async (environments: readonly ReleaseEnvironmentInput[]) =>
        saveEnvironments(deps, environments, { actor });

      expect(before.map(({ repo, enabled }) => ({ repo, enabled }))).toEqual([
        { repo: '', enabled: false },
        { repo: '', enabled: false },
        { repo: '', enabled: false },
      ]);
      expect(await replace(patched(seeded, { production: live }))).toEqual({
        status: 'invalid',
        reason: 'invalid_repo',
      });
      expect(await replace(patched(seeded, { production: { ...live, repo: 'acme/shop' } }))).toMatchObject({
        status: 'ok',
      });
    });
  });

  test.concurrent('accepts the range edges, an empty list and a closing environment among disabled ones', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const seeded = (await listReleaseEnvironments(deps)).map(inputOf);

      const edges = await saveEnvironments(
        deps,
        patched(seeded, {
          dev: { graceMs: 0, pollIntervalMs: 60_000 },
          staging: { graceMs: 86_400_000, pollIntervalMs: 86_400_000 },
        }),
        { actor },
      );
      const noClosing = await saveEnvironments(deps, patched(seeded, { production: { isClosing: false } }), { actor });
      const empty = await saveEnvironments(deps, [], { actor });

      expect(edges.status).toBe('ok');
      expect(noClosing.status).toBe('ok');
      expect(empty).toEqual({ status: 'ok', revision: 4, environments: [], closed: { count: 0, tickets: [] } });
      expect(await listReleaseEnvironments(deps)).toEqual([]);
    });
  });
});

describe('replaceReleaseEnvironments writes', () => {
  test.concurrent('upserts by key, takes positions from the order and keeps the poll state', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const seeded = await listReleaseEnvironments(deps);
      const polledAt = deps.clock.nowDate();
      await deps.db
        .update(releaseEnvironments)
        .set({ lastPolledAt: polledAt, lastPollError: 'http_503', lastVersion: '1.2.3' })
        .where(eq(releaseEnvironments.key, 'staging'));
      const [dev, staging, production] = seeded.map(inputOf);
      if (dev === undefined || staging === undefined || production === undefined) throw new Error('seed is empty');

      const result = await saveEnvironments(
        deps,
        [
          {
            ...production,
            repo: 'acme/shop',
            enabled: true,
            versionUrl: 'https://app.example.test/api/config',
            name: 'Live',
          },
          { ...staging, graceMs: 120_000 },
          QA,
          { ...dev, repo: 'acme/shop', versionUrl: VERSION_URL, enabled: true, pollIntervalMs: 60_000 },
        ],
        { actor },
      );

      if (result.status !== 'ok') throw new Error(result.status);
      expect(result.environments.map((environment) => [environment.key, environment.position])).toEqual([
        ['production', 0],
        ['staging', 1],
        ['qa', 2],
        ['dev', 3],
      ]);
      expect(result.environments).toEqual(await listReleaseEnvironments(deps));
      const byKey = new Map(result.environments.map((environment) => [environment.key, environment]));
      expect(byKey.get('production')).toMatchObject({
        id: seeded[2]?.id,
        name: 'Live',
        enabled: true,
        versionUrl: 'https://app.example.test/api/config',
        isClosing: true,
      });
      expect(byKey.get('staging')).toMatchObject({
        id: seeded[1]?.id,
        graceMs: 120_000,
        lastPolledAt: deps.clock.fromDate(polledAt).toString(),
        lastPollError: 'http_503',
        lastVersion: '1.2.3',
      });
      expect(byKey.get('qa')).toMatchObject({ ...QA, id: expect.any(String), lastPolledAt: null });
      const rows = await deps.db.select().from(releaseEnvironments);
      const audit = (key: string) => {
        const row = rows.find((candidate) => candidate.key === key);
        return [row?.createdBy, row?.updatedBy];
      };
      expect(audit('qa')).toEqual([actor, null]);
      expect(audit('staging')).toEqual(['system', actor]);
    });
  });

  test.concurrent('moves the closing flag to another environment in one replace', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const seeded = (await listReleaseEnvironments(deps)).map(inputOf);

      const result = await saveEnvironments(
        deps,
        patched(seeded, { production: { isClosing: false }, staging: { isClosing: true, statusKey: null } }),
        { actor },
      );

      if (result.status !== 'ok') throw new Error(result.status);
      expect(result.environments.filter((environment) => environment.isClosing).map((e) => e.key)).toEqual(['staging']);
    });
  });

  test.concurrent('an environment left out is soft-deleted, and its key brings the same row back', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const seeded = await listReleaseEnvironments(deps);
      const production = seeded.find((environment) => environment.key === 'production');
      const withoutProduction = seeded.filter((environment) => environment.key !== 'production').map(inputOf);
      if (production === undefined) throw new Error('seed is incomplete');

      const removed = await saveEnvironments(deps, withoutProduction, { actor });
      const [row] = await deps.db.select().from(releaseEnvironments).where(eq(releaseEnvironments.id, production.id));
      const revived = await saveEnvironments(deps, seeded.map(inputOf), { actor });

      if (removed.status !== 'ok' || revived.status !== 'ok') throw new Error('replace failed');
      expect(removed.environments.map((environment) => environment.key)).toEqual(['dev', 'staging']);
      expect(row?.deletedAt).toBeInstanceOf(Date);
      expect(row?.deletedBy).toBe(actor);
      expect(revived.environments.map((environment) => [environment.key, environment.id])).toEqual(
        seeded.map((environment) => [environment.key, environment.id]),
      );
      const [after] = await deps.db.select().from(releaseEnvironments).where(eq(releaseEnvironments.id, production.id));
      expect(after?.deletedAt).toBeNull();
    });
  });
});

describe('replaceReleaseEnvironments in use', () => {
  test.concurrent('removes an environment that points to a status and leaves the status alone', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const before = await listReleaseEnvironments(deps);
      const production = before.map(inputOf).filter((environment) => environment.key === 'production');
      const statusesBefore = await loadWorkflow(deps.db);

      const result = await saveEnvironments(deps, production, { actor });

      expect(result).toMatchObject({ status: 'ok', environments: [{ key: 'production' }] });
      expect(await loadWorkflow(deps.db)).toEqual(statusesBefore);
    });
  });

  test.concurrent('refuses to remove an environment a ticket has a recorded state on', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const seeded = await listReleaseEnvironments(deps);
      const production = seeded.find((environment) => environment.key === 'production');
      const backlog = (await loadWorkflow(deps.db)).statuses.find((status) => status.key === 'backlog');
      if (production === undefined || backlog === undefined) throw new Error('seed is incomplete');
      const now = deps.clock.nowDate();
      const ticketId = deps.ids.generate();
      const fixId = deps.ids.generate();
      const stateId = deps.ids.generate();
      const projectId = await defaultProjectId(deps.db);
      await deps.db.insert(tickets).values({
        id: ticketId,
        title: 'Fixed once',
        ...(await nextTicketKey(deps.db, projectId)),
        projectId,
        statusId: backlog.id,
        statusSince: now,
        source: 'desk',
        createdAt: now,
        createdBy: 'system',
      });
      await deps.db.insert(ticketFixes).values({
        id: fixId,
        ticketId,
        repo: 'acme/shop',
        prNumber: 7,
        source: 'manual',
        createdAt: now,
        createdBy: 'system',
      });
      await deps.db.insert(ticketEnvironmentStates).values({
        id: stateId,
        ticketId,
        releaseEnvironmentId: production.id,
        fixId,
        version: '1.0.0',
        deployedAt: now,
        createdAt: now,
        createdBy: 'system',
      });
      const withoutProduction = seeded.filter((environment) => environment.key !== 'production').map(inputOf);

      const refused = await saveEnvironments(deps, withoutProduction, { actor });
      await deps.db
        .update(ticketEnvironmentStates)
        .set({ deletedAt: now, deletedBy: 'system' })
        .where(eq(ticketEnvironmentStates.id, stateId));
      const allowed = await saveEnvironments(deps, withoutProduction, { actor });

      expect(refused).toMatchObject({ status: 'environment_in_use', keys: ['production'], count: 1 });
      expect(allowed.status).toBe('ok');
      const live = await deps.db
        .select({ key: releaseEnvironments.key })
        .from(releaseEnvironments)
        .where(isNull(releaseEnvironments.deletedAt));
      expect(live.map((row) => row.key).sort()).toEqual(['dev', 'staging']);
    });
  });
});

describe('the workflow lock', () => {
  test.concurrent('a replace waits for the holder of the exclusive workflow lock', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const seeded = (await listReleaseEnvironments(deps)).map(inputOf);
      const current = await projectEnvironments(deps, 'DESK');
      if (current === null) throw new Error('no default project');
      let holding: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => {
        holding = resolve;
      });
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = deps.db.transaction(async (tx) => {
        await lockWorkflowExclusive(tx);
        holding();
        await released;
      });
      await locked;
      let settled = false;

      const pending = replaceReleaseEnvironments(deps, {
        project: 'DESK',
        revision: current.revision,
        environments: seeded,
        actor,
        closeTickets: false,
      }).then((result) => {
        settled = true;
        return result;
      });
      await expect
        .poll(async () => {
          const [row] = await deps.db.execute<{ waiting: number }>(
            sql`SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          );
          return row?.waiting;
        })
        .toBe(1);
      const settledWhileHeld = settled;
      release();
      await holder;

      expect(settledWhileHeld).toBe(false);
      expect((await pending).status).toBe('ok');
    });
  });
});

describe('replaceReleaseEnvironments per project', () => {
  test.concurrent('refuses an unknown project and a stale revision, and raises the revision it saves', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const current = await projectEnvironments(deps, 'DESK');
      if (current === null) throw new Error('no default project');
      const environments = current.environments.map(inputOf);
      const save = (project: string, revision: number) =>
        replaceReleaseEnvironments(deps, { project, revision, environments, actor, closeTickets: false });

      const unknown = await save('NOPE', current.revision);
      const saved = await save('DESK', current.revision);
      const stale = await save('DESK', current.revision);
      const [row] = await deps.db.select().from(projects).where(eq(projects.key, 'DESK'));

      expect(unknown).toEqual({ status: 'project_not_found' });
      expect(saved).toMatchObject({ status: 'ok', revision: current.revision + 1 });
      expect(stale).toMatchObject({
        status: 'project_changed',
        project: { key: 'DESK', revision: current.revision + 1 },
        changedBy: null,
        changedAt: row?.updatedAt == null ? null : deps.clock.fromDate(row.updatedAt).toString(),
      });
      expect([row?.revision, row?.updatedBy]).toEqual([current.revision + 1, actor]);
      expect(await projectEnvironments(deps, 'NOPE')).toBeNull();
    });
  });

  test.concurrent('gives a new project none, and keeps keys and the closing flag per project', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      await insertProjects(deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: ['acme/kiosk'] }]);
      const before = await listReleaseEnvironments(deps);
      const empty = await projectEnvironments(deps, 'KIOSK');

      const saved = await saveEnvironments(
        deps,
        before.map((view) => ({ ...inputOf(view), repo: 'acme/kiosk' })),
        { project: 'KIOSK', actor },
      );
      const foreignRepo = await saveEnvironments(deps, before.map(inputOf).slice(0, 1).concat(QA), {
        project: 'KIOSK',
        actor,
      });
      const all = await listReleaseEnvironments(deps);

      expect(empty).toEqual({ revision: 1, environments: [] });
      expect(saved.status).toBe('ok');
      expect(foreignRepo).toEqual({ status: 'repo_not_in_project', repos: ['acme/shop'] });
      expect(all.map((view) => [view.project, view.key, view.repo, view.statusKey])).toEqual([
        ['DESK', 'dev', '', 'ready-on-dev'],
        ['DESK', 'staging', '', 'ready-on-staging'],
        ['DESK', 'production', '', null],
        ['KIOSK', 'dev', 'acme/kiosk', 'ready-on-dev'],
        ['KIOSK', 'staging', 'acme/kiosk', 'ready-on-staging'],
        ['KIOSK', 'production', 'acme/kiosk', null],
      ]);
      expect(new Set(all.map((view) => view.id)).size).toBe(6);
      expect((await projectEnvironments(deps, 'DESK'))?.environments).toEqual(before);
      expect((await projectEnvironments(deps, 'DESK'))?.revision).toBe(1);
    });
  });

  test.concurrent('lets several environments point to one status', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const seeded = (await listReleaseEnvironments(deps)).map(inputOf);

      const result = await saveEnvironments(deps, patched(seeded, { staging: { statusKey: 'ready-on-dev' } }), {
        actor,
      });

      if (result.status !== 'ok') throw new Error(result.status);
      expect(result.environments.map((environment) => environment.statusKey)).toEqual([
        'ready-on-dev',
        'ready-on-dev',
        null,
      ]);
    });
  });
});

describe('a repository an environment uses', () => {
  test.concurrent('cannot leave its project until no environment of that project names it', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      const admin = { kind: 'user' as const, userId: actor, via: 'api' as const, canForce: true };
      const seeded = (await listReleaseEnvironments(deps)).map(inputOf);
      await saveEnvironments(
        deps,
        patched(seeded, { staging: { repo: 'ACME/Shop' }, production: { repo: 'acme/shop' } }),
        { actor },
      );
      const project = await getProject(deps, 'DESK');
      if (project === null) throw new Error('no project DESK');

      const refused = await updateProject(
        { ...deps, log: silentLog },
        { key: 'DESK', revision: project.revision, repos: [] },
        admin,
      );
      await saveEnvironments(deps, seeded, { actor });
      const cleared = await getProject(deps, 'DESK');
      const removed = await updateProject(
        { ...deps, log: silentLog },
        { key: 'DESK', revision: cleared?.revision ?? 0, repos: [] },
        admin,
      );

      expect(refused).toEqual({
        status: 'repo_in_use',
        conflicts: [
          { value: 'acme/shop', key: 'staging' },
          { value: 'acme/shop', key: 'production' },
        ],
      });
      expect(removed).toMatchObject({ status: 'updated', project: { repos: [] } });
    });
  });
});

describe('environmentOfSource', () => {
  const environments = [
    viewOf('dev'),
    viewOf('staging', { enabled: false }),
    viewOf('production', { isClosing: true }),
  ];

  test.concurrent('returns the enabled environment whose key the error source names', () => {
    expect(environmentOfSource(environments, 'dev')?.key).toBe('dev');
    expect(environmentOfSource(environments, 'production')?.key).toBe('production');
  });

  test.concurrent('a disabled environment and a name the project does not define map to nothing', () => {
    expect(environmentOfSource(environments, 'staging')).toBeNull();
    expect(environmentOfSource(environments, 'e2e')).toBeNull();
  });
});

describe('projectsByEnvironmentStatus', () => {
  test.concurrent('names the projects whose environments lead to a status, only those the person sees', async () => {
    await withEnvironments(async ({ deps, actor }) => {
      await insertProjects(deps, [{ key: 'SHOP', name: 'shop', isDefault: false, repos: ['acme/kiosk'] }]);
      const ids = new Map((await loadWorkflow(deps.db)).statuses.map((status) => [status.key, status.id]));
      const named = async (access = deps.access) => {
        const found = await projectsByEnvironmentStatus({ db: deps.db, access });
        return [...ids].flatMap(([key, id]) => (found.has(id) ? [[key, found.get(id)] as const] : []));
      };
      expect(await named()).toEqual([
        ['ready-on-dev', ['DESK']],
        ['ready-on-staging', ['DESK']],
      ]);

      const saved = await saveEnvironments(
        deps,
        [{ ...QA, repo: 'acme/kiosk', statusKey: 'ready-on-staging' }, PRODUCTION],
        {
          project: 'SHOP',
          actor,
        },
      );
      expect(saved.status).toBe('ok');
      const [shop] = await deps.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'SHOP'));
      if (shop === undefined) throw new Error('no SHOP project');

      expect(await named()).toEqual([
        ['ready-on-dev', ['DESK']],
        ['ready-on-staging', ['DESK', 'SHOP']],
      ]);
      expect(await named({ kind: 'projects', projectIds: new Set([shop.id]) })).toEqual([
        ['ready-on-staging', ['SHOP']],
      ]);
    });
  });
});
