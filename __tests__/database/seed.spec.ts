import { projects } from '@desk/database/schemas/projects.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { workflowTransitions } from '@desk/database/schemas/workflow-transitions.ts';
import { seedDefaultProject, seedWorkflow } from '@desk/database/seed.ts';
import { loadWorkflow } from '@desk/domain/workflow.ts';
import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase } from '@tests/foundation.ts';
import { asc, count, eq, isNull } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SEEDED_AT = '2026-11-13T08:00:00Z';

describe('seedWorkflow', () => {
  test.concurrent(
    'seeds the nine default statuses in workflow order with their lifecycle bindings, In review bound to in_review between In progress and Fix merged, only Archived off the board',
    async () => {
      const database = await createTestDatabase('migrated');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const db = await scope.resolve(deskDb);
        const clock = await scope.resolve(dateUtility);
        const ids = await scope.resolve(idUtility);

        const result = await seedWorkflow(db, { ids, now: clock.toDate(clock.parseIso(SEEDED_AT)), actor: 'system' });
        const rows = await db
          .select({
            key: workflowStatuses.key,
            name: workflowStatuses.name,
            position: workflowStatuses.position,
            category: workflowStatuses.category,
            isInitial: workflowStatuses.isInitial,
            isTerminal: workflowStatuses.isTerminal,
            lifecycleRole: workflowStatuses.lifecycleRole,
            boardVisibility: workflowStatuses.boardVisibility,
            createdBy: workflowStatuses.createdBy,
            createdAt: workflowStatuses.createdAt,
          })
          .from(workflowStatuses)
          .orderBy(asc(workflowStatuses.position));

        expect(result).toEqual({ statuses: 9, transitions: 24 });
        expect(
          rows.map(({ createdAt, ...row }) => ({ ...row, createdAt: clock.fromDate(createdAt).toString() })),
        ).toEqual(
          [
            {
              key: 'backlog',
              name: 'Backlog',
              category: 'open',
              isInitial: true,
              isTerminal: false,
              lifecycleRole: null,
            },
            {
              key: 'ready',
              name: 'To do',
              category: 'open',
              isInitial: false,
              isTerminal: false,
              lifecycleRole: null,
            },
            {
              key: 'in-progress',
              name: 'In progress',
              category: 'active',
              isInitial: false,
              isTerminal: false,
              lifecycleRole: null,
            },
            {
              key: 'in-review',
              name: 'In review',
              category: 'active',
              isInitial: false,
              isTerminal: false,
              lifecycleRole: 'in_review',
            },
            {
              key: 'fix-merged',
              name: 'Fix merged',
              category: 'active',
              isInitial: false,
              isTerminal: false,
              lifecycleRole: 'fix_merged',
            },
            {
              key: 'ready-on-dev',
              name: 'Ready on dev',
              category: 'active',
              isInitial: false,
              isTerminal: false,
              lifecycleRole: 'deployed',
            },
            {
              key: 'ready-on-staging',
              name: 'Ready on staging',
              category: 'active',
              isInitial: false,
              isTerminal: false,
              lifecycleRole: 'deployed',
            },
            {
              key: 'closed',
              name: 'Closed',
              category: 'done',
              isInitial: false,
              isTerminal: true,
              lifecycleRole: null,
            },
            {
              key: 'archived',
              name: 'Archived',
              category: 'done',
              isInitial: false,
              isTerminal: true,
              lifecycleRole: null,
            },
          ].map((row, position) => ({
            ...row,
            position,
            boardVisibility: row.key === 'archived' ? 'archive' : 'column',
            createdBy: 'system',
            createdAt: SEEDED_AT,
          })),
        );
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent(
    'seeds the default project with dev, staging and production, disabled, dev and staging pointing to their status',
    async () => {
      const database = await createTestDatabase('migrated');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const db = await scope.resolve(deskDb);
        const clock = await scope.resolve(dateUtility);
        const ids = await scope.resolve(idUtility);

        const deps = { ids, now: clock.toDate(clock.parseIso(SEEDED_AT)), actor: 'system' };
        await seedWorkflow(db, deps);
        const seeded = await seedDefaultProject(db, deps);
        const rows = await db
          .select({
            project: projects.key,
            status: workflowStatuses.key,
            key: releaseEnvironments.key,
            name: releaseEnvironments.name,
            position: releaseEnvironments.position,
            versionUrl: releaseEnvironments.versionUrl,
            versionField: releaseEnvironments.versionField,
            repo: releaseEnvironments.repo,
            isClosing: releaseEnvironments.isClosing,
            graceMs: releaseEnvironments.graceMs,
            pollIntervalMs: releaseEnvironments.pollIntervalMs,
            enabled: releaseEnvironments.enabled,
            lastPolledAt: releaseEnvironments.lastPolledAt,
            lastPollError: releaseEnvironments.lastPollError,
            lastVersion: releaseEnvironments.lastVersion,
            createdBy: releaseEnvironments.createdBy,
          })
          .from(releaseEnvironments)
          .innerJoin(projects, eq(projects.id, releaseEnvironments.projectId))
          .leftJoin(workflowStatuses, eq(workflowStatuses.id, releaseEnvironments.statusId))
          .orderBy(asc(releaseEnvironments.position));

        const shared = {
          project: 'DESK',
          versionUrl: null,
          versionField: 'appVersion',
          repo: '',
          graceMs: 600_000,
          pollIntervalMs: 300_000,
          enabled: false,
          lastPolledAt: null,
          lastPollError: null,
          lastVersion: null,
          createdBy: 'system',
        };
        expect(seeded).toEqual({ projects: 1, environments: 3 });
        expect(rows).toEqual([
          {
            ...shared,
            status: 'ready-on-dev',
            key: 'dev',
            name: 'Dev',
            position: 0,
            isClosing: false,
          },
          {
            ...shared,
            status: 'ready-on-staging',
            key: 'staging',
            name: 'Staging',
            position: 1,
            isClosing: false,
          },
          {
            ...shared,
            status: null,
            key: 'production',
            name: 'Production',
            position: 2,
            isClosing: true,
          },
        ]);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent(
    'seeds the In review transitions: forward from In progress, on to Fix merged, back, and close',
    async () => {
      const database = await createTestDatabase('migrated');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const db = await scope.resolve(deskDb);
        const clock = await scope.resolve(dateUtility);
        const ids = await scope.resolve(idUtility);

        await seedWorkflow(db, { ids, now: clock.nowDate(), actor: 'system' });
        const workflow = await loadWorkflow(db);
        const around = workflow.transitions
          .filter((transition) => transition.from === 'in-review' || transition.to === 'in-review')
          .map((transition) => `${transition.from} -> ${transition.to}`);

        expect(around).toEqual([
          'in-progress -> in-review',
          'in-review -> in-progress',
          'in-review -> fix-merged',
          'in-review -> closed',
          'fix-merged -> in-review',
        ]);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent('a second run inserts nothing', async () => {
    const database = await createTestDatabase('migrated');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const clock = await scope.resolve(dateUtility);
      const ids = await scope.resolve(idUtility);
      const deps = { ids, now: clock.nowDate(), actor: 'system' };

      await seedWorkflow(db, deps);
      await seedDefaultProject(db, deps);
      const second = await seedWorkflow(db, deps);
      const secondProject = await seedDefaultProject(db, deps);
      const [statuses] = await db.select({ n: count() }).from(workflowStatuses);
      const [transitions] = await db.select({ n: count() }).from(workflowTransitions);
      const [environments] = await db.select({ n: count() }).from(releaseEnvironments);

      expect({
        second,
        secondProject,
        statuses: statuses?.n,
        transitions: transitions?.n,
        environments: environments?.n,
      }).toEqual({
        second: { statuses: 0, transitions: 0 },
        secondProject: { projects: 0, environments: 0 },
        statuses: 9,
        transitions: 24,
        environments: 3,
      });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('two seeders started together leave exactly one workflow', async () => {
    const database = await createTestDatabase('migrated');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const clock = await scope.resolve(dateUtility);
      const ids = await scope.resolve(idUtility);
      const deps = { ids, now: clock.nowDate(), actor: 'system' };

      const results = await Promise.all([seedWorkflow(db, deps), seedWorkflow(db, deps)]);
      const defaults = await Promise.all([seedDefaultProject(db, deps), seedDefaultProject(db, deps)]);
      const [statuses] = await db.select({ n: count() }).from(workflowStatuses);
      const [environments] = await db.select({ n: count() }).from(releaseEnvironments);

      expect({
        results: results.map((r) => r.statuses).sort(),
        defaults: defaults.map((r) => r.environments).sort(),
        statuses: statuses?.n,
        environments: environments?.n,
      }).toEqual({
        results: [0, 9],
        defaults: [0, 3],
        statuses: 9,
        environments: 3,
      });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('keeps an admin rename and a removed transition on the next boot', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const clock = await scope.resolve(dateUtility);
      const ids = await scope.resolve(idUtility);
      const now = clock.nowDate();
      await db.update(workflowStatuses).set({ name: 'Inbox' }).where(eq(workflowStatuses.key, 'backlog'));
      const [first] = await db.select({ id: workflowTransitions.id }).from(workflowTransitions).limit(1);
      await db
        .update(workflowTransitions)
        .set({ deletedAt: now, deletedBy: 'admin' })
        .where(eq(workflowTransitions.id, first?.id ?? ''));

      const result = await seedWorkflow(db, { ids, now, actor: 'system' });
      const [backlog] = await db
        .select({ name: workflowStatuses.name })
        .from(workflowStatuses)
        .where(eq(workflowStatuses.key, 'backlog'));
      const [live] = await db
        .select({ n: count() })
        .from(workflowTransitions)
        .where(isNull(workflowTransitions.deletedAt));

      expect({ result, backlog: backlog?.name, live: live?.n }).toEqual({
        result: { statuses: 0, transitions: 0 },
        backlog: 'Inbox',
        live: 23,
      });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });
});
