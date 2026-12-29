import { notifications } from '@desk/database/schemas/notifications.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { archiveTickets } from '@desk/domain/ticket-archive.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { createTicket, moveTicket } from '@desk/domain/tickets.ts';
import { loadWorkflow, replaceStatuses, type StatusInput } from '@desk/domain/workflow.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { and, asc, eq } from 'drizzle-orm';
import { describe, test } from 'vitest';

type World = {
  deps: TicketDeps;
  alice: TicketActor;
  bob: string;
  file(title: string, status: string, extra?: { assignees?: string[]; project?: string }): Promise<string>;
  statusOf(key: string): Promise<string>;
  moves(key: string): Promise<{ from: unknown; to: unknown }[]>;
};

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    const aliceId = await insertUser(auth, { login: 'alice', role: 'admin' });
    const bob = await insertUser(auth, { login: 'bob', role: 'member' });
    const alice: TicketActor = { kind: 'user', userId: aliceId, via: 'ui', canForce: true };
    const file: World['file'] = async (title, status, extra = {}) => {
      const created = await createTicket(deps, {
        source: 'desk',
        fields: { title },
        actor: alice,
        ...(extra.assignees === undefined ? {} : { assigneeUserIds: extra.assignees }),
        ...(extra.project === undefined ? {} : { project: { key: extra.project } }),
      });
      if (created.status !== 'created') throw new Error(created.status);
      if (status !== 'backlog') {
        const moved = await moveTicket(deps, {
          key: created.ticket.key,
          to: status,
          force: true,
          comment: null,
          actor: alice,
        });
        if (moved.status !== 'moved') throw new Error(moved.status);
      }
      return created.ticket.key;
    };
    const statusOf = async (key: string) => {
      const workflow = await loadWorkflow(deps.db);
      const [row] = await deps.db.select({ statusId: tickets.statusId }).from(tickets).where(eq(tickets.key, key));
      return workflow.statuses.find((status) => status.id === row?.statusId)?.key ?? 'gone';
    };
    const moves = async (key: string) =>
      deps.db
        .select({ from: ticketHistory.fromValue, to: ticketHistory.toValue })
        .from(ticketHistory)
        .innerJoin(tickets, eq(tickets.id, ticketHistory.ticketId))
        .where(and(eq(tickets.key, key), eq(ticketHistory.field, 'status')))
        .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
    await run({ deps, alice, bob, file, statusOf, moves });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function withoutTheWayOut(world: World): Promise<void> {
  const workflow = await loadWorkflow(world.deps.db);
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
      key: 'wont-fix',
      name: 'Will not fix',
      category: 'done',
      color: '#64748b',
      isInitial: false,
      isTerminal: true,
      lifecycleRole: null,
    },
  ];
  const saved = await replaceStatuses(world.deps, { statuses, actor: world.alice });
  if (saved.status !== 'ok') throw new Error(saved.status);
}

describe('archiving closed tickets', () => {
  test.concurrent('moves each by the rules of a move and says what happened to each', async ({ expect }) => {
    await withWorld(async (world) => {
      const first = await world.file('One', 'closed', { assignees: [world.bob] });
      const second = await world.file('Two', 'closed');
      const open = await world.file('Three', 'ready');
      const put = await world.file('Four', 'archived');

      const result = await archiveTickets(world.deps, {
        keys: [first, open, second, put, first, 'DESK-999', 'nonsense'],
        actor: world.alice,
      });

      expect(result).toEqual({
        status: 'done',
        to: 'archived',
        results: [
          { key: first, outcome: 'archived', from: 'closed' },
          { key: open, outcome: 'not_closed', from: 'ready' },
          { key: second, outcome: 'archived', from: 'closed' },
          { key: put, outcome: 'already_archived', from: 'archived' },
          { key: 'DESK-999', outcome: 'not_found' },
          { key: 'nonsense', outcome: 'not_found' },
        ],
      });
      expect([await world.statusOf(first), await world.statusOf(open)]).toEqual(['archived', 'ready']);
      expect((await world.moves(first)).slice(1)).toEqual([{ from: 'closed', to: 'archived' }]);
      expect((await world.moves(put)).length).toBe(1);
    });
  });

  test.concurrent('keeps the time it was closed and tells nobody who did it', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('One', 'closed', { assignees: [world.bob] });
      const [before] = await world.deps.db.select().from(tickets).where(eq(tickets.key, key));
      await world.deps.db.delete(notifications);

      await archiveTickets(world.deps, { keys: [key], actor: world.alice });

      const [after] = await world.deps.db.select().from(tickets).where(eq(tickets.key, key));
      expect(after?.closedAt).toEqual(before?.closedAt);
      const told = await world.deps.db.select({ to: notifications.recipientUserId }).from(notifications);
      expect(told.map((row) => row.to)).toEqual([world.bob]);
    });
  });

  test.concurrent('leaves a ticket whose status does not lead to the archive', async ({ expect }) => {
    await withWorld(async (world) => {
      await withoutTheWayOut(world);
      const stuck = await world.file('One', 'wont-fix');
      const fine = await world.file('Two', 'closed');

      const result = await archiveTickets(world.deps, { keys: [stuck, fine], actor: world.alice });

      expect(result.status === 'done' && result.results).toEqual([
        { key: stuck, outcome: 'not_allowed', from: 'wont-fix' },
        { key: fine, outcome: 'archived', from: 'closed' },
      ]);
      expect(await world.statusOf(stuck)).toBe('wont-fix');
    });
  });

  test.concurrent('does not reach a ticket of a project the person cannot see', async ({ expect }) => {
    await withWorld(async (world) => {
      await insertProjects(world.deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
      const hidden = await world.file('One', 'closed', { project: 'KIOSK' });
      const access: ProjectAccess = { kind: 'projects', projectIds: new Set([await defaultProjectId(world.deps.db)]) };

      const result = await archiveTickets({ ...world.deps, access }, { keys: [hidden], actor: world.alice });

      expect(result.status === 'done' && result.results).toEqual([{ key: hidden, outcome: 'not_found' }]);
      expect(await world.statusOf(hidden)).toBe('closed');
    });
  });

  test.concurrent('says so when no status of the workflow is an archive', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('One', 'closed');
      const workflow = await loadWorkflow(world.deps.db);
      const statuses = workflow.statuses.map(
        ({ key: status, name, category, color, isInitial, isTerminal, lifecycleRole }) => ({
          key: status,
          name,
          category,
          color,
          isInitial,
          isTerminal,
          lifecycleRole,
          boardVisibility: 'column' as const,
        }),
      );
      expect((await replaceStatuses(world.deps, { statuses, actor: world.alice })).status).toBe('ok');

      expect(await archiveTickets(world.deps, { keys: [key], actor: world.alice })).toEqual({
        status: 'no_archive_status',
      });
      expect(await world.statusOf(key)).toBe('closed');
    });
  });
});
