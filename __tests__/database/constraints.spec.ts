import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { collectorStates } from '@desk/database/schemas/collector-states.ts';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { githubMirrorCursors } from '@desk/database/schemas/github-mirror-cursors.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { sessions } from '@desk/database/schemas/sessions.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type DeskDb, deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { defaultProjectId, nextTicketKey } from '@tests/fixtures/projects.ts';
import { createTestDatabase } from '@tests/foundation.ts';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Fixtures = {
  db: DeskDb;
  id(): string;
  now: Date;
};

async function backlogId(db: DeskDb): Promise<string> {
  const [row] = await db
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(eq(workflowStatuses.key, 'backlog'));
  return row?.id ?? '';
}

async function insertTicket({ db, id, now }: Fixtures, fingerprintId: string | null = null) {
  const projectId = await defaultProjectId(db);
  const [row] = await db
    .insert(tickets)
    .values({
      id: id(),
      title: 'probe',
      ...(await nextTicketKey(db, projectId)),
      projectId,
      statusId: await backlogId(db),
      statusSince: now,
      source: fingerprintId === null ? 'desk' : 'error',
      fingerprintId,
      createdAt: now,
      createdBy: 'system',
    })
    .returning({ id: tickets.id, number: tickets.number, key: tickets.key });
  return row;
}

async function insertUser({ db, id, now }: Fixtures, githubLogin: string, handle: string = githubLogin) {
  const [row] = await db
    .insert(users)
    .values({ id: id(), handle, githubLogin, role: 'member', createdAt: now, createdBy: 'system' })
    .returning({ id: users.id });
  return row?.id ?? '';
}

async function insertFingerprint({ db, id, now }: Fixtures, hash: string) {
  const [row] = await db
    .insert(fingerprints)
    .values({
      id: id(),
      projectId: await defaultProjectId(db),
      hash,
      keyParts: { service: 'svc', kind: 'log', codeOrType: null, operation: null, messageTemplate: 'boom' },
      firstSeenAt: now,
      lastSeenAt: now,
      createdAt: now,
      createdBy: 'system',
    })
    .returning({ id: fingerprints.id });
  return row?.id ?? '';
}

describe('desk schema constraints', () => {
  test.concurrent('numbers tickets from the project row, starting at 1', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const ids = await scope.resolve(idUtility);
      const clock = await scope.resolve(dateUtility);
      const fixtures = { db, id: () => ids.generate(), now: clock.nowDate() };

      const first = await insertTicket(fixtures);
      const second = await insertTicket(fixtures);

      expect([first, second].map((row) => ({ number: row?.number, key: row?.key }))).toEqual([
        { number: 1, key: 'DESK-1' },
        { number: 2, key: 'DESK-2' },
      ]);
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('keeps ticket history append-only', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const ids = await scope.resolve(idUtility);
      const clock = await scope.resolve(dateUtility);
      const fixtures = { db, id: () => ids.generate(), now: clock.nowDate() };
      const ticket = await insertTicket(fixtures);
      const historyId = ids.generate();
      await db.insert(ticketHistory).values({
        id: historyId,
        ticketId: ticket?.id ?? '',
        actorKind: 'system',
        field: 'status',
        fromValue: null,
        toValue: 'backlog',
        via: 'job',
        createdAt: fixtures.now,
        createdBy: 'system',
      });

      await expect(
        db.update(ticketHistory).set({ field: 'title' }).where(eq(ticketHistory.id, historyId)),
      ).rejects.toMatchObject({ cause: { message: expect.stringContaining('append-only') } });
      await expect(db.delete(ticketHistory).where(eq(ticketHistory.id, historyId))).rejects.toMatchObject({
        cause: { message: expect.stringContaining('append-only') },
      });
      await expect(db.execute(sql`TRUNCATE ticket_history`)).rejects.toMatchObject({
        cause: { message: expect.stringContaining('append-only') },
      });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('refuses duplicate natural keys, fingerprint hashes and token hashes', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const ids = await scope.resolve(idUtility);
      const clock = await scope.resolve(dateUtility);
      const fixtures = { db, id: () => ids.generate(), now: clock.nowDate() };
      const now = fixtures.now;
      const [errorSource] = await db
        .insert(errorSources)
        .values({
          id: ids.generate(),
          projectId: await defaultProjectId(db),
          key: 'dev',
          displayName: 'Dev',
          kind: 'victoria',
          settings: { environmentTag: 'development' },
          environment: 'development',
          createdAt: now,
          createdBy: 'system',
        })
        .returning({ id: errorSources.id });
      const event = () =>
        db.insert(errorEvents).values({
          id: ids.generate(),
          errorSourceId: errorSource?.id ?? '',
          source: 'logs',
          naturalKey: 'nk-1',
          occurredAt: now,
          service: 'shop-backend',
          kind: 'log',
          messageRedacted: 'boom',
          rawDigest: 'digest',
          createdAt: now,
          createdBy: 'system',
        });
      const userId = await insertUser(fixtures, 'alice');
      const token = () =>
        db.insert(apiTokens).values({
          id: ids.generate(),
          userId,
          name: 'laptop',
          tokenHash: 'hash-1',
          prefix: 'dsk_abcd',
          expiresAt: now,
          createdAt: now,
          createdBy: userId,
        });

      await event();
      await insertFingerprint(fixtures, 'fp-1');
      await token();

      await expect(event()).rejects.toMatchObject({ cause: { code: '23505' } });
      await expect(insertFingerprint(fixtures, 'fp-1')).rejects.toMatchObject({ cause: { code: '23505' } });
      await expect(token()).rejects.toMatchObject({ cause: { code: '23505' } });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('keeps one collector state row per error source', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const ids = await scope.resolve(idUtility);
      const now = (await scope.resolve(dateUtility)).nowDate();
      const [errorSource] = await db
        .insert(errorSources)
        .values({
          id: ids.generate(),
          projectId: await defaultProjectId(db),
          key: 'staging',
          displayName: 'Staging',
          kind: 'collector',
          settings: { environmentTag: 'development', payload: 'redacted' },
          environment: 'development',
          createdAt: now,
          createdBy: 'system',
        })
        .returning({ id: errorSources.id });
      const state = () =>
        db.insert(collectorStates).values({
          id: ids.generate(),
          errorSourceId: errorSource?.id ?? '',
          lastSeenAt: now,
          collectorVersion: '1.117.0',
          intervalMs: 60_000,
          sources: [],
          createdAt: now,
          createdBy: 'system',
        });

      await state();

      await expect(state()).rejects.toMatchObject({ cause: { code: '23505' } });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('treats GitHub logins case-insensitively and session hashes as unique', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const ids = await scope.resolve(idUtility);
      const clock = await scope.resolve(dateUtility);
      const fixtures = { db, id: () => ids.generate(), now: clock.nowDate() };
      const now = fixtures.now;
      const userId = await insertUser(fixtures, 'Alice');
      const session = () =>
        db.insert(sessions).values({
          id: ids.generate(),
          userId,
          secretHash: 'session-hash',
          lastSeenAt: now,
          expiresAt: now,
          absoluteExpiresAt: now,
          createdAt: now,
          createdBy: userId,
        });
      await session();

      await expect(insertUser(fixtures, 'alice', 'alice-second')).rejects.toMatchObject({
        cause: { code: '23505', constraint_name: 'users_github_login_lower_key' },
      });
      await expect(insertUser(fixtures, 'alice-gh', 'ALICE')).rejects.toMatchObject({
        cause: { code: '23505', constraint_name: 'users_handle_lower_key' },
      });
      await expect(session()).rejects.toMatchObject({ cause: { code: '23505' } });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('links one fingerprint to at most one ticket', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const ids = await scope.resolve(idUtility);
      const clock = await scope.resolve(dateUtility);
      const fixtures = { db, id: () => ids.generate(), now: clock.nowDate() };
      const fingerprintId = await insertFingerprint(fixtures, 'fp-shared');
      await insertTicket(fixtures, fingerprintId);

      await expect(insertTicket(fixtures, fingerprintId)).rejects.toMatchObject({ cause: { code: '23505' } });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent(
    'lets one live unattached ticket own a GitHub issue while attached, deleted and repository-less tickets may repeat it',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const db = await scope.resolve(deskDb);
        const ids = await scope.resolve(idUtility);
        const clock = await scope.resolve(dateUtility);
        const fixtures = { db, id: () => ids.generate(), now: clock.nowDate() };
        const issue = { githubRepo: 'acme/shop', githubIssueNumber: 5 };
        const created = async () => (await insertTicket(fixtures))?.id ?? '';
        const owner = await created();
        const attached = await created();
        const deleted = await created();
        const sharing = await created();
        const other = await created();
        const patch = (id: string, values: Partial<typeof tickets.$inferInsert>) =>
          db.update(tickets).set(values).where(eq(tickets.id, id));

        await patch(owner, issue);
        await patch(attached, { ...issue, canonicalTicketId: owner });
        await patch(deleted, { ...issue, deletedAt: fixtures.now, deletedBy: 'system' });
        await patch(sharing, { githubIssueNumber: 5 });
        await patch(other, { githubRepo: 'acme/kiosk', githubIssueNumber: 5 });
        await expect(patch(other, issue)).rejects.toMatchObject({
          cause: { code: '23505', constraint_name: 'tickets_github_repo_issue_number_key' },
        });

        await patch(owner, { deletedAt: fixtures.now, deletedBy: 'system' });
        await patch(other, issue);
        const holders = await db
          .select({ id: tickets.id })
          .from(tickets)
          .where(
            and(eq(tickets.githubRepo, issue.githubRepo), isNull(tickets.deletedAt), isNull(tickets.canonicalTicketId)),
          );
        expect(holders).toEqual([{ id: other }]);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent('keeps one live mirror cursor per repository and resource, starting at the open pass', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const ids = await scope.resolve(idUtility);
      const clock = await scope.resolve(dateUtility);
      const now = clock.nowDate();
      const cursor = (resource: 'issues' | 'pulls') => ({
        id: ids.generate(),
        repo: 'acme/shop',
        resource,
        createdAt: now,
        createdBy: 'system',
      });

      const [first] = await db.insert(githubMirrorCursors).values(cursor('issues')).returning();
      await db.insert(githubMirrorCursors).values(cursor('pulls'));
      await expect(db.insert(githubMirrorCursors).values(cursor('issues'))).rejects.toMatchObject({
        cause: { code: '23505', constraint_name: 'github_mirror_cursors_repo_resource_key' },
      });
      await db
        .update(githubMirrorCursors)
        .set({ deletedAt: now, deletedBy: 'system' })
        .where(eq(githubMirrorCursors.id, first?.id ?? ''));
      await db.insert(githubMirrorCursors).values(cursor('issues'));

      expect(first).toMatchObject({ bootstrapState: 'open_pass', bootstrapPage: null, since: null, etag: null });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent(
    'defaults a new ticket to auto tracking and a new status to its column, and keeps one live release tracking rule per position',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const db = await scope.resolve(deskDb);
        const ids = await scope.resolve(idUtility);
        const clock = await scope.resolve(dateUtility);
        const now = clock.nowDate();
        const fixtures: Fixtures = { db, id: () => ids.generate(), now };
        const ticket = await insertTicket(fixtures);
        const [tracking] = await db
          .select({ releaseTracking: tickets.releaseTracking })
          .from(tickets)
          .where(eq(tickets.id, ticket?.id ?? ''));
        const statuses = await db
          .select({ key: workflowStatuses.key, boardVisibility: workflowStatuses.boardVisibility })
          .from(workflowStatuses);
        const rule = (position: number) => ({
          id: ids.generate(),
          position,
          outcome: 'untracked' as const,
          createdAt: now,
          createdBy: 'system',
        });

        const [first] = await db.insert(releaseTrackingRules).values(rule(0)).returning();
        await db.insert(releaseTrackingRules).values(rule(1));
        await expect(db.insert(releaseTrackingRules).values(rule(0))).rejects.toMatchObject({
          cause: { code: '23505', constraint_name: 'release_tracking_rules_live_position_key' },
        });
        await db
          .update(releaseTrackingRules)
          .set({ deletedAt: now, deletedBy: 'system' })
          .where(eq(releaseTrackingRules.id, first?.id ?? ''));
        await db.insert(releaseTrackingRules).values(rule(0));

        expect(tracking).toEqual({ releaseTracking: 'auto' });
        expect(statuses.length).toBeGreaterThan(0);
        expect(statuses.filter((status) => status.boardVisibility !== 'column')).toEqual([
          { key: 'archived', boardVisibility: 'archive' },
        ]);
        expect(first).toMatchObject({ labels: [], sources: [], types: [], repos: [], note: null });
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent(
    'keeps a project key for ever, one live name and one live default, and refuses a ticket without a known project',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const db = await scope.resolve(deskDb);
        const ids = await scope.resolve(idUtility);
        const clock = await scope.resolve(dateUtility);
        const now = clock.nowDate();
        const fixtures: Fixtures = { db, id: () => ids.generate(), now };
        const project = (key: string, name: string, isDefault = false) => ({
          id: ids.generate(),
          key,
          name,
          isDefault,
          createdAt: now,
          createdBy: 'system',
        });
        const keyTaken = { cause: { code: '23505', constraint_name: 'projects_key_key' } };

        const [first] = await db.insert(projects).values(project('SHOP', 'Shop')).returning();
        await expect(db.insert(projects).values(project('SHOP', 'Other'))).rejects.toMatchObject(keyTaken);
        await expect(db.insert(projects).values(project('KIOSK', 'SHOP'))).rejects.toMatchObject({
          cause: { code: '23505', constraint_name: 'projects_live_name_key' },
        });
        await expect(db.insert(projects).values(project('KIOSK', 'Kiosk', true))).rejects.toMatchObject({
          cause: { code: '23505', constraint_name: 'projects_one_default' },
        });
        await db
          .update(projects)
          .set({ deletedAt: now, deletedBy: 'system' })
          .where(eq(projects.id, first?.id ?? ''));
        await expect(db.insert(projects).values(project('SHOP', 'Shop again'))).rejects.toMatchObject(keyTaken);
        await db.insert(projects).values(project('KIOSK', 'shop'));
        const ticket = await insertTicket(fixtures);
        await expect(
          db
            .update(tickets)
            .set({ projectId: 'no-such-project' })
            .where(eq(tickets.id, ticket?.id ?? '')),
        ).rejects.toMatchObject({
          cause: { code: '23503', constraint_name: 'tickets_project_id_projects_id_fk' },
        });
        await expect(db.execute(sql`UPDATE tickets SET project_id = NULL`)).rejects.toMatchObject({
          cause: { code: '23502', column_name: 'project_id' },
        });

        expect(first).toMatchObject({
          repos: [],
          areaLabels: [],
          description: null,
          workRules: null,
          revision: 1,
          isDefault: false,
        });
        expect(await db.select({ projectId: tickets.projectId }).from(tickets)).toEqual([
          { projectId: await defaultProjectId(db) },
        ]);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});
