import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { workflowTransitions } from '@desk/database/schemas/workflow-transitions.ts';
import { createTrackingSweep } from '@desk/scan/tracking-sweep.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const WORKFLOW = '/api/workflow';
const SEEDED_AT = new Date('2026-01-01T00:00:00Z');

const Workflow = z.object({
  revision: z.string(),
  statuses: z.array(z.record(z.string(), z.unknown()).and(z.object({ key: z.string(), name: z.string() }))),
  transitions: z.array(z.object({ from: z.string(), to: z.string(), name: z.string() })),
});

type Workflow = z.infer<typeof Workflow>;

const read = async (desk: DeskPair): Promise<Workflow> =>
  Workflow.parse((await desk.json(WORKFLOW, { bearer: desk.adminToken })).body);

const statusesOf = (workflow: Workflow, changes: Record<string, Record<string, unknown>> = {}) =>
  workflow.statuses.map(({ id: _id, position: _position, ...status }) => ({ ...status, ...changes[status.key] }));

const unnamed = (workflow: Workflow) => workflow.transitions.map(({ from, to }) => ({ from, to }));

const nameOf = (workflow: Workflow, from: string, to: string) =>
  workflow.transitions.find((move) => move.from === from && move.to === to)?.name;

async function seededLongAgo(desk: DeskPair): Promise<void> {
  await desk.h.db.update(workflowStatuses).set({ createdAt: SEEDED_AT });
  await desk.h.db.update(workflowTransitions).set({ createdAt: SEEDED_AT });
}

async function admin(desk: DeskPair, login: string, displayName: string): Promise<string> {
  const auth = { ...desk.h.auth, clock: desk.h.clock };
  const id = await insertUser(auth, { login, role: 'admin' });
  await desk.h.db.update(users).set({ displayName }).where(eq(users.id, id));
  return mintTokenFor(auth, id);
}

async function waitingUntracked(desk: DeskPair): Promise<{ id: string; key: string }> {
  const waiting = await desk.h.ticket({ status: 'fix-merged' });
  await desk.h.db
    .update(workflowStatuses)
    .set({ boardVisibility: 'archive' })
    .where(eq(workflowStatuses.key, 'closed'));
  await desk.h.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, waiting.id));
  return waiting;
}

async function sweep(desk: DeskPair): Promise<void> {
  const ports = { ...desk.h.ticketDeps, log: silentLog, timer: { after: () => () => undefined } };
  await createTrackingSweep(ports, { intervalMs: 1_000, batchSize: 100 }).tick();
}

describe('a workflow that somebody else saved first', () => {
  test.concurrent('says who saved it and when, over REST and MCP', async () => {
    await withDeskPair(async (desk) => {
      await seededLongAgo(desk);
      const farah = await admin(desk, 'farah', 'Farah Haddad');
      const first = await read(desk);
      const body = { revision: first.revision, statuses: statusesOf(first), transitions: first.transitions };
      const renamed = statusesOf(first, { backlog: { name: 'Inbox' } });
      desk.h.clock.advance(60_000);
      const savedAt = desk.h.clock.nowIso();
      await desk.json(WORKFLOW, { method: 'PUT', bearer: farah, body: { ...body, statuses: renamed } });
      desk.h.clock.advance(60_000);

      const viaRest = await desk.json(WORKFLOW, { method: 'PUT', bearer: desk.adminToken, body });
      const viaMcp = await desk.tool(desk.adminToken, 'set_workflow', body);
      const restRemoval = await desk.json(`${WORKFLOW}/statuses/archived?revision=${first.revision}`, {
        method: 'DELETE',
        bearer: desk.adminToken,
      });
      const mcpRemoval = await desk.tool(desk.adminToken, 'delete_workflow_status', {
        key: 'archived',
        revision: first.revision,
      });

      const named = { error: 'workflow_changed', changedBy: 'Farah Haddad', changedAt: savedAt };
      expect(viaRest).toMatchObject({ status: 409, body: named });
      expect(restRemoval).toMatchObject({ status: 409, body: named });
      expect(viaMcp).toMatchObject({ isError: true, data: named });
      expect(mcpRemoval).toMatchObject({ isError: true, data: named });
      expect((await read(desk)).statuses.map((status) => status.name)).toContain('Inbox');
    });
  });

  test.concurrent('a status deleted by somebody else names them too', async () => {
    await withDeskPair(async (desk) => {
      await seededLongAgo(desk);
      const farah = await admin(desk, 'farah', 'Farah Haddad');
      const first = await read(desk);
      desk.h.clock.advance(60_000);
      await desk.json(`${WORKFLOW}/statuses/archived?revision=${first.revision}`, { method: 'DELETE', bearer: farah });

      const stale = await desk.json(WORKFLOW, {
        method: 'PUT',
        bearer: desk.adminToken,
        body: { revision: first.revision, statuses: statusesOf(first), transitions: first.transitions },
      });

      expect(stale).toMatchObject({ status: 409, body: { error: 'workflow_changed', changedBy: 'Farah Haddad' } });
    });
  });
});

describe('a workflow that gets a status to close into', () => {
  test.concurrent('asks before waiting tickets nobody follows are closed, and nothing is stored', async () => {
    await withDeskPair(async (desk) => {
      const waiting = await waitingUntracked(desk);
      const current = await read(desk);
      const statuses = statusesOf(current, { closed: { boardVisibility: 'column' } });
      const body = { revision: current.revision, statuses, transitions: current.transitions };

      const whole = await desk.json(WORKFLOW, { method: 'PUT', bearer: desk.adminToken, body });
      const half = await desk.json(`${WORKFLOW}/statuses`, {
        method: 'PUT',
        bearer: desk.adminToken,
        body: { statuses },
      });
      const agent = await desk.tool(desk.adminToken, 'set_workflow', body);
      const member = await desk.json(WORKFLOW, {
        method: 'PUT',
        bearer: desk.memberToken,
        body: { ...body, closeTickets: true },
      });

      const asked = { error: 'closes_tickets', count: 1, tickets: [waiting.key] };
      expect(whole).toEqual({ status: 409, body: asked });
      expect(half).toEqual({ status: 409, body: asked });
      expect(agent).toMatchObject({
        isError: true,
        data: { ...asked, hint: expect.stringContaining('closeTickets: true') },
      });
      expect(member.status).toBe(403);
      expect(await read(desk)).toEqual(current);
      await sweep(desk);
      expect(await desk.h.statusOf(waiting.key)).toBe('fix-merged');
    });
  });

  test.concurrent('saves with the yes, and the sweep then closes them', async () => {
    await withDeskPair(async (desk) => {
      const waiting = await waitingUntracked(desk);
      const current = await read(desk);
      const statuses = statusesOf(current, { closed: { boardVisibility: 'column' } });

      const saved = await desk.tool(desk.adminToken, 'set_workflow', {
        revision: current.revision,
        statuses,
        transitions: current.transitions,
        closeTickets: true,
      });
      await sweep(desk);

      expect(saved.isError).toBe(false);
      expect(await desk.h.statusOf(waiting.key)).toBe('closed');
    });
  });

  test.concurrent('asks nothing when no such ticket waits', async () => {
    await withDeskPair(async (desk) => {
      await desk.h.ticket({ status: 'fix-merged' });
      await desk.h.db
        .update(workflowStatuses)
        .set({ boardVisibility: 'archive' })
        .where(eq(workflowStatuses.key, 'closed'));
      const current = await read(desk);

      const saved = await desk.json(WORKFLOW, {
        method: 'PUT',
        bearer: desk.adminToken,
        body: {
          revision: current.revision,
          statuses: statusesOf(current, { closed: { boardVisibility: 'column' } }),
          transitions: current.transitions,
        },
      });

      expect(saved.status).toBe(200);
    });
  });
});

describe('the statuses that were deleted', () => {
  test.concurrent('are named to people, until one of them comes back', async () => {
    await withDeskPair(async (desk) => {
      const get = async () => (await desk.json(WORKFLOW, { bearer: desk.memberToken })).body;
      const first = await read(desk);
      const before = await get();
      await desk.json(`${WORKFLOW}/statuses/archived?revision=${first.revision}`, {
        method: 'DELETE',
        bearer: desk.adminToken,
      });
      const after = await get();
      const current = await read(desk);
      const archived = statusesOf(first).find((status) => status.key === 'archived');

      const saved = await desk.json(WORKFLOW, {
        method: 'PUT',
        bearer: desk.adminToken,
        body: {
          revision: current.revision,
          statuses: [...statusesOf(current), archived],
          transitions: current.transitions,
        },
      });

      expect(before).toMatchObject({ deleted: [] });
      expect(after).toMatchObject({ deleted: [{ key: 'archived', name: 'Archived' }] });
      expect(saved.status).toBe(200);
      expect(await get()).toMatchObject({ deleted: [] });
    });
  });
});

describe('the name of a move', () => {
  test.concurrent('that is not sent stays, and a default name follows its status', async () => {
    await withDeskPair(async (desk) => {
      const seeded = await read(desk);
      const moves = seeded.transitions.map((move) =>
        move.from === 'ready' && move.to === 'in-progress' ? { ...move, name: 'Pick it up' } : move,
      );
      await desk.tool(desk.adminToken, 'set_workflow', {
        revision: seeded.revision,
        statuses: statusesOf(seeded),
        transitions: moves,
      });
      const named = await read(desk);

      const saved = await desk.json(WORKFLOW, {
        method: 'PUT',
        bearer: desk.adminToken,
        body: {
          revision: named.revision,
          statuses: statusesOf(named, { ready: { name: 'Queue' } }),
          transitions: unnamed(named),
        },
      });
      const after = await read(desk);
      const half = await desk.json(`${WORKFLOW}/transitions`, {
        method: 'PUT',
        bearer: desk.adminToken,
        body: { transitions: unnamed(after) },
      });

      expect(nameOf(named, 'backlog', 'ready')).toBe('To do');
      expect(saved.status).toBe(200);
      expect(nameOf(after, 'ready', 'in-progress')).toBe('Pick it up');
      expect(nameOf(after, 'backlog', 'ready')).toBe('Queue');
      expect(nameOf(after, 'closed', 'backlog')).toBe('Reopen');
      expect(Workflow.parse(half.body).transitions).toEqual(after.transitions);
    });
  });

  test.concurrent('of a move that is new or comes back is the name of its status', async () => {
    await withDeskPair(async (desk) => {
      const seeded = await read(desk);
      const without = seeded.transitions.filter((move) => !(move.from === 'closed' && move.to === 'backlog'));
      const put = async (transitions: unknown[]) =>
        Workflow.parse(
          (
            await desk.json(`${WORKFLOW}/transitions`, {
              method: 'PUT',
              bearer: desk.adminToken,
              body: { transitions },
            })
          ).body,
        );

      await put(without);
      const restored = await put([...without, { from: 'closed', to: 'backlog' }, { from: 'backlog', to: 'archived' }]);

      expect(nameOf(restored, 'closed', 'backlog')).toBe('Backlog');
      expect(nameOf(restored, 'backlog', 'archived')).toBe('Archived');
    });
  });
});
