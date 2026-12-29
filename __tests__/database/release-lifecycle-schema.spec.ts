import { environmentVersions } from '@desk/database/schemas/environment-versions.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { releaseContainmentCache } from '@desk/database/schemas/release-containment-cache.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import {
  type WorkflowCategory,
  type WorkflowLifecycleRole,
  workflowStatuses,
} from '@desk/database/schemas/workflow-statuses.ts';
import { type DeskDb, deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { createScope, type Lite, preset } from '@pumped-fn/lite';
import { defaultProjectId, insertProjects, nextTicketKey } from '@tests/fixtures/projects.ts';
import { createTestDatabase } from '@tests/foundation.ts';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Fixtures = {
  db: DeskDb;
  id(): string;
  now: Date;
};

const ACTIVE: WorkflowCategory = 'active';

async function resolveFixtures(scope: Lite.Scope): Promise<Fixtures> {
  const db = await scope.resolve(deskDb);
  const ids = await scope.resolve(idUtility);
  const clock = await scope.resolve(dateUtility);
  return { db, id: () => ids.generate(), now: clock.nowDate() };
}

type EnvironmentSeed = { isClosing?: boolean; projectId?: string; statusId?: string };

async function insertEnvironment(fixtures: Fixtures, key: string, seed: EnvironmentSeed = {}): Promise<string> {
  const { db, id, now } = fixtures;
  const [row] = await db
    .insert(releaseEnvironments)
    .values({
      id: id(),
      projectId: seed.projectId ?? (await defaultProjectId(db)),
      key,
      name: key,
      position: 10,
      versionField: 'appVersion',
      repo: 'acme/shop',
      graceMs: 600_000,
      pollIntervalMs: 300_000,
      isClosing: seed.isClosing ?? false,
      statusId: seed.statusId ?? null,
      createdAt: now,
      createdBy: 'admin',
    })
    .returning({ id: releaseEnvironments.id });
  return row?.id ?? '';
}

async function statusId({ db }: Fixtures, key: string): Promise<string> {
  const [row] = await db
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(and(eq(workflowStatuses.key, key), isNull(workflowStatuses.deletedAt)));
  return row?.id ?? '';
}

async function environmentId({ db }: Fixtures, key: string): Promise<string> {
  const [row] = await db
    .select({ id: releaseEnvironments.id })
    .from(releaseEnvironments)
    .where(and(eq(releaseEnvironments.key, key), isNull(releaseEnvironments.deletedAt)));
  return row?.id ?? '';
}

function insertStatus({ db, id, now }: Fixtures, key: string, lifecycleRole: WorkflowLifecycleRole | null) {
  return db.insert(workflowStatuses).values({
    id: id(),
    key,
    name: key,
    position: 20,
    category: ACTIVE,
    color: '#000000',
    lifecycleRole,
    createdAt: now,
    createdBy: 'admin',
  });
}

async function insertTicket({ db, id, now }: Fixtures): Promise<string> {
  const [backlog] = await db
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(eq(workflowStatuses.key, 'backlog'));
  const projectId = await defaultProjectId(db);
  const [row] = await db
    .insert(tickets)
    .values({
      id: id(),
      title: 'probe',
      ...(await nextTicketKey(db, projectId)),
      projectId,
      statusId: backlog?.id ?? '',
      statusSince: now,
      source: 'desk',
      createdAt: now,
      createdBy: 'system',
    })
    .returning({ id: tickets.id });
  return row?.id ?? '';
}

function violates(code: string, constraint: string) {
  return { cause: { code, constraint_name: constraint } };
}

describe('release environment constraints', () => {
  test.concurrent('a closing environment points to no status, and an environment needs its project', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const fixtures = await resolveFixtures(scope);
      const onDev = await statusId(fixtures, 'ready-on-dev');
      await fixtures.db.update(releaseEnvironments).set({ isClosing: false });

      await expect(insertEnvironment(fixtures, 'live', { isClosing: true, statusId: onDev })).rejects.toMatchObject(
        violates('23514', 'release_environments_closing_has_no_status'),
      );
      await expect(insertEnvironment(fixtures, 'qa', { statusId: 'missing' })).rejects.toMatchObject(
        violates('23503', 'release_environments_status_fk'),
      );
      await expect(insertEnvironment(fixtures, 'qa', { projectId: 'missing' })).rejects.toMatchObject(
        violates('23503', 'release_environments_project_fk'),
      );
      await insertEnvironment(fixtures, 'qa', { statusId: onDev });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent(
    'refuses a second live fix_merged status, and per project a second closing environment and a duplicate live key',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const fixtures = await resolveFixtures(scope);
        const clock = await scope.resolve(dateUtility);
        const ids = await scope.resolve(idUtility);
        await insertProjects({ db: fixtures.db, clock, ids }, [
          { key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] },
        ]);
        const [kiosk] = await fixtures.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'KIOSK'));
        const projectId = kiosk?.id ?? '';

        await expect(insertStatus(fixtures, 'second-fix-merged', 'fix_merged')).rejects.toMatchObject(
          violates('23505', 'workflow_statuses_single_fix_merged_key'),
        );
        await expect(insertEnvironment(fixtures, 'second-closing', { isClosing: true })).rejects.toMatchObject(
          violates('23505', 'release_environments_single_closing_key'),
        );
        await expect(insertEnvironment(fixtures, 'staging')).rejects.toMatchObject(
          violates('23505', 'release_environments_live_project_key_key'),
        );
        await insertEnvironment(fixtures, 'staging', { projectId });
        await insertEnvironment(fixtures, 'production', { projectId, isClosing: true });
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent('a soft-deleted holder frees its slot', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const fixtures = await resolveFixtures(scope);
      const { db, now } = fixtures;
      const gone = { deletedAt: now, deletedBy: 'admin' };
      await db.update(workflowStatuses).set(gone).where(eq(workflowStatuses.key, 'fix-merged'));
      await db.update(releaseEnvironments).set(gone).where(eq(releaseEnvironments.key, 'production'));
      await db.update(releaseEnvironments).set(gone).where(eq(releaseEnvironments.key, 'staging'));

      await insertStatus(fixtures, 'fix-merged-again', 'fix_merged');
      await insertEnvironment(fixtures, 'production-again', { isClosing: true });
      await insertEnvironment(fixtures, 'staging');

      const liveMerged = await db
        .select({ key: workflowStatuses.key })
        .from(workflowStatuses)
        .where(and(eq(workflowStatuses.lifecycleRole, 'fix_merged'), isNull(workflowStatuses.deletedAt)));
      const liveClosing = await db
        .select({ key: releaseEnvironments.key })
        .from(releaseEnvironments)
        .where(and(eq(releaseEnvironments.isClosing, true), isNull(releaseEnvironments.deletedAt)));
      const liveStaging = await db
        .select({ key: releaseEnvironments.key })
        .from(releaseEnvironments)
        .where(and(eq(releaseEnvironments.key, 'staging'), isNull(releaseEnvironments.deletedAt)));
      expect({ liveMerged, liveClosing, liveStaging }).toEqual({
        liveMerged: [{ key: 'fix-merged-again' }],
        liveClosing: [{ key: 'production-again' }],
        liveStaging: [{ key: 'staging' }],
      });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });
});

describe('release lifecycle tables', () => {
  test.concurrent(
    'keeps one fix per ticket, repository and pull request and links a backport to its origin',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const fixtures = await resolveFixtures(scope);
        const { db, id, now } = fixtures;
        const ticketId = await insertTicket(fixtures);
        const fix = async (values: Partial<typeof ticketFixes.$inferInsert>) => {
          const [row] = await db
            .insert(ticketFixes)
            .values({
              id: id(),
              ticketId,
              repo: 'acme/shop',
              prNumber: 100,
              mergeSha: 'a1b2c3',
              mergedAt: now,
              source: 'close_commit',
              createdAt: now,
              createdBy: 'system',
              ...values,
            })
            .returning({ id: ticketFixes.id });
          return row?.id ?? '';
        };

        const origin = await fix({});

        await expect(fix({ source: 'manual' })).rejects.toMatchObject(
          violates('23505', 'ticket_fixes_ticket_repo_pr_key'),
        );
        const backport = await fix({ prNumber: 101, source: 'backport', backportOfFixId: origin });
        const otherRepo = await fix({ repo: 'acme/kiosk' });
        await expect(fix({ prNumber: 102, backportOfFixId: 'missing' })).rejects.toMatchObject(
          violates('23503', 'ticket_fixes_backport_of_fix_id_ticket_fixes_id_fk'),
        );
        const stored = await db
          .select({
            id: ticketFixes.id,
            source: ticketFixes.source,
            backportOfFixId: ticketFixes.backportOfFixId,
            supersededAt: ticketFixes.supersededAt,
          })
          .from(ticketFixes)
          .where(eq(ticketFixes.ticketId, ticketId))
          .orderBy(asc(ticketFixes.id));
        expect(stored.map((row) => row.id)).toEqual([origin, backport, otherRepo].sort());
        expect(stored.find((row) => row.id === backport)).toEqual({
          id: backport,
          source: 'backport',
          backportOfFixId: origin,
          supersededAt: null,
        });
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent(
    'keeps one environment state per ticket, environment and fix, one version per environment and one verdict per commit and release',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const fixtures = await resolveFixtures(scope);
        const { db, id, now } = fixtures;
        const ticketId = await insertTicket(fixtures);
        const dev = await environmentId(fixtures, 'dev');
        const [fix] = await db
          .insert(ticketFixes)
          .values({
            id: id(),
            ticketId,
            repo: 'acme/shop',
            prNumber: 100,
            source: 'close_commit',
            createdAt: now,
            createdBy: 'system',
          })
          .returning({ id: ticketFixes.id });
        const audit = { createdAt: now, createdBy: 'system' };
        const state = () =>
          db.insert(ticketEnvironmentStates).values({
            id: id(),
            ticketId,
            releaseEnvironmentId: dev,
            fixId: fix?.id ?? '',
            version: '1.116.0',
            deployedAt: now,
            ...audit,
          });
        const version = () =>
          db.insert(environmentVersions).values({
            id: id(),
            releaseEnvironmentId: dev,
            version: '1.116.0',
            firstSeenAt: now,
            lastSeenAt: now,
            ...audit,
          });
        const verdict = () =>
          db.insert(releaseContainmentCache).values({
            id: id(),
            repo: 'acme/shop',
            sha: 'a1b2c3',
            version: '1.116.0',
            contained: true,
            checkedAt: now,
            ...audit,
          });

        await state();
        await version();
        await verdict();

        await expect(state()).rejects.toMatchObject(violates('23505', 'ticket_environment_states_ticket_env_fix_key'));
        await expect(version()).rejects.toMatchObject(
          violates('23505', 'environment_versions_environment_version_key'),
        );
        await expect(verdict()).rejects.toMatchObject(
          violates('23505', 'release_containment_cache_repo_sha_version_key'),
        );
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent('refuses a row that points at an unknown release environment', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const fixtures = await resolveFixtures(scope);
      const { db, id, now } = fixtures;
      const ticketId = await insertTicket(fixtures);
      const [fix] = await db
        .insert(ticketFixes)
        .values({
          id: id(),
          ticketId,
          repo: 'acme/shop',
          prNumber: 1,
          source: 'manual',
          createdAt: now,
          createdBy: 'system',
        })
        .returning({ id: ticketFixes.id });

      await expect(
        db.insert(environmentVersions).values({
          id: id(),
          releaseEnvironmentId: 'missing',
          version: '1.0.0',
          firstSeenAt: now,
          lastSeenAt: now,
          createdAt: now,
          createdBy: 'system',
        }),
      ).rejects.toMatchObject(violates('23503', 'environment_versions_release_environment_fk'));
      await expect(
        db.insert(ticketEnvironmentStates).values({
          id: id(),
          ticketId,
          releaseEnvironmentId: 'missing',
          fixId: fix?.id ?? '',
          version: '1.0.0',
          deployedAt: now,
          createdAt: now,
          createdBy: 'system',
        }),
      ).rejects.toMatchObject(violates('23503', 'ticket_environment_states_release_environment_fk'));
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });
});
