import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import type { AuthDeps } from '@desk/domain/auth.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { removeProject } from '@desk/domain/projects.ts';
import {
  type BodySearchResult,
  createTicketEvents,
  GITHUB_MIRROR_ACTOR,
  type IssueBodySearch,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
  type TrackingInputsChangedEvent,
} from '@desk/domain/ticket-context.ts';
import {
  actorForPrincipal,
  addComment,
  addLink,
  type CreateTicketInput,
  createTicket,
  editComment,
  getTicket,
  getTicketHistory,
  getTicketHistoryPage,
  listTickets,
  moveTicket,
  searchTickets,
  type TicketListQuery,
  titleWithoutIssueNumber,
  updateFields,
} from '@desk/domain/tickets.ts';
import { loadWorkflow, replaceStatuses, type StatusInput } from '@desk/domain/workflow.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { hold, LOCK_WAIT, waitingAdvisoryLocks } from '@tests/fixtures/lock-hold.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { clockAt, createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq, sql } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

type Harness = {
  auth: AuthDeps;
  deps: TicketDeps;
  events: StatusChangedEvent[];
  admin: TicketActor;
  member: TicketActor;
};

async function withTickets<T>(
  options: { failingListener?: boolean },
  run: (harness: Harness) => Promise<T>,
): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const events: StatusChangedEvent[] = [];
    const listenerErrors: unknown[] = [];
    const ticketEvents = createTicketEvents({ onListenerError: (error) => listenerErrors.push(error) });
    if (options.failingListener === true) {
      ticketEvents.onStatusChanged(() => {
        throw new Error('listener exploded');
      });
    }
    ticketEvents.onStatusChanged((event) => {
      events.push(event);
    });
    const deps: TicketDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      events: ticketEvents,
      access: SYSTEM_ACCESS,
    };
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(auth, { login: 'bob', role: 'member' });
    return await run({
      auth,
      deps,
      events,
      admin: { kind: 'user', userId: adminId, via: 'api', canForce: true },
      member: { kind: 'user', userId: memberId, via: 'ui', canForce: false },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function created(deps: TicketDeps, actor: TicketActor, title: string) {
  const result = await createTicket(deps, { source: 'desk', fields: { title }, actor });
  if (result.status !== 'created') throw new Error(`createTicket: ${result.status}`);
  return result.ticket;
}

async function historyOf(deps: TicketDeps, ticketId: string) {
  return deps.db
    .select()
    .from(ticketHistory)
    .where(eq(ticketHistory.ticketId, ticketId))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
}

async function projectKeyOf(deps: TicketDeps, ticketId: string): Promise<string | null> {
  const [row] = await deps.db
    .select({ key: projects.key })
    .from(tickets)
    .leftJoin(projects, eq(projects.id, tickets.projectId))
    .where(eq(tickets.id, ticketId));
  return row?.key ?? null;
}

const LIST_DEFAULTS: TicketListQuery = { sort: 'created', direction: 'desc', limit: 50, offset: 0 };

describe('actorForPrincipal', () => {
  test.concurrent('maps a session to via ui, a token to via api, and only admins may force', () => {
    const base = { userId: 'u1', handle: 'alice', expiresAt: Temporal.Instant.fromEpochMilliseconds(0) };
    const session = { ...base, role: 'admin' as const, via: 'session' as const, sessionId: 's' };
    const memberToken = { ...base, role: 'member' as const, via: 'token' as const, tokenId: 't', errorSourceId: null };
    const adminToken = { ...memberToken, role: 'admin' as const };

    expect(actorForPrincipal(session)).toEqual({ kind: 'user', userId: 'u1', via: 'ui', canForce: true });
    expect(actorForPrincipal(memberToken)).toEqual({ kind: 'user', userId: 'u1', via: 'api', canForce: false });
    expect(actorForPrincipal(adminToken, 'mcp')).toEqual({ kind: 'user', userId: 'u1', via: 'mcp', canForce: true });
  });
});

describe('createTicket', () => {
  test.concurrent('stores the source its caller names and keeps the GitHub fields empty', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const fromGithub = await createTicket(deps, {
        source: 'github',
        fields: { title: 'Mirrored issue' },
        actor: member,
      });
      if (fromGithub.status !== 'created') throw new Error(fromGithub.status);
      const byHand = await created(deps, member, 'Filed by hand');

      const rows = await deps.db
        .select({
          id: tickets.id,
          source: tickets.source,
          githubRepo: tickets.githubRepo,
          githubLabels: tickets.githubLabels,
          githubUpdatedAt: tickets.githubUpdatedAt,
          githubAuthorLogin: tickets.githubAuthorLogin,
        })
        .from(tickets);

      expect(rows.find((row) => row.id === fromGithub.ticket.id)).toMatchObject({ source: 'github' });
      expect(rows.find((row) => row.id === byHand.id)).toEqual({
        id: byHand.id,
        source: 'desk',
        githubRepo: null,
        githubLabels: [],
        githubUpdatedAt: null,
        githubAuthorLogin: null,
      });
    });
  });

  test.concurrent('lands in the initial status with a DESK-n key and one created history row', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const first = await created(deps, member, 'Login fails for SSO users');
      const second = await created(deps, member, 'Invoice PDF is blank');

      expect(first.key).toMatch(/^DESK-\d+$/);
      expect(Number(second.key.slice('DESK-'.length))).toBe(Number(first.key.slice('DESK-'.length)) + 1);
      expect(first.status).toMatchObject({ key: 'backlog', category: 'open' });
      const history = await historyOf(deps, first.id);
      expect(history.map((row) => [row.field, row.fromValue, row.toValue, row.via, row.actorKind])).toEqual([
        ['created', null, { status: 'backlog', title: 'Login fails for SSO users' }, 'ui', 'user'],
      ]);
    });
  });

  test.concurrent('refuses an assignee who is unknown, disabled or a collector', async () => {
    await withTickets({}, async ({ auth, deps, member }) => {
      const collectorId = await insertUser(auth, { login: 'collector-dev', role: 'collector' });
      const disabledId = await insertUser(auth, { login: 'carol', role: 'member', disabled: true });

      const outcomes = await Promise.all(
        ['missing-user', collectorId, disabledId].map((assigneeUserId) =>
          createTicket(deps, { source: 'desk', fields: { title: 'x', assigneeUserId }, actor: member }),
        ),
      );

      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        'assignee_invalid',
        'assignee_invalid',
        'assignee_invalid',
      ]);
      expect(await deps.db.select().from(tickets)).toEqual([]);
    });
  });
});

describe('updateFields', () => {
  test.concurrent('writes exactly one history row per changed field and none for unchanged ones', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Old title');

      const result = await updateFields(deps, {
        key: ticket.key,
        patch: { title: 'New title', severity: 'S2', summary: null, labels: ['backend', 'auth', 'backend'] },
        actor: member,
      });

      expect(result).toMatchObject({ status: 'updated', changed: ['title', 'severity', 'labels'] });
      const history = await historyOf(deps, ticket.id);
      expect(history.slice(1).map((row) => [row.field, row.fromValue, row.toValue])).toEqual([
        ['title', 'Old title', 'New title'],
        ['severity', null, 'S2'],
        ['labels', [], ['auth', 'backend']],
      ]);
    });
  });

  test.concurrent('a patch that changes nothing writes no history and does not bump updated_at', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Same title');
      await updateFields(deps, { key: ticket.key, patch: { severity: 'S3', labels: ['a', 'b'] }, actor: member });
      const before = await historyOf(deps, ticket.id);
      const [rowBefore] = await deps.db.select().from(tickets).where(eq(tickets.id, ticket.id));

      const result = await updateFields(deps, {
        key: ticket.key,
        patch: { title: 'Same title', severity: 'S3', labels: ['b', 'a'] },
        actor: member,
      });

      expect(result.status).toBe('unchanged');
      expect(await historyOf(deps, ticket.id)).toHaveLength(before.length);
      const [rowAfter] = await deps.db.select().from(tickets).where(eq(tickets.id, ticket.id));
      expect(rowAfter?.updatedAt).toEqual(rowBefore?.updatedAt);
    });
  });

  test.concurrent('a failing history insert rolls the field change back', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Keep me');
      const ghost: TicketActor = { kind: 'user', userId: 'no-such-user', via: 'api', canForce: false };

      await expect(updateFields(deps, { key: ticket.key, patch: { title: 'Lost' }, actor: ghost })).rejects.toThrow();

      const [row] = await deps.db.select().from(tickets).where(eq(tickets.id, ticket.id));
      expect(row?.title).toBe('Keep me');
      expect(await historyOf(deps, ticket.id)).toHaveLength(1);
    });
  });

  test.concurrent('an unknown key is not_found', async () => {
    await withTickets({}, async ({ deps, member }) => {
      expect(await updateFields(deps, { key: 'DESK-999999', patch: { title: 'x' }, actor: member })).toEqual({
        status: 'not_found',
      });
    });
  });
});

describe('createTicket and the project', () => {
  test.concurrent(
    'files the ticket under the project of its repository or the default, or under the key it was given, and under the default while no other exists',
    async () => {
      await withTickets({}, async ({ deps, member }) => {
        const filed = async (title: string, extra: Partial<CreateTicketInput>) => {
          const result = await createTicket(deps, { source: 'desk', fields: { title }, actor: member, ...extra });
          if (result.status !== 'created') throw new Error(result.status);
          return projectKeyOf(deps, result.ticket.id);
        };
        const mirroredAs = (issueNumber: number) =>
          ({
            source: 'github',
            github: {
              repo: 'Acme/Kiosk',
              issueNumber,
              issueUrl: `https://github.com/acme/kiosk/issues/${issueNumber}`,
              labels: [],
              updatedAt: deps.clock.nowDate(),
            },
          }) satisfies Partial<CreateTicketInput>;
        const before = await filed('Filed before any project', {});
        await insertProjects(deps);

        expect({
          before,
          byRepository: await filed('By repository', mirroredAs(7)),
          byDefault: await filed('By the default', {}),
          byKey: await filed('By key', { project: { key: 'KIOSK' } }),
          keyOverRepository: await filed('Key over repository', { ...mirroredAs(8), project: { key: 'SHOP' } }),
        }).toEqual({
          before: 'DESK',
          byRepository: 'KIOSK',
          byDefault: 'SHOP',
          byKey: 'KIOSK',
          keyOverRepository: 'SHOP',
        });
      });
    },
  );

  test.concurrent('an unknown project key is refused and stores no ticket', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const withoutProjects = await createTicket(deps, {
        source: 'desk',
        fields: { title: 'No list yet' },
        actor: member,
        project: { key: 'SHOP' },
      });
      await insertProjects(deps);
      const withProjects = await createTicket(deps, {
        source: 'desk',
        fields: { title: 'Unknown key' },
        actor: member,
        project: { key: 'nope' },
      });

      expect([withoutProjects, withProjects]).toEqual([{ status: 'unknown_project' }, { status: 'unknown_project' }]);
      expect(await deps.db.select().from(tickets)).toEqual([]);
    });
  });

  test.concurrent(
    'a ticket filed in a transaction that is still open keeps its project from being removed: the save waits, then answers project_in_use',
    async ({ expect }) => {
      await withTickets({}, async ({ deps, member, admin }) => {
        await insertProjects(deps);
        const filing = hold(deps.db, async (tx) => {
          const result = await createTicket(
            { ...deps, db: tx },
            { source: 'desk', fields: { title: 'Filing' }, actor: member, project: { key: 'KIOSK' } },
          );
          if (result.status !== 'created') throw new Error(result.status);
        });
        await filing.ready;

        const removing = removeProject(deps, { key: 'KIOSK', revision: 1 }, admin);
        await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
        filing.release();
        await filing.done;

        expect(await removing).toEqual({ status: 'project_in_use', tickets: 1 });
      });
    },
  );
});

describe('updateFields and the project', () => {
  test.concurrent('a project key moves the ticket and writes one project history row with both keys', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Filed before the others');
      await insertProjects(deps);

      const toKiosk = await updateFields(deps, {
        key: ticket.key,
        patch: { title: 'Renamed', project: 'KIOSK' },
        actor: member,
      });
      const toShop = await updateFields(deps, { key: ticket.key, patch: { project: 'SHOP' }, actor: member });
      const again = await updateFields(deps, { key: ticket.key, patch: { project: 'SHOP' }, actor: member });

      expect(toKiosk).toMatchObject({ status: 'updated', changed: ['title', 'project'] });
      expect(toShop).toMatchObject({ status: 'updated', changed: ['project'] });
      expect(again.status).toBe('unchanged');
      expect(await projectKeyOf(deps, ticket.id)).toBe('SHOP');
      const history = (await historyOf(deps, ticket.id)).filter((entry) => entry.field === 'project');
      expect(history.map((entry) => [entry.fromValue, entry.toValue, entry.actorKind, entry.via])).toEqual([
        ['DESK', 'KIOSK', 'user', 'ui'],
        ['KIOSK', 'SHOP', 'user', 'ui'],
      ]);
    });
  });

  test.concurrent('an unknown key is refused as unknown_project and nothing in the patch is applied', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Stays as it is');

      const unknown = await updateFields(deps, {
        key: ticket.key,
        patch: { title: 'Never applied', project: 'NOPE' },
        actor: member,
      });

      expect(unknown).toEqual({ status: 'unknown_project' });
      const [row] = await deps.db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, ticket.id));
      expect(row?.title).toBe('Stays as it is');
      expect((await historyOf(deps, ticket.id)).map((entry) => entry.field)).toEqual(['created']);
    });
  });

  test.concurrent(
    'a move to another project inside an open transaction keeps that project from being removed: the save waits, then answers project_in_use',
    async ({ expect }) => {
      await withTickets({}, async ({ deps, member, admin }) => {
        const ticket = await created(deps, member, 'Moving');
        await insertProjects(deps);
        const moving = hold(deps.db, async (tx) => {
          const result = await updateFields(
            { ...deps, db: tx },
            { key: ticket.key, patch: { project: 'KIOSK' }, actor: member },
          );
          if (result.status !== 'updated') throw new Error(result.status);
        });
        await moving.ready;

        const removing = removeProject(deps, { key: 'KIOSK', revision: 1 }, admin);
        await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
        moving.release();
        await moving.done;

        expect(await removing).toEqual({ status: 'project_in_use', tickets: 1 });
      });
    },
  );
});

describe('moveTicket', () => {
  test.concurrent('an allowed move updates the status, audits it and emits one status-changed event', async () => {
    await withTickets({}, async ({ deps, events, member }) => {
      const ticket = await created(deps, member, 'Move me');

      const result = await moveTicket(deps, {
        key: ticket.key,
        to: 'ready',
        force: false,
        comment: null,
        actor: member,
      });

      expect(result).toMatchObject({
        status: 'moved',
        forced: false,
        ticket: { status: { key: 'ready' } },
      });
      const history = await historyOf(deps, ticket.id);
      expect(history.slice(1).map((row) => [row.field, row.fromValue, row.toValue, row.forced, row.via])).toEqual([
        ['status', 'backlog', 'ready', false, 'ui'],
      ]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        ticketId: ticket.id,
        ticketKey: ticket.key,
        from: { key: 'backlog' },
        to: { key: 'ready', category: 'open' },
        forced: false,
        actor: member,
      });
    });
  });

  test.concurrent('a skipped step is refused with the allowed targets, writes nothing and emits nothing', async () => {
    await withTickets({}, async ({ deps, events, admin }) => {
      const ticket = await created(deps, admin, 'Skip ahead');

      const result = await moveTicket(deps, {
        key: ticket.key,
        to: 'in-progress',
        force: false,
        comment: null,
        actor: admin,
      });

      expect(result).toEqual({
        status: 'transition_not_allowed',
        from: 'backlog',
        to: 'in-progress',
        allowed: ['ready', 'closed'],
      });
      expect(await historyOf(deps, ticket.id)).toHaveLength(1);
      expect(events).toEqual([]);
    });
  });

  test.concurrent('an admin force bypasses the table and the history row says forced', async () => {
    await withTickets({}, async ({ deps, events, admin }) => {
      const ticket = await created(deps, admin, 'Force me');

      const result = await moveTicket(deps, {
        key: ticket.key,
        to: 'in-progress',
        force: true,
        comment: null,
        actor: admin,
      });

      expect(result).toMatchObject({ status: 'moved', forced: true });
      const history = await historyOf(deps, ticket.id);
      expect(history.slice(1).map((row) => [row.field, row.fromValue, row.toValue, row.forced])).toEqual([
        ['status', 'backlog', 'in-progress', true],
      ]);
      expect(events.map((event) => event.forced)).toEqual([true]);
    });
  });

  test.concurrent('force on an allowed move is recorded as a normal move', async () => {
    await withTickets({}, async ({ deps, admin }) => {
      const ticket = await created(deps, admin, 'Allowed anyway');

      const result = await moveTicket(deps, {
        key: ticket.key,
        to: 'closed',
        force: true,
        comment: null,
        actor: admin,
      });

      expect(result).toMatchObject({ status: 'moved', forced: false });
    });
  });

  test.concurrent('a member cannot force', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'No force');

      const result = await moveTicket(deps, {
        key: ticket.key,
        to: 'in-progress',
        force: true,
        comment: null,
        actor: member,
      });

      expect(result).toEqual({ status: 'force_not_permitted' });
      expect(await historyOf(deps, ticket.id)).toHaveLength(1);
    });
  });

  test.concurrent('moving to the current status is a no-op; unknown targets are refused', async () => {
    await withTickets({}, async ({ deps, events, member }) => {
      const ticket = await created(deps, member, 'Stay');

      const same = await moveTicket(deps, {
        key: ticket.key,
        to: 'backlog',
        force: false,
        comment: null,
        actor: member,
      });
      const unknown = await moveTicket(deps, {
        key: ticket.key,
        to: 'limbo',
        force: false,
        comment: null,
        actor: member,
      });
      const missing = await moveTicket(deps, {
        key: 'DESK-999999',
        to: 'closed',
        force: false,
        comment: null,
        actor: member,
      });

      expect(same.status).toBe('unchanged');
      expect(unknown).toEqual({ status: 'status_not_found' });
      expect(missing).toEqual({ status: 'not_found' });
      expect(await historyOf(deps, ticket.id)).toHaveLength(1);
      expect(events).toEqual([]);
    });
  });

  test.concurrent('a comment on a move to the current status is stored for a person, not for a job', async () => {
    await withTickets({}, async ({ deps, events, member }) => {
      const ticket = await created(deps, member, 'Stay with a comment');

      const same = await moveTicket(deps, {
        key: ticket.key,
        to: 'backlog',
        force: false,
        comment: 'Still waiting for the design',
        actor: member,
      });
      const byJob = await moveTicket(deps, {
        key: ticket.key,
        to: 'backlog',
        force: false,
        comment: 'Pull request is open for review.',
        actor: SYSTEM_JOB_ACTOR,
      });

      expect(same).toMatchObject({
        status: 'unchanged',
        comment: { body: 'Still waiting for the design', kind: 'comment', author: { kind: 'user', handle: 'bob' } },
      });
      expect(byJob).toMatchObject({ status: 'unchanged', comment: null });
      const comments = await deps.db.select().from(ticketComments).where(eq(ticketComments.ticketId, ticket.id));
      expect(comments.map((comment) => comment.body)).toEqual(['Still waiting for the design']);
      expect((await historyOf(deps, ticket.id)).map((row) => row.field)).toEqual(['created', 'comment']);
      expect(events).toEqual([]);
    });
  });

  test.concurrent(
    'a move between done statuses restamps closed_at, and keepClosedAt keeps the stamp of a ticket that already has one',
    async () => {
      await withTickets({}, async ({ auth, deps, admin }) => {
        const current = await loadWorkflow(deps.db);
        const withSecondDone: StatusInput[] = [
          ...current.statuses.map(({ key, name, category, color, isInitial, isTerminal, lifecycleRole }) => ({
            key,
            name,
            category,
            color,
            isInitial,
            isTerminal,
            lifecycleRole,
          })),
          {
            key: 'wont-fix',
            name: 'Wont fix',
            category: 'done',
            color: '#94a3b8',
            isInitial: false,
            isTerminal: true,
            lifecycleRole: null,
          },
        ];
        expect((await replaceStatuses(deps, { statuses: withSecondDone, actor: admin })).status).toBe('ok');
        const at = (iso: string): TicketDeps => ({
          ...deps,
          clock: clockAt(auth.clock, Temporal.Instant.from(iso)),
        });
        const ticket = await created(deps, admin, 'Closed twice');
        const move = (to: string, iso: string, keepClosedAt?: boolean) =>
          moveTicket(at(iso), { key: ticket.key, to, force: true, comment: null, actor: admin, keepClosedAt });

        const first = await move('closed', '2026-12-01T10:00:00Z', true);
        const restamped = await move('wont-fix', '2026-12-02T10:00:00Z');
        const kept = await move('closed', '2026-12-03T10:00:00Z', true);
        const reopened = await move('backlog', '2026-12-04T10:00:00Z', true);
        const closedAgain = await move('wont-fix', '2026-12-05T10:00:00Z', true);

        expect(first).toMatchObject({ status: 'moved', ticket: { closedAt: '2026-12-01T10:00:00Z' } });
        expect(restamped).toMatchObject({ status: 'moved', ticket: { closedAt: '2026-12-02T10:00:00Z' } });
        expect(kept).toMatchObject({ status: 'moved', ticket: { closedAt: '2026-12-02T10:00:00Z' } });
        expect(reopened).toMatchObject({ status: 'moved', ticket: { closedAt: null } });
        expect(closedAgain).toMatchObject({ status: 'moved', ticket: { closedAt: '2026-12-05T10:00:00Z' } });
      });
    },
  );

  test.concurrent(
    'closing stamps closed_at, reopening clears it, and a move comment lands in the same transaction',
    async () => {
      await withTickets({}, async ({ deps, member }) => {
        const ticket = await created(deps, member, 'Close and reopen');

        const closed = await moveTicket(deps, {
          key: ticket.key,
          to: 'closed',
          force: false,
          comment: 'Duplicate of DESK-1',
          actor: member,
        });
        const reopened = await moveTicket(deps, {
          key: ticket.key,
          to: 'backlog',
          force: false,
          comment: null,
          actor: member,
        });

        expect(closed).toMatchObject({ status: 'moved', ticket: { closedAt: expect.any(String) } });
        expect(reopened).toMatchObject({ status: 'moved', ticket: { closedAt: null } });
        const comments = await deps.db.select().from(ticketComments).where(eq(ticketComments.ticketId, ticket.id));
        expect(comments.map((comment) => [comment.body, comment.kind, comment.authorKind])).toEqual([
          ['Duplicate of DESK-1', 'comment', 'user'],
        ]);
        expect((await historyOf(deps, ticket.id)).map((row) => row.field)).toEqual([
          'created',
          'status',
          'comment',
          'status',
          'closedAt',
        ]);
      });
    },
  );

  test.concurrent('a throwing status listener never fails the committed move', async () => {
    await withTickets({ failingListener: true }, async ({ deps, events, member }) => {
      const ticket = await created(deps, member, 'Listener blows up');

      const result = await moveTicket(deps, {
        key: ticket.key,
        to: 'closed',
        force: false,
        comment: null,
        actor: member,
      });

      expect(result.status).toBe('moved');
      expect(events).toHaveLength(1);
    });
  });

  test.concurrent('a failing audit insert rolls back a forced move with its comment and emits nothing', async () => {
    await withTickets({}, async ({ deps, events, admin }) => {
      const ticket = await created(deps, admin, 'Rollback the force');
      const ghost: TicketActor = { kind: 'user', userId: 'no-such-user', via: 'api', canForce: true };

      await expect(
        moveTicket(deps, { key: ticket.key, to: 'in-progress', force: true, comment: 'hotfix', actor: ghost }),
      ).rejects.toThrow();

      const detail = await getTicket(deps, ticket.key);
      expect(detail?.status.key).toBe('backlog');
      expect(detail?.comments).toEqual([]);
      expect(await historyOf(deps, ticket.id)).toHaveLength(1);
      expect(events).toEqual([]);
    });
  });

  test.concurrent('a system job actor can force (regression reopen path)', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Regressed');
      await moveTicket(deps, { key: ticket.key, to: 'closed', force: false, comment: null, actor: member });

      const result = await moveTicket(deps, {
        key: ticket.key,
        to: 'in-progress',
        force: true,
        comment: null,
        actor: SYSTEM_JOB_ACTOR,
      });

      expect(result).toMatchObject({ status: 'moved', forced: true });
      const last = (await historyOf(deps, ticket.id)).at(-1);
      expect([last?.actorKind, last?.actorUserId, last?.via, last?.createdBy]).toEqual([
        'system',
        null,
        'job',
        'system',
      ]);
    });
  });
});

describe('comments, links and getTicket', () => {
  test.concurrent('addComment and addLink append history; a repeated link is reported as existing', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Has activity');

      const comment = await addComment(deps, {
        key: ticket.key,
        body: 'Seen on staging',
        kind: 'feedback',
        actor: member,
      });
      const link = await addLink(deps, {
        key: ticket.key,
        kind: 'pr',
        url: 'https://github.com/acme/shop/pull/42',
        number: 42,
        state: 'open',
        actor: member,
      });
      const again = await addLink(deps, {
        key: ticket.key,
        kind: 'pr',
        url: 'https://github.com/acme/shop/pull/42',
        number: 42,
        state: 'open',
        actor: member,
      });
      const detail = await getTicket(deps, ticket.key);

      expect(comment).toMatchObject({ status: 'created', comment: { body: 'Seen on staging', kind: 'feedback' } });
      expect(link.status).toBe('created');
      expect(again.status).toBe('exists');
      expect(detail?.comments.map((item) => [item.body, item.author.kind, item.author.handle])).toEqual([
        ['Seen on staging', 'user', 'bob'],
      ]);
      expect(detail?.links.map((item) => [item.kind, item.number])).toEqual([['pr', 42]]);
      expect(detail?.history.map((item) => item.field)).toEqual(['created', 'comment', 'link']);
      expect(detail?.history[0]?.actor).toEqual({ kind: 'user', userId: member.userId, handle: 'bob' });
    });
  });

  test.concurrent('a pull request link is canonical, carries the number of its URL and is stored once', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Link variants');
      const link = (url: string, number: number | null = null) =>
        addLink(deps, { key: ticket.key, kind: 'pr', url, number, state: 'open', actor: member });

      const first = await link('https://github.com/acme/shop/pull/9001/files?w=1#diff');
      const caseVariant = await link('https://GitHub.com/Acme/Shop/pull/9001');
      const slash = await link('https://github.com/acme/shop/pull/9001/', 9001);
      const issueUrl = await link('https://github.com/acme/shop/issues/12');
      const otherHost = await link('https://example.com/acme/shop/pull/12');
      const plainHttp = await link('http://github.com/acme/shop/pull/12');
      const contradiction = await link('https://github.com/acme/shop/pull/9002', 7777);
      const second = await link('https://github.com/acme/shop/pull/9003', 9003);

      expect(first).toMatchObject({
        status: 'created',
        link: { url: 'https://github.com/acme/shop/pull/9001', number: 9001 },
      });
      expect(caseVariant).toMatchObject({
        status: 'exists',
        link: { id: first.status === 'created' ? first.link.id : '' },
      });
      expect(slash.status).toBe('exists');
      expect([issueUrl, otherHost, plainHttp]).toEqual([
        { status: 'invalid_pull_url' },
        { status: 'invalid_pull_url' },
        { status: 'invalid_pull_url' },
      ]);
      expect(contradiction).toEqual({ status: 'pull_number_mismatch', urlNumber: 9002 });
      expect(second.status).toBe('created');
      expect((await getTicket(deps, ticket.key))?.links.map((item) => [item.url, item.number])).toEqual([
        ['https://github.com/acme/shop/pull/9001', 9001],
        ['https://github.com/acme/shop/pull/9003', 9003],
      ]);
    });
  });

  test.concurrent('a link of another kind keeps its URL and number as given', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Other kinds');

      const issue = await addLink(deps, {
        key: ticket.key,
        kind: 'issue',
        url: 'https://github.com/acme/shop/issues/12',
        number: 12,
        state: null,
        actor: member,
      });

      expect(issue).toMatchObject({
        status: 'created',
        link: { kind: 'issue', url: 'https://github.com/acme/shop/issues/12', number: 12 },
      });
    });
  });

  test.concurrent('every reader and writer finds a ticket by its key', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Found by its key');
      const canonical = ticket.key;

      expect((await getTicket(deps, canonical))?.id).toBe(ticket.id);
      expect(await getTicketHistory(deps, canonical, { limit: 10, offset: 0 })).toHaveLength(1);
      const listed = await listTickets(deps, { ...LIST_DEFAULTS, text: canonical.toLowerCase() });
      expect(listed.tickets.map((item) => item.id)).toEqual([ticket.id]);

      const updated = await updateFields(deps, { key: canonical, patch: { title: 'Renamed' }, actor: member });
      const moved = await moveTicket(deps, {
        key: canonical,
        to: 'ready',
        force: false,
        comment: null,
        actor: member,
      });
      const comment = await addComment(deps, { key: canonical, body: 'Seen again', kind: 'comment', actor: member });
      const link = await addLink(deps, {
        key: canonical,
        kind: 'pr',
        url: 'https://github.com/acme/shop/pull/9',
        number: 9,
        state: 'open',
        actor: member,
      });

      expect([updated.status, moved.status, comment.status, link.status]).toEqual([
        'updated',
        'moved',
        'created',
        'created',
      ]);
      expect((await getTicket(deps, ticket.key))?.history.map((item) => item.field)).toEqual([
        'created',
        'title',
        'status',
        'comment',
        'link',
      ]);
    });
  });

  test.concurrent('the history page pages oldest first past the tail of getTicket and reports the total', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Long history');
      for (let revision = 1; revision <= 24; revision += 1) {
        await updateFields(deps, { key: ticket.key, patch: { title: `Long history ${revision}` }, actor: member });
      }

      const tail = await getTicket(deps, ticket.key);
      const first = await getTicketHistoryPage(deps, ticket.key, { limit: 10, offset: 0 });
      const last = await getTicketHistoryPage(deps, ticket.key, { limit: 10, offset: 20 });
      const legacy = await getTicketHistoryPage(deps, ticket.key, { limit: 1, offset: 0 });

      expect(tail?.history).toHaveLength(20);
      expect(first?.total).toBe(25);
      expect(first?.history.map((row) => row.field)).toEqual(['created', ...Array.from({ length: 9 }, () => 'title')]);
      expect(last?.history).toHaveLength(5);
      expect(last?.history.at(-1)?.to).toBe('Long history 24');
      expect(last?.history[0]?.id).toBe(tail?.history[15]?.id);
      expect(legacy?.history.map((row) => row.field)).toEqual(['created']);
      expect(await getTicketHistoryPage(deps, 'DESK-999999', { limit: 1, offset: 0 })).toBeNull();
    });
  });

  test.concurrent('getTicket of an unknown key is null', async () => {
    await withTickets({}, async ({ deps }) => {
      expect(await getTicket(deps, 'DESK-424242')).toBeNull();
    });
  });
});

describe('listTickets', () => {
  test.concurrent('filters by status, severity, assignee, environment, label and literal text', async () => {
    await withTickets({}, async ({ deps, admin, member }) => {
      const auth = await created(deps, admin, 'Auth 100% broken');
      const pdf = await created(deps, admin, 'PDF render_glitch');
      const slow = await created(deps, admin, 'Slow list');
      await updateFields(deps, {
        key: auth.key,
        patch: { severity: 'S2', environments: ['dev', 'staging'], labels: ['auth'], assigneeUserId: member.userId },
        actor: admin,
      });
      await updateFields(deps, { key: pdf.key, patch: { severity: 'S2', environments: ['dev'] }, actor: admin });
      await updateFields(deps, { key: slow.key, patch: { severity: 'S4' }, actor: admin });
      await moveTicket(deps, { key: pdf.key, to: 'ready', force: false, comment: null, actor: admin });

      const keys = async (query: Partial<TicketListQuery>) =>
        (await listTickets(deps, { ...LIST_DEFAULTS, ...query })).tickets.map((ticket) => ticket.key).sort();

      expect(await keys({ statuses: ['backlog'], severities: ['S2'] })).toEqual([auth.key]);
      expect(await keys({ severities: ['S2'] })).toEqual([auth.key, pdf.key].sort());
      expect(await keys({ assigneeUserId: member.userId })).toEqual([auth.key]);
      expect(await keys({ assigneeUserId: null })).toEqual([pdf.key, slow.key].sort());
      expect(await keys({ environment: 'staging' })).toEqual([auth.key]);
      expect(await keys({ label: 'auth' })).toEqual([auth.key]);
      expect(await keys({ text: '100%' })).toEqual([auth.key]);
      expect(await keys({ text: 'r_g' })).toEqual([pdf.key]);
      expect(await keys({ text: '%' })).toEqual([auth.key]);
      expect(await keys({ text: auth.key.toLowerCase() })).toEqual([auth.key]);
    });
  });

  test.concurrent(
    'state keeps open or resolved tickets, label also reads the GitHub labels, case does not matter',
    async () => {
      await withTickets({}, async ({ deps, admin }) => {
        const open = await created(deps, admin, 'Still open');
        const closed = await created(deps, admin, 'Closed one');
        const merged = await created(deps, admin, 'Fix merged one');
        const mirrored = await createTicket(deps, {
          source: 'github',
          fields: { title: 'Mirrored issue' },
          actor: GITHUB_MIRROR_ACTOR,
          github: {
            repo: 'acme/shop',
            issueNumber: 5,
            issueUrl: 'https://github.com/acme/shop/issues/5',
            labels: ['Hotfix', 'env:Staging'],
            updatedAt: deps.clock.nowDate(),
          },
        });
        if (mirrored.status !== 'created') throw new Error(mirrored.status);
        await updateFields(deps, {
          key: open.key,
          patch: { environments: ['Staging'], labels: ['Auth-Flow'] },
          actor: admin,
        });
        await moveTicket(deps, { key: closed.key, to: 'closed', force: true, comment: null, actor: admin });
        await moveTicket(deps, { key: merged.key, to: 'fix-merged', force: true, comment: null, actor: admin });

        const keys = async (query: Partial<TicketListQuery>) =>
          (await listTickets(deps, { ...LIST_DEFAULTS, ...query })).tickets.map((ticket) => ticket.key).sort();

        expect(await keys({ state: 'open' })).toEqual([open.key, mirrored.ticket.key].sort());
        expect(await keys({ state: 'closed' })).toEqual([closed.key, merged.key].sort());
        expect(await keys({ state: 'all' })).toEqual([open.key, closed.key, merged.key, mirrored.ticket.key].sort());
        expect(await keys({})).toEqual([open.key, closed.key, merged.key, mirrored.ticket.key].sort());
        expect(await keys({ label: 'hotfix' })).toEqual([mirrored.ticket.key]);
        expect(await keys({ label: 'AUTH-flow' })).toEqual([open.key]);
        expect(await keys({ environment: 'staging' })).toEqual([open.key]);
        expect(await keys({ environment: 'STAGING', state: 'closed' })).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a text search outside the team neither finds nor counts the issue number of either stand-in title',
    async () => {
      await withTickets({}, async ({ deps, admin }) => {
        const mirrored = async (title: string, issueNumber: number) => {
          const result = await createTicket(deps, {
            source: 'github',
            fields: { title },
            actor: GITHUB_MIRROR_ACTOR,
            github: {
              repo: 'acme/shop',
              issueNumber,
              issueUrl: `https://github.com/acme/shop/issues/${issueNumber}`,
              labels: [],
              updatedAt: deps.clock.nowDate(),
            },
          });
          if (result.status !== 'created') throw new Error(result.status);
          return result.ticket.key;
        };
        const older = await mirrored('GitHub issue #86421', 86421);
        const newer = await mirrored('Issue #86422', 86422);
        const typed = (await created(deps, admin, 'Export fails for large sites')).key;
        const found = async (query: Partial<TicketListQuery>) => {
          const page = await listTickets(deps, { ...LIST_DEFAULTS, ...query });
          return { keys: page.tickets.map((ticket) => ticket.key).sort(), total: page.total };
        };
        const nothing = { keys: [], total: 0 };

        expect(await found({ githubVisible: false, text: '86421' })).toEqual(nothing);
        expect(await found({ githubVisible: false, text: '86422' })).toEqual(nothing);
        expect(await found({ githubVisible: false, text: 'issue #8' })).toEqual(nothing);
        expect(await found({ githubVisible: false, text: 'github issue' })).toEqual({ keys: [older], total: 1 });
        expect(await found({ githubVisible: false, text: 'large sites' })).toEqual({ keys: [typed], total: 1 });
        expect(await found({ githubVisible: true, text: '86421' })).toEqual({ keys: [older], total: 1 });
        expect(await found({ githubVisible: true, text: '86422' })).toEqual({ keys: [newer], total: 1 });
      });
    },
  );

  test.concurrent('updatedSince keeps tickets created or changed at or after the instant', async () => {
    await withTickets({}, async ({ auth, deps, admin }) => {
      const base = auth.clock.now();
      const at = (minutes: number) => clockAt(auth.clock, base.add({ minutes }));
      const old = await created({ ...deps, clock: at(-120) }, admin, 'Old and untouched');
      const touched = await created({ ...deps, clock: at(-120) }, admin, 'Old but touched');
      const fresh = await created({ ...deps, clock: at(-5) }, admin, 'Fresh');
      await updateFields({ ...deps, clock: at(-1) }, { key: touched.key, patch: { severity: 'S3' }, actor: admin });

      const result = await listTickets(deps, { ...LIST_DEFAULTS, updatedSince: base.subtract({ minutes: 10 }) });

      expect(result.tickets.map((ticket) => ticket.key).sort()).toEqual([fresh.key, touched.key].sort());
      expect(result.tickets.map((ticket) => ticket.key)).not.toContain(old.key);
    });
  });

  test.concurrent('sorts by an allow-listed field and pages with a stable total', async () => {
    await withTickets({}, async ({ deps, admin }) => {
      const made = [];
      for (const [title, severity] of [
        ['a', 'S3'],
        ['b', 'S1'],
        ['c', 'S4'],
        ['d', 'S2'],
      ] as const) {
        const ticket = await created(deps, admin, title);
        await updateFields(deps, { key: ticket.key, patch: { severity }, actor: admin });
        made.push(ticket);
      }

      const bySeverity = await listTickets(deps, { ...LIST_DEFAULTS, sort: 'severity', direction: 'asc' });
      const page = await listTickets(deps, { ...LIST_DEFAULTS, sort: 'key', direction: 'asc', limit: 2, offset: 2 });

      expect(bySeverity.tickets.map((ticket) => ticket.title)).toEqual(['b', 'd', 'a', 'c']);
      expect(page.total).toBe(4);
      expect(page.tickets.map((ticket) => ticket.key)).toEqual(made.slice(2).map((ticket) => ticket.key));
    });
  });
});

const SHOP = 'acme/shop';
const KIOSK = 'acme/kiosk';

type MirroredIssue = {
  repo: string;
  number: number;
  title: string;
  publication?: 'live' | 'none' | 'failed' | 'removed';
};

async function mirroredIssue(deps: TicketDeps, issue: MirroredIssue): Promise<{ key: string; id: string }> {
  const result = await createTicket(deps, {
    source: 'github',
    fields: { title: issue.title },
    actor: GITHUB_MIRROR_ACTOR,
    github: {
      repo: issue.repo,
      issueNumber: issue.number,
      issueUrl: `https://github.com/${issue.repo}/issues/${issue.number}`,
      labels: ['Hotfix'],
      updatedAt: deps.clock.nowDate(),
    },
  });
  if (result.status !== 'created') throw new Error(result.status);
  const kind = issue.publication ?? 'live';
  if (kind !== 'none') {
    const now = deps.clock.nowDate();
    await deps.db.insert(issuePublications).values({
      id: deps.ids.generate(),
      ticketId: result.ticket.id,
      issueNumber: issue.number,
      issueNodeId: nodeIdOf(issue.repo, issue.number),
      repo: issue.repo,
      lastError: kind === 'failed' ? 'could not publish' : null,
      deletedAt: kind === 'removed' ? now : null,
      createdAt: now,
      createdBy: 'github',
    });
  }
  return { key: result.ticket.key, id: result.ticket.id };
}

function nodeIdOf(repo: string, number: number): string {
  return `I_${repo}_${number}`;
}

function hitOf(repo: string, number: number, nodeId: string = nodeIdOf(repo, number)) {
  return { repo, number, nodeId };
}

function scriptedSearch(result: BodySearchResult): {
  bodySearch: IssueBodySearch;
  requests: { text: string; repos: readonly string[] }[];
} {
  const requests: { text: string; repos: readonly string[] }[] = [];
  return {
    requests,
    bodySearch: {
      search: async (request) => {
        requests.push({ text: request.text, repos: [...request.repos] });
        return result;
      },
    },
  };
}

describe('searchTickets: the words of a mirrored GitHub issue', () => {
  const TEAM: TicketListQuery = { ...LIST_DEFAULTS, githubVisible: true, text: 'nightly export' };

  async function found(
    deps: TicketDeps,
    script: BodySearchResult,
    query: Partial<TicketListQuery> = {},
  ): Promise<{ keys: string[]; total: number; coverage: string | null; asked: readonly string[][] }> {
    const { bodySearch, requests } = scriptedSearch(script);
    const result = await searchTickets({ ...deps, bodySearch }, { ...TEAM, ...query });
    return {
      keys: result.tickets.map((ticket) => ticket.key).sort(),
      total: result.total,
      coverage: result.githubBodySearch,
      asked: requests.map((request) => [request.text, ...[...request.repos].sort()]),
    };
  }

  test.concurrent('finds a mirrored issue whose body GitHub matched, and only that one', async () => {
    await withTickets({}, async ({ deps }) => {
      const slow = await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Export is slow' });
      await mirroredIssue(deps, { repo: SHOP, number: 8, title: 'Login redirect' });

      const result = await found(deps, { coverage: 'complete', hits: [hitOf(SHOP, 7)] });

      expect(result).toEqual({
        keys: [slow.key],
        total: 1,
        coverage: 'complete',
        asked: [['nightly export', SHOP]],
      });
    });
  });

  test.concurrent('an issue is told apart by repository and number, not by number alone', async () => {
    await withTickets({}, async ({ deps }) => {
      await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Shop seven' });
      const kiosk = await mirroredIssue(deps, { repo: KIOSK, number: 7, title: 'Kiosk seven' });
      await mirroredIssue(deps, { repo: SHOP, number: 8, title: 'Shop eight' });
      const kioskEight = await mirroredIssue(deps, { repo: KIOSK, number: 8, title: 'Kiosk eight' });

      const result = await found(deps, { coverage: 'complete', hits: [hitOf(KIOSK, 7), hitOf(KIOSK, 8)] });

      expect([...result.keys].sort()).toEqual([kiosk.key, kioskEight.key].sort());
      expect(result.asked).toEqual([['nightly export', KIOSK, SHOP]]);
    });
  });

  test.concurrent('the repository of a hit matches whatever its case', async () => {
    await withTickets({}, async ({ deps }) => {
      const kiosk = await mirroredIssue(deps, { repo: 'Acme/Kiosk', number: 7, title: 'Kiosk seven' });

      const result = await found(deps, {
        coverage: 'complete',
        hits: [{ repo: 'acme/kiosk', number: 7, nodeId: nodeIdOf('Acme/Kiosk', 7) }],
      });

      expect(result.keys).toEqual([kiosk.key]);
    });
  });

  test.concurrent('a match upstream with no mirrored ticket, or with another node id, finds nothing', async () => {
    await withTickets({}, async ({ deps }) => {
      await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Export is slow' });

      const unknownIssue = await found(deps, { coverage: 'complete', hits: [hitOf(SHOP, 99)] });
      const recycledNumber = await found(deps, {
        coverage: 'complete',
        hits: [hitOf(SHOP, 7, 'I_some_other_issue')],
      });

      expect(unknownIssue).toMatchObject({ keys: [], total: 0, coverage: 'complete' });
      expect(recycledNumber).toMatchObject({ keys: [], total: 0, coverage: 'complete' });
    });
  });

  test.concurrent('a mirror that is not live does not match through its body', async () => {
    await withTickets({}, async ({ deps }) => {
      const live = await mirroredIssue(deps, { repo: SHOP, number: 1, title: 'Live mirror' });
      await mirroredIssue(deps, { repo: SHOP, number: 3, title: 'Failed', publication: 'failed' });
      await mirroredIssue(deps, { repo: SHOP, number: 4, title: 'Removed', publication: 'removed' });
      await mirroredIssue(deps, { repo: SHOP, number: 5, title: 'No publication', publication: 'none' });

      const result = await found(deps, {
        coverage: 'complete',
        hits: [1, 3, 4, 5].map((number) => hitOf(SHOP, number)),
      });

      expect(result.keys).toEqual([live.key]);
    });
  });

  test.concurrent('the Desk fields still match: title, summary and key, whether or not GitHub answered', async () => {
    await withTickets({}, async ({ deps, admin }) => {
      const mirrored = await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Nightly export stalls' });
      const typed = await created(deps, admin, 'Report');
      await updateFields(deps, { key: typed.key, patch: { summary: 'The nightly export is wrong' }, actor: admin });
      await created(deps, admin, 'Unrelated');

      const unavailable = await found(deps, { coverage: 'unavailable', hits: [] });
      const rateLimited = await found(deps, { coverage: 'rate_limited', hits: [] });
      const byKey = await found(deps, { coverage: 'complete', hits: [] }, { text: mirrored.key.toLowerCase() });

      expect(unavailable).toMatchObject({ keys: [mirrored.key, typed.key].sort(), coverage: 'unavailable' });
      expect(rateLimited).toMatchObject({ keys: [mirrored.key, typed.key].sort(), coverage: 'rate_limited' });
      expect(byKey).toMatchObject({ keys: [mirrored.key], total: 1 });
    });
  });

  test.concurrent('a ticket that matches by its title and by its body is listed and counted once', async () => {
    await withTickets({}, async ({ deps }) => {
      const both = await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Nightly export stalls' });

      const result = await found(deps, { coverage: 'complete', hits: [hitOf(SHOP, 7)] });

      expect(result).toMatchObject({ keys: [both.key], total: 1 });
    });
  });

  test.concurrent('pages with a stable total, each ticket on one page only', async () => {
    await withTickets({}, async ({ deps }) => {
      const mirrored = [];
      for (const number of [1, 2, 3]) {
        mirrored.push(await mirroredIssue(deps, { repo: SHOP, number, title: `Issue ${number}` }));
      }
      const hits = [1, 2, 3].map((number) => hitOf(SHOP, number));

      const pages = [];
      for (const offset of [0, 1, 2, 3]) {
        const { bodySearch } = scriptedSearch({ coverage: 'complete', hits });
        pages.push(
          await searchTickets({ ...deps, bodySearch }, { ...TEAM, sort: 'key', direction: 'asc', limit: 1, offset }),
        );
      }

      expect(pages.map((page) => page.total)).toEqual([3, 3, 3, 3]);
      expect(pages.map((page) => page.tickets.map((ticket) => ticket.key))).toEqual([
        [mirrored[0]?.key],
        [mirrored[1]?.key],
        [mirrored[2]?.key],
        [],
      ]);
    });
  });

  test.concurrent('asks only about the repositories of the tickets the other filters keep', async () => {
    await withTickets({}, async ({ deps, admin, member }) => {
      await mirroredIssue(deps, { repo: SHOP, number: 1, title: 'Shop one' });
      const kiosk = await mirroredIssue(deps, { repo: KIOSK, number: 1, title: 'Kiosk one' });
      await updateFields(deps, { key: kiosk.key, patch: { assigneeUserId: member.userId }, actor: admin });

      const result = await found(
        deps,
        { coverage: 'complete', hits: [hitOf(KIOSK, 1)] },
        { assigneeUserId: member.userId },
      );

      expect(result).toMatchObject({ keys: [kiosk.key], total: 1 });
      expect(result.asked).toEqual([['nightly export', KIOSK]]);
    });
  });

  test.concurrent('with no mirrored ticket to ask about it does not read GitHub and says complete', async () => {
    await withTickets({}, async ({ deps, admin }) => {
      await created(deps, admin, 'Nightly export by hand');
      await mirroredIssue(deps, { repo: SHOP, number: 3, title: 'Not live', publication: 'failed' });

      const result = await found(deps, { coverage: 'partial', hits: [hitOf(SHOP, 3)] });

      expect(result).toMatchObject({ total: 1, coverage: 'complete', asked: [] });
    });
  });

  test.concurrent(
    'outside the team, with no text, or for another source, GitHub is not read and no coverage is told',
    async () => {
      await withTickets({}, async ({ deps, admin }) => {
        await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Export is slow' });
        const typed = await created(deps, admin, 'Nightly export by hand');
        const script: BodySearchResult = { coverage: 'complete', hits: [hitOf(SHOP, 7)] };

        const outsider = await found(deps, script, { githubVisible: false });
        const unspecified = await found(deps, script, { githubVisible: undefined });
        const blank = await found(deps, script, { text: '   ' });
        const noText = await found(deps, script, { text: undefined });
        const errorsOnly = await found(deps, script, { source: 'error' });
        const deskOnly = await found(deps, script, { source: 'desk' });

        expect(outsider).toEqual({ keys: [typed.key], total: 1, coverage: null, asked: [] });
        expect(unspecified).toMatchObject({ keys: [typed.key], coverage: null, asked: [] });
        expect(blank).toMatchObject({ total: 2, coverage: null, asked: [] });
        expect(noText).toMatchObject({ total: 2, coverage: null, asked: [] });
        expect(errorsOnly).toMatchObject({ keys: [], coverage: null, asked: [] });
        expect(deskOnly).toMatchObject({ keys: [typed.key], coverage: null, asked: [] });
      });
    },
  );

  test.concurrent('without a body search configured it lists as before and says nothing about coverage', async () => {
    await withTickets({}, async ({ deps }) => {
      const mirrored = await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Nightly export stalls' });

      const result = await searchTickets(deps, TEAM);

      expect(result.tickets.map((ticket) => ticket.key)).toEqual([mirrored.key]);
      expect(result.githubBodySearch).toBeNull();
    });
  });

  test.concurrent('searching never writes: the tickets and publications are the same afterwards', async () => {
    await withTickets({}, async ({ deps }) => {
      await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Export is slow' });
      const before = JSON.stringify([
        await deps.db.select().from(tickets),
        await deps.db.select().from(issuePublications),
        await deps.db.select().from(ticketHistory),
        await deps.db.select().from(ticketComments),
      ]);

      await found(deps, { coverage: 'complete', hits: [hitOf(SHOP, 7)] });

      const after = JSON.stringify([
        await deps.db.select().from(tickets),
        await deps.db.select().from(issuePublications),
        await deps.db.select().from(ticketHistory),
        await deps.db.select().from(ticketComments),
      ]);
      expect(after).toBe(before);
    });
  });
});

describe('searchTickets: the board view', () => {
  test.concurrent('reads the Desk labels only and matches the key the way the board does', async () => {
    await withTickets({}, async ({ deps, admin }) => {
      const mirrored = await mirroredIssue(deps, { repo: SHOP, number: 7, title: 'Mirrored' });
      const labelled = await created(deps, admin, 'Labelled');
      await updateFields(deps, { key: labelled.key, patch: { labels: ['hotfix'] }, actor: admin });
      const keys = async (query: Partial<TicketListQuery>) =>
        (await searchTickets(deps, { ...LIST_DEFAULTS, ...query })).tickets.map((ticket) => ticket.key).sort();

      expect(await keys({ label: 'hotfix' })).toEqual([mirrored.key, labelled.key].sort());
      expect(await keys({ label: 'hotfix', boardView: true })).toEqual([labelled.key]);
      expect(await keys({ text: `tri-${labelled.key.slice('DESK-'.length)}`, boardView: true })).toEqual([]);
      expect(await keys({ text: labelled.key.toLowerCase(), boardView: true })).toEqual([labelled.key]);
    });
  });
});

const AGENT_ACTOR: TicketActor = { kind: 'agent', userId: null, via: 'job', canForce: false };

async function commentBy(deps: TicketDeps, key: string, actor: TicketActor, body: string): Promise<string> {
  const result = await addComment(deps, { key, body, kind: 'comment', actor });
  if (result.status !== 'created') throw new Error(`addComment: ${result.status}`);
  return result.comment.id;
}

async function commentRow(deps: TicketDeps, commentId: string) {
  const [row] = await deps.db.select().from(ticketComments).where(eq(ticketComments.id, commentId));
  if (row === undefined) throw new Error('comment row missing');
  return row;
}

async function historyFields(deps: TicketDeps, ticketId: string): Promise<string[]> {
  return (await historyOf(deps, ticketId)).map((row) => row.field);
}

async function blockedOnLocks(db: TicketDeps['db']): Promise<number> {
  const [row] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
  );
  return row?.n ?? 0;
}

describe('editComment', () => {
  test.concurrent(
    'the author edits before any reply: the body, editedAt, the history row with the previous text and the ticket stamp change',
    async () => {
      await withTickets({}, async ({ deps, member }) => {
        const ticket = await created(deps, member, 'Editable thread');
        const commentId = await commentBy(deps, ticket.key, member, 'First draft');
        const untouched = await getTicket(deps, ticket.key);

        const result = await editComment(deps, { key: ticket.key, commentId, body: 'Second draft', actor: member });
        const detail = await getTicket(deps, ticket.key);
        const row = await commentRow(deps, commentId);
        const history = (await historyOf(deps, ticket.id)).at(-1);

        expect(untouched?.comments.map((item) => item.editedAt)).toEqual([null]);
        expect(result).toMatchObject({
          status: 'edited',
          comment: { id: commentId, body: 'Second draft', kind: 'comment', author: { handle: 'bob' } },
        });
        expect(result.status === 'edited' && result.comment.editedAt).toEqual(expect.any(String));
        expect(detail?.comments).toEqual([expect.objectContaining({ id: commentId, body: 'Second draft' })]);
        expect(detail?.comments[0]?.editedAt).toBe(result.status === 'edited' ? result.comment.editedAt : null);
        expect([row.updatedBy, row.authorUserId, row.createdBy]).toEqual([member.userId, member.userId, member.userId]);
        expect(row.updatedAt).not.toBeNull();
        expect(history).toMatchObject({
          field: 'comment_edited',
          fromValue: { commentId, body: 'First draft' },
          toValue: { commentId },
          actorUserId: member.userId,
          via: 'ui',
          forced: false,
        });
        expect(detail?.updatedBy).toBe(member.userId);
        expect(await historyFields(deps, ticket.id)).toEqual(['created', 'comment', 'comment_edited']);
      });
    },
  );

  test.concurrent('another person replying after the comment locks it, and the refusal changes nothing', async () => {
    await withTickets({}, async ({ deps, admin, member }) => {
      const ticket = await created(deps, member, 'Locked thread');
      const commentId = await commentBy(deps, ticket.key, member, 'Original question');
      await commentBy(deps, ticket.key, admin, 'Answer from alice');

      const result = await editComment(deps, { key: ticket.key, commentId, body: 'Reworded', actor: member });

      expect(result).toEqual({ status: 'comment_has_reply' });
      expect((await commentRow(deps, commentId)).body).toBe('Original question');
      expect((await commentRow(deps, commentId)).updatedAt).toBeNull();
      expect(await historyFields(deps, ticket.id)).toEqual(['created', 'comment', 'comment']);
    });
  });

  test.concurrent(
    'the own follow-ups of the author and the earlier comments of others do not lock it, and an agent, system or GitHub comment after it does',
    async () => {
      await withTickets({}, async ({ deps, admin, member }) => {
        const ticket = await created(deps, member, 'Mixed thread');
        await commentBy(deps, ticket.key, admin, 'Earlier note from alice');
        const first = await commentBy(deps, ticket.key, member, 'First');
        await commentBy(deps, ticket.key, member, 'Second, posted right after');
        const edit = (body: string) => editComment(deps, { key: ticket.key, commentId: first, body, actor: member });

        const afterOwnFollowUp = await edit('First, fixed');
        await commentBy(deps, ticket.key, AGENT_ACTOR, 'Agent note');
        const afterAgent = await edit('First, fixed again');

        expect(afterOwnFollowUp).toMatchObject({ status: 'edited', comment: { body: 'First, fixed' } });
        expect(afterAgent).toEqual({ status: 'comment_has_reply' });
        for (const reply of [SYSTEM_JOB_ACTOR, GITHUB_MIRROR_ACTOR]) {
          const other = await created(deps, member, `Thread with a ${reply.kind} reply`);
          const id = await commentBy(deps, other.key, member, 'Mine');
          await commentBy(deps, other.key, reply, 'Not a person');
          expect(await editComment(deps, { key: other.key, commentId: id, body: 'Changed', actor: member })).toEqual({
            status: 'comment_has_reply',
          });
        }
      });
    },
  );

  test.concurrent(
    'only the author edits: not an admin, not another member, and never an agent, system or GitHub comment',
    async () => {
      await withTickets({}, async ({ auth, deps, admin, member }) => {
        const ticket = await created(deps, member, 'Authorship');
        const carol: TicketActor = {
          kind: 'user',
          userId: await insertUser(auth, { login: 'carol', role: 'member' }),
          via: 'api',
          canForce: false,
        };
        const mine = await commentBy(deps, ticket.key, member, 'Bob wrote this');
        const foreign = [AGENT_ACTOR, SYSTEM_JOB_ACTOR, GITHUB_MIRROR_ACTOR];
        const foreignIds: string[] = [];
        for (const actor of foreign) foreignIds.push(await commentBy(deps, ticket.key, actor, `By ${actor.kind}`));
        const attempt = (commentId: string, actor: TicketActor) =>
          editComment(deps, { key: ticket.key, commentId, body: 'Overwritten', actor });

        const outcomes = [
          await attempt(mine, admin),
          await attempt(mine, carol),
          await attempt(mine, SYSTEM_JOB_ACTOR),
          ...(await Promise.all(foreignIds.map((id) => attempt(id, member)))),
          ...(await Promise.all(foreignIds.map((id) => attempt(id, admin)))),
        ];

        expect(outcomes.map((outcome) => outcome.status)).toEqual(outcomes.map(() => 'not_comment_author'));
        expect((await getTicket(deps, ticket.key))?.comments.map((item) => [item.body, item.editedAt])).toEqual([
          ['Bob wrote this', null],
          ['By agent', null],
          ['By system', null],
          ['By github', null],
        ]);
        expect(await historyFields(deps, ticket.id)).not.toContain('comment_edited');
      });
    },
  );

  test.concurrent('a body equal to the stored one is a no-op: no history row, no stamp, no editedAt', async () => {
    await withTickets({}, async ({ deps, member }) => {
      const ticket = await created(deps, member, 'Same text');
      const commentId = await commentBy(deps, ticket.key, member, 'Unchanged text');
      const before = await getTicket(deps, ticket.key);

      const result = await editComment(deps, { key: ticket.key, commentId, body: 'Unchanged text', actor: member });
      const after = await getTicket(deps, ticket.key);

      expect(result).toMatchObject({ status: 'unchanged', comment: { id: commentId, editedAt: null } });
      expect(await historyFields(deps, ticket.id)).toEqual(['created', 'comment']);
      expect((await commentRow(deps, commentId)).updatedAt).toBeNull();
      expect(after?.updatedAt).toBe(before?.updatedAt);
    });
  });

  test.concurrent(
    'an unknown ticket, a malformed key, an unknown comment id, a comment of another ticket and a deleted comment are not found',
    async () => {
      await withTickets({}, async ({ deps, member }) => {
        const ticket = await created(deps, member, 'Has the comment');
        const other = await created(deps, member, 'Has none of it');
        const commentId = await commentBy(deps, ticket.key, member, 'Lives on the first ticket');
        const edit = (key: string, id: string) => editComment(deps, { key, commentId: id, body: 'New', actor: member });

        const unknownTicket = await edit('DESK-99999', commentId);
        const malformedKey = await edit('not a key', commentId);
        const unknownComment = await edit(ticket.key, 'no-such-comment');
        const elsewhere = await edit(other.key, commentId);
        await deps.db
          .update(ticketComments)
          .set({ deletedAt: deps.clock.nowDate(), deletedBy: 'test' })
          .where(eq(ticketComments.id, commentId));
        const deleted = await edit(ticket.key, commentId);

        expect([unknownTicket, malformedKey, unknownComment, elsewhere, deleted]).toEqual([
          { status: 'not_found' },
          { status: 'not_found' },
          { status: 'comment_not_found' },
          { status: 'comment_not_found' },
          { status: 'comment_not_found' },
        ]);
      });
    },
  );

  test.concurrent('a deleted reply no longer locks the comment', async () => {
    await withTickets({}, async ({ deps, admin, member }) => {
      const ticket = await created(deps, member, 'Reply withdrawn');
      const commentId = await commentBy(deps, ticket.key, member, 'Question');
      const replyId = await commentBy(deps, ticket.key, admin, 'Answer');
      await deps.db
        .update(ticketComments)
        .set({ deletedAt: deps.clock.nowDate(), deletedBy: 'test' })
        .where(eq(ticketComments.id, replyId));

      const result = await editComment(deps, { key: ticket.key, commentId, body: 'Question, reworded', actor: member });

      expect(result).toMatchObject({ status: 'edited' });
    });
  });

  test.concurrent('a reply is ordered by time and then by id, so one in the same instant still counts', async () => {
    await withTickets({}, async ({ auth, deps, admin, member }) => {
      const ticket = await created(deps, member, 'Same instant');
      const frozen = { ...deps, clock: clockAt(auth.clock, auth.clock.now()) };
      const commentId = await commentBy(frozen, ticket.key, member, 'Posted at T');
      await commentBy(frozen, ticket.key, admin, 'Also posted at T');

      const result = await editComment(frozen, { key: ticket.key, commentId, body: 'Reworded', actor: member });

      expect(result).toEqual({ status: 'comment_has_reply' });
    });
  });

  test.concurrent(
    'a reply queued behind the lock before an edit wins, and an edit queued first wins, each as one outcome',
    async ({ expect: scoped }) => {
      await withTickets({}, async ({ deps, admin, member }) => {
        const queue = async (ticketId: string, first: 'edit' | 'reply', commentId: string, key: string) => {
          const edit = () => editComment(deps, { key, commentId, body: 'Reworded', actor: member });
          const reply = () => addComment(deps, { key, body: 'Reply from alice', kind: 'comment', actor: admin });
          const steps = first === 'edit' ? [edit, reply] : [reply, edit];
          const [firstStep, secondStep] = steps;
          return deps.db.transaction(async (tx) => {
            await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, ticketId)).for('update');
            const started = [];
            for (const step of [firstStep, secondStep]) {
              started.push(step?.());
              await scoped.poll(() => blockedOnLocks(deps.db)).toBe(started.length);
            }
            return started;
          });
        };

        const editFirst = await created(deps, member, 'Edit queued first');
        const editFirstId = await commentBy(deps, editFirst.key, member, 'Draft');
        const [editFirstEdit, editFirstReply] = await queue(editFirst.id, 'edit', editFirstId, editFirst.key);

        const replyFirst = await created(deps, member, 'Reply queued first');
        const replyFirstId = await commentBy(deps, replyFirst.key, member, 'Draft');
        const [replyFirstReply, replyFirstEdit] = await queue(replyFirst.id, 'reply', replyFirstId, replyFirst.key);

        expect(await editFirstEdit).toMatchObject({ status: 'edited' });
        expect(await editFirstReply).toMatchObject({ status: 'created' });
        expect((await commentRow(deps, editFirstId)).body).toBe('Reworded');
        expect(await historyFields(deps, editFirst.id)).toEqual(['created', 'comment', 'comment_edited', 'comment']);

        expect(await replyFirstReply).toMatchObject({ status: 'created' });
        expect(await replyFirstEdit).toEqual({ status: 'comment_has_reply' });
        expect((await commentRow(deps, replyFirstId)).body).toBe('Draft');
        expect(await historyFields(deps, replyFirst.id)).toEqual(['created', 'comment', 'comment']);
      });
    },
  );

  test.concurrent('an edit racing a reply by another person ends in exactly one consistent outcome', async () => {
    await withTickets({}, async ({ deps, admin, member }) => {
      const rounds = await Promise.all(
        Array.from({ length: 6 }, async (_, round) => {
          const ticket = await created(deps, member, `Race ${round}`);
          const commentId = await commentBy(deps, ticket.key, member, 'Draft');
          const [edit, reply] = await Promise.all([
            editComment(deps, { key: ticket.key, commentId, body: 'Reworded', actor: member }),
            addComment(deps, { key: ticket.key, body: 'Reply from alice', kind: 'comment', actor: admin }),
          ]);
          return { ticket, commentId, edit, reply };
        }),
      );

      for (const { ticket, commentId, edit, reply } of rounds) {
        const fields = await historyFields(deps, ticket.id);
        expect(reply.status).toBe('created');
        if (edit.status === 'edited') {
          expect((await commentRow(deps, commentId)).body).toBe('Reworded');
          expect(fields).toEqual(['created', 'comment', 'comment_edited', 'comment']);
        } else {
          expect(edit).toEqual({ status: 'comment_has_reply' });
          expect((await commentRow(deps, commentId)).body).toBe('Draft');
          expect(fields).toEqual(['created', 'comment', 'comment']);
        }
      }
    });
  });
});

async function excludeLabel(deps: TicketDeps, label: string): Promise<void> {
  await deps.db.insert(releaseTrackingRules).values({
    id: deps.ids.generate(),
    position: 1,
    outcome: 'untracked',
    labels: [label],
    createdAt: deps.clock.nowDate(),
    createdBy: 'test',
  });
}

describe('the release tracking read model', () => {
  test.concurrent('a ticket shows its verdict, the rule behind it and the person behind an override', async () => {
    await withTickets({}, async ({ auth, deps, admin, member }) => {
      const plain = await created(deps, admin, 'Plain');
      const chore = await created(deps, admin, 'Chore');
      await updateFields(deps, { key: chore.key, patch: { labels: ['No-Release'] }, actor: admin });
      await excludeLabel(deps, 'no-release');

      const ruled = await getTicket(deps, chore.key);
      await updateFields(deps, { key: chore.key, patch: { releaseTracking: 'tracked' }, actor: member });
      const forced = await getTicket(deps, chore.key);
      const overrideRow = (await historyOf(deps, chore.id)).filter((row) => row.field === 'releaseTracking').at(-1);
      await updateFields(deps, { key: chore.key, patch: { releaseTracking: 'auto' }, actor: member });
      const cleared = await getTicket(deps, chore.key);

      expect(plain.releaseTracking).toBe('auto');
      expect(plain.releaseTracked).toEqual({
        tracked: true,
        by: 'default',
        rulePosition: null,
        ruleSummary: null,
        note: null,
      });
      expect(plain.releaseTrackingBy).toBeNull();
      expect(ruled).toMatchObject({
        releaseTracking: 'auto',
        releaseTracked: { tracked: false, by: 'rule', rulePosition: 1, ruleSummary: 'label no-release' },
        releaseTrackingBy: null,
      });
      expect(forced).toMatchObject({
        releaseTracking: 'tracked',
        releaseTracked: { tracked: true, by: 'override', rulePosition: null, ruleSummary: null },
      });
      expect(forced?.releaseTrackingBy).toEqual({
        handle: 'bob',
        at: auth.clock.fromDate(overrideRow?.createdAt ?? new Date(0)).toString(),
      });
      expect(cleared).toMatchObject({ releaseTracking: 'auto', releaseTrackingBy: null });
      expect(cleared?.releaseTracked.by).toBe('rule');
      const history = (await historyOf(deps, chore.id)).filter((row) => row.field === 'releaseTracking');
      expect(history.map((row) => [row.fromValue, row.toValue])).toEqual([
        ['auto', 'tracked'],
        ['tracked', 'auto'],
      ]);
    });
  });

  test.concurrent('listTickets filters by the verdict and by the board visibility of the status', async () => {
    await withTickets({}, async ({ deps, admin }) => {
      const labelled = await created(deps, admin, 'Labelled');
      const forced = await created(deps, admin, 'Forced');
      const ships = await created(deps, admin, 'Ships');
      await updateFields(deps, { key: labelled.key, patch: { labels: ['no-release'] }, actor: admin });
      await updateFields(deps, { key: forced.key, patch: { releaseTracking: 'untracked' }, actor: admin });
      await excludeLabel(deps, 'no-release');
      const workflow = await loadWorkflow(deps.db);
      const statuses: StatusInput[] = [
        ...workflow.statuses.map(
          ({ key, name, category, color, isInitial, isTerminal, lifecycleRole, boardVisibility }) => ({
            key,
            name,
            category,
            color,
            isInitial,
            isTerminal,
            lifecycleRole,
            boardVisibility,
          }),
        ),
        {
          key: 'shelved',
          name: 'Shelved',
          category: 'done',
          color: '#94a3b8',
          isInitial: false,
          isTerminal: true,
          lifecycleRole: null,
          boardVisibility: 'archive',
        },
      ];
      expect((await replaceStatuses(deps, { statuses, actor: admin })).status).toBe('ok');
      await moveTicket(deps, { key: ships.key, to: 'shelved', force: true, comment: null, actor: admin });

      const list = async (query: Partial<TicketListQuery>) => listTickets(deps, { ...LIST_DEFAULTS, ...query });
      const keys = async (query: Partial<TicketListQuery>) =>
        (await list(query)).tickets.map((ticket) => ticket.key).sort();

      expect(await keys({ releaseTracked: false })).toEqual([labelled.key, forced.key].sort());
      expect(await keys({ releaseTracked: true })).toEqual([ships.key]);
      expect((await list({ releaseTracked: false, limit: 1 })).total).toBe(2);
      expect(await keys({ boardVisibility: 'archive' })).toEqual([ships.key]);
      expect(await keys({ boardVisibility: 'column' })).toEqual([labelled.key, forced.key].sort());
      expect(await keys({ boardVisibility: 'column', releaseTracked: true })).toEqual([]);
    });
  });
});

describe('updateFields and the tracking inputs', () => {
  type Seen = TrackingInputsChangedEvent & { storedLabels: string[] };

  test.concurrent('emits once after commit when labels or the override change, and for nothing else', async () => {
    await withTickets({}, async ({ deps, admin, member }) => {
      const seen: Seen[] = [];
      deps.events.onTrackingInputsChanged(async (event) => {
        const [row] = await deps.db
          .select({ labels: tickets.labels })
          .from(tickets)
          .where(eq(tickets.id, event.ticketId));
        seen.push({ ...event, storedLabels: row?.labels ?? [] });
      });
      const ticket = await created(deps, admin, 'Watched');

      await updateFields(deps, { key: ticket.key, patch: { title: 'Renamed', severity: 'S2' }, actor: admin });
      const none = seen.length;
      await updateFields(deps, { key: ticket.key, patch: { labels: ['b', 'a'] }, actor: member });
      await updateFields(deps, { key: ticket.key, patch: { labels: ['a', 'b'] }, actor: member });
      await updateFields(deps, {
        key: ticket.key,
        patch: { releaseTracking: 'untracked', labels: ['c'] },
        actor: admin,
      });
      await updateFields(deps, { key: ticket.key, patch: { releaseTracking: 'untracked' }, actor: admin });

      expect(none).toBe(0);
      expect(seen.map((event) => [event.ticketKey, event.actor.userId, event.storedLabels])).toEqual([
        [ticket.key, member.userId, ['a', 'b']],
        [ticket.key, admin.userId, ['c']],
      ]);
      expect(seen.every((event) => event.ticketId === ticket.id)).toBe(true);
    });
  });

  test.concurrent('a failing listener is reported and does not fail the update', async () => {
    await withTickets({}, async ({ deps, admin }) => {
      const errors: unknown[] = [];
      const own: TicketDeps = {
        ...deps,
        events: createTicketEvents({ onListenerError: (error) => errors.push(error) }),
      };
      own.events.onTrackingInputsChanged(() => {
        throw new Error('close exploded');
      });
      const ticket = await created(own, admin, 'Listener fails');

      const result = await updateFields(own, { key: ticket.key, patch: { labels: ['x'] }, actor: admin });

      expect(result).toMatchObject({ status: 'updated', changed: ['labels'] });
      expect(errors).toHaveLength(1);
      const [row] = await own.db.select({ labels: tickets.labels }).from(tickets).where(eq(tickets.id, ticket.id));
      expect(row?.labels).toEqual(['x']);
    });
  });
});

describe('the author of a ticket', () => {
  const githubIssue = (authorLogin?: string | null) => ({
    repo: 'acme/shop',
    issueNumber: 5,
    issueUrl: 'https://github.com/acme/shop/issues/5',
    labels: [],
    updatedAt: new Date('2026-11-13T08:00:00Z'),
    ...(authorLogin === undefined ? {} : { authorLogin }),
  });

  test.concurrent(
    'getTicket and listTickets answer who filed it: a person, the system, the agent and a mirrored GitHub issue',
    async () => {
      await withTickets({}, async ({ auth, deps, member }) => {
        const carolId = await insertUser(auth, { login: 'carol', role: 'member', verified: true });
        const carol: TicketActor = { kind: 'user', userId: carolId, via: 'ui', canForce: false };
        const agent: TicketActor = { kind: 'agent', userId: null, via: 'job', canForce: false };
        const verified = await created(deps, carol, 'Filed by a person who signed in');
        const unverified = await created(deps, member, 'Filed by a person nobody confirmed');
        const system = await created(deps, SYSTEM_JOB_ACTOR, 'Filed by the error scan');
        const triaged = await created(deps, agent, 'Filed by the triage agent');
        const mirrored = await createTicket(deps, {
          source: 'github',
          fields: { title: 'Mirrored issue' },
          actor: GITHUB_MIRROR_ACTOR,
          github: githubIssue('Carol'),
        });
        if (mirrored.status !== 'created') throw new Error(mirrored.status);
        const expected = new Map<string, unknown>([
          [verified.key, { kind: 'user', userId: carolId, handle: 'carol', githubLogin: 'carol', via: 'ui' }],
          [
            unverified.key,
            {
              kind: 'user',
              userId: member.userId,
              handle: 'bob',
              githubLogin: null,
              via: 'ui',
            },
          ],
          [system.key, { kind: 'system', userId: null, handle: null, githubLogin: null, via: 'job' }],
          [triaged.key, { kind: 'agent', userId: null, handle: null, githubLogin: null, via: 'job' }],
          [
            mirrored.ticket.key,
            { kind: 'github', userId: carolId, handle: 'carol', githubLogin: 'Carol', via: 'github' },
          ],
        ]);

        const listed = await listTickets(deps, LIST_DEFAULTS);

        expect(listed.tickets).toHaveLength(expected.size);
        for (const [key, author] of expected) {
          expect((await getTicket(deps, key))?.author, key).toEqual(author);
          expect(listed.tickets.find((ticket) => ticket.key === key)?.author, key).toEqual(author);
        }
        expect(mirrored.ticket.author).toEqual(expected.get(mirrored.ticket.key));
        expect(verified.author).toEqual(expected.get(verified.key));
      });
    },
  );

  test.concurrent('createTicket stores the login of the GitHub author, and a ticket without one has none', async () => {
    await withTickets({}, async ({ deps }) => {
      const named = await createTicket(deps, {
        source: 'github',
        fields: { title: 'Mirrored with an author' },
        actor: GITHUB_MIRROR_ACTOR,
        github: githubIssue('octocat'),
      });
      const unnamed = await createTicket(deps, {
        source: 'github',
        fields: { title: 'Mirrored without an author' },
        actor: GITHUB_MIRROR_ACTOR,
        github: { ...githubIssue(), issueNumber: 6 },
      });
      const cleared = await createTicket(deps, {
        source: 'github',
        fields: { title: 'Mirrored with a null author' },
        actor: GITHUB_MIRROR_ACTOR,
        github: { ...githubIssue(null), issueNumber: 7 },
      });
      if (named.status !== 'created' || unnamed.status !== 'created' || cleared.status !== 'created') {
        throw new Error('not created');
      }

      const rows = await deps.db
        .select({ id: tickets.id, login: tickets.githubAuthorLogin, createdBy: tickets.createdBy })
        .from(tickets);

      expect(rows.find((row) => row.id === named.ticket.id)).toMatchObject({ login: 'octocat', createdBy: 'github' });
      expect(rows.find((row) => row.id === unnamed.ticket.id)?.login).toBeNull();
      expect(rows.find((row) => row.id === cleared.ticket.id)?.login).toBeNull();
      const mirrored = { kind: 'github', userId: null, handle: null, via: 'github' };
      expect(named.ticket.author).toEqual({ ...mirrored, githubLogin: 'octocat' });
      expect(unnamed.ticket.author).toEqual({ ...mirrored, githubLogin: null });
      expect(cleared.ticket.author).toEqual({ ...mirrored, githubLogin: null });
    });
  });
});

describe('titleWithoutIssueNumber', () => {
  test.concurrent('drops the number of both stand-in titles and leaves a typed title alone', () => {
    expect(titleWithoutIssueNumber('GitHub issue #86421')).toBe('GitHub issue');
    expect(titleWithoutIssueNumber('Issue #86421')).toBe('Issue');
    expect(titleWithoutIssueNumber('Issue #86421 breaks export')).toBe('Issue #86421 breaks export');
    expect(titleWithoutIssueNumber('Export fails since Issue #86421')).toBe('Export fails since Issue #86421');
    expect(titleWithoutIssueNumber('Issue #')).toBe('Issue #');
    expect(titleWithoutIssueNumber('issue #86421')).toBe('issue #86421');
  });
});
