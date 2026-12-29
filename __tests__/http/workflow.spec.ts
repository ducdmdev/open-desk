import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { workflowTransitions } from '@desk/database/schemas/workflow-transitions.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const WORKFLOW = '/api/workflow';
const DEV_USE = {
  status: 'ready-on-dev',
  project: 'DESK',
  environment: 'dev',
  projectName: 'Default',
  environmentName: 'Dev',
};

const StatusRead = z.object({
  key: z.string(),
  name: z.string(),
  category: z.enum(['open', 'active', 'done']),
  color: z.string(),
  position: z.number(),
  isInitial: z.boolean(),
  isTerminal: z.boolean(),
  lifecycleRole: z.string().nullable(),
  boardVisibility: z.enum(['column', 'archive']),
});

const WorkflowRead = z.object({
  statuses: z.array(StatusRead),
  transitions: z.array(z.object({ from: z.string(), to: z.string(), name: z.string().nullable() })),
  revision: z.string().nonempty(),
});

type Workflow = z.infer<typeof WorkflowRead>;
type Status = z.infer<typeof StatusRead>;

const Deleted = z.object({ deleted: z.string(), moved: z.number(), workflow: WorkflowRead });

const RELEASED: Omit<Status, 'position'> = {
  key: 'released',
  name: 'Released',
  category: 'done',
  color: '#0f766e',
  isInitial: false,
  isTerminal: true,
  lifecycleRole: 'released',
  boardVisibility: 'archive',
};

const NEEDS_INFO: Omit<Status, 'position'> = {
  key: 'needs-info',
  name: 'Needs info',
  category: 'open',
  color: '#123abc',
  isInitial: false,
  isTerminal: false,
  lifecycleRole: null,
  boardVisibility: 'column',
};

function statusBody(status: Omit<Status, 'position'>) {
  const { key, name, category, color, isInitial, isTerminal, lifecycleRole, boardVisibility } = status;
  return { key, name, category, color, isInitial, isTerminal, lifecycleRole, boardVisibility };
}

function bodyOf(workflow: Workflow, changes: Record<string, Partial<Status>> = {}) {
  return {
    revision: workflow.revision,
    statuses: workflow.statuses.map((status) => statusBody({ ...status, ...changes[status.key] })),
    transitions: workflow.transitions.map(({ from, to, name }) => ({ from, to, name })),
  };
}

async function readWorkflow(desk: DeskPair): Promise<Workflow> {
  const answer = await desk.json(WORKFLOW, { bearer: desk.memberToken });
  expect(answer.status).toBe(200);
  return WorkflowRead.parse(answer.body);
}

async function putWorkflow(desk: DeskPair, body: unknown) {
  return desk.json(WORKFLOW, { method: 'PUT', bearer: desk.adminToken, body });
}

async function ticketIn(desk: DeskPair, status: string, releaseTracking: 'auto' | 'untracked' = 'auto') {
  const ticket = await desk.h.ticket({ status });
  if (releaseTracking !== 'auto') {
    await desk.h.db.update(tickets).set({ releaseTracking }).where(eq(tickets.id, ticket.id));
  }
  return ticket;
}

describe('the workflow over REST and MCP', () => {
  test.concurrent('GET /api/workflow and list_statuses answer one workflow, revision included', async () => {
    await withDeskPair(async (desk) => {
      const viaRest = await readWorkflow(desk);
      const viaMcp = await desk.tool(desk.memberToken, 'list_statuses');

      expect(viaMcp.isError).toBe(false);
      expect(WorkflowRead.parse(viaMcp.data)).toEqual(viaRest);
      expect(viaRest.statuses.map((status) => [status.key, status.color.length, status.boardVisibility])).toEqual(
        viaRest.statuses.map((status) => [status.key, 7, status.key === 'archived' ? 'archive' : 'column']),
      );
    });
  });

  test.concurrent(
    'an atomic save over REST and one over MCP each give the next revision to both surfaces',
    async () => {
      await withDeskPair(async (desk) => {
        const before = await readWorkflow(desk);

        const savedViaRest = await putWorkflow(desk, {
          ...bodyOf(before),
          statuses: [...bodyOf(before).statuses, statusBody(NEEDS_INFO), statusBody(RELEASED)],
          transitions: [
            ...bodyOf(before).transitions,
            { from: 'backlog', to: 'needs-info', name: null },
            { from: 'needs-info', to: 'backlog', name: 'Back to the queue' },
            { from: 'closed', to: 'released', name: null },
          ],
        });
        expect(savedViaRest.status).toBe(200);
        const first = WorkflowRead.parse(savedViaRest.body);
        expect(first.revision).not.toBe(before.revision);
        expect(
          first.statuses.slice(-2).map((status) => [status.key, status.lifecycleRole, status.boardVisibility]),
        ).toEqual([
          ['needs-info', null, 'column'],
          ['released', 'released', 'archive'],
        ]);
        expect(first.transitions).toContainEqual({ from: 'needs-info', to: 'backlog', name: 'Back to the queue' });
        expect(WorkflowRead.parse((await desk.tool(desk.memberToken, 'list_statuses')).data)).toEqual(first);

        const savedViaMcp = await desk.tool(
          desk.adminToken,
          'set_workflow',
          bodyOf(first, { 'needs-info': { name: 'Waiting for info' } }),
        );
        expect(savedViaMcp.isError).toBe(false);
        const second = WorkflowRead.parse(savedViaMcp.data);
        expect(second.revision).not.toBe(first.revision);
        expect(second.statuses.find((status) => status.key === 'needs-info')?.name).toBe('Waiting for info');
        expect(await readWorkflow(desk)).toEqual(second);
      });
    },
  );

  test.concurrent('a stale revision is refused with the current workflow on both surfaces', async () => {
    await withDeskPair(async (desk) => {
      const seededAt = new Date('2026-01-01T00:00:00Z');
      await desk.h.db.update(workflowStatuses).set({ createdAt: seededAt });
      await desk.h.db.update(workflowTransitions).set({ createdAt: seededAt });
      const first = await readWorkflow(desk);
      const currentRaw = (await putWorkflow(desk, bodyOf(first, { backlog: { name: 'Inbox' } }))).body;
      const current = WorkflowRead.parse(currentRaw);
      const stale = bodyOf(first, { backlog: { name: 'Queue' } });

      const viaRest = await putWorkflow(desk, stale);
      const viaMcp = await desk.tool(desk.adminToken, 'set_workflow', stale);
      const deleteRest = await desk.json(`${WORKFLOW}/statuses/ready-on-staging?revision=${first.revision}`, {
        method: 'DELETE',
        bearer: desk.adminToken,
      });
      const deleteMcp = await desk.tool(desk.adminToken, 'delete_workflow_status', {
        key: 'ready-on-staging',
        revision: first.revision,
      });

      const saved = { changedBy: expect.any(String), changedAt: desk.h.clock.nowIso() };
      const overRest = { error: 'workflow_changed', workflow: currentRaw, ...saved };
      const overMcp = { error: 'workflow_changed', workflow: current, ...saved };
      expect(viaRest).toEqual({ status: 409, body: overRest });
      expect(viaMcp).toMatchObject({ isError: true, data: overMcp });
      expect(deleteRest).toEqual({ status: 409, body: overRest });
      expect(deleteMcp).toMatchObject({ isError: true, data: overMcp });
      expect(await readWorkflow(desk)).toEqual(current);
    });
  });

  test.concurrent('a member reads the workflow and cannot write it or delete from it', async () => {
    await withDeskPair(async (desk) => {
      const before = await readWorkflow(desk);
      const attempts = [
        await desk.json(WORKFLOW, { method: 'PUT', bearer: desk.memberToken, body: bodyOf(before) }),
        await desk.json(`${WORKFLOW}/statuses`, {
          method: 'PUT',
          bearer: desk.memberToken,
          body: { statuses: bodyOf(before).statuses },
        }),
        await desk.json(`${WORKFLOW}/transitions`, {
          method: 'PUT',
          bearer: desk.memberToken,
          body: { transitions: [] },
        }),
        await desk.json(`${WORKFLOW}/statuses/ready-on-staging`, { method: 'DELETE', bearer: desk.memberToken }),
      ];
      const viaMcp = [
        await desk.tool(desk.memberToken, 'set_workflow', bodyOf(before)),
        await desk.tool(desk.memberToken, 'delete_workflow_status', {
          key: 'ready-on-staging',
          revision: before.revision,
        }),
      ];

      expect(attempts).toEqual(Array.from({ length: 4 }, () => ({ status: 403, body: { error: 'forbidden' } })));
      const memberTools = await desk.toolNames(desk.memberToken);
      expect(memberTools).not.toContain('set_workflow');
      expect(memberTools).not.toContain('delete_workflow_status');
      expect(await desk.toolNames(desk.adminToken)).toEqual(
        expect.arrayContaining(['set_workflow', 'delete_workflow_status']),
      );
      for (const outcome of viaMcp) {
        expect(outcome).toMatchObject({ isError: false, data: {}, rpcError: -32602 });
      }
      expect(await readWorkflow(desk)).toEqual(before);
    });
  });
});

describe('workflow refusals over REST and MCP', () => {
  test.concurrent(
    'every refusal of a save has one body and status on REST and one failure on MCP, and writes nothing',
    async () => {
      await withDeskPair(async (desk) => {
        const shippedStatus = {
          ...NEEDS_INFO,
          key: 'shipped',
          name: 'Shipped',
          category: 'done',
          boardVisibility: 'archive',
        } as const;
        const base = await readWorkflow(desk);
        await putWorkflow(desk, { ...bodyOf(base), statuses: [...bodyOf(base).statuses, statusBody(shippedStatus)] });
        const occupied = await ticketIn(desk, 'shipped');
        const untracked = await ticketIn(desk, 'in-progress', 'untracked');
        const current = await readWorkflow(desk);
        const body = bodyOf(current);
        const without = (key: string) => ({
          ...body,
          statuses: body.statuses.filter((status) => status.key !== key),
          transitions: body.transitions.filter((edge) => edge.from !== key && edge.to !== key),
        });
        const patch = (changes: Record<string, Partial<Status>>) => bodyOf(current, changes);

        const sent = body.statuses.map((status) => status.key);
        const cases: [string, unknown, number, Record<string, unknown>, Record<string, unknown>?][] = [
          [
            'self_transition',
            { ...body, transitions: [...body.transitions, { from: 'backlog', to: 'backlog', name: null }] },
            400,
            { error: 'invalid_workflow', reason: 'self_transition' },
          ],
          [
            'released_must_archive',
            patch({ shipped: { lifecycleRole: 'released', boardVisibility: 'column' } }),
            400,
            { error: 'invalid_workflow', reason: 'released_must_archive' },
          ],
          [
            'status_in_use',
            patch({ 'ready-on-dev': { lifecycleRole: null } }),
            409,
            { error: 'status_in_use', uses: [DEV_USE] },
          ],
          [
            'unknown_status',
            { ...body, transitions: [...body.transitions, { from: 'backlog', to: 'ghost', name: null }] },
            400,
            { error: 'unknown_status', keys: ['ghost'] },
            { statuses: sent },
          ],
          ['status_removed', without('ready'), 409, { error: 'status_removed', keys: ['ready'] }],
          [
            'role_on_occupied_status',
            patch({ shipped: { lifecycleRole: 'released' } }),
            409,
            { error: 'role_on_occupied_status', keys: ['shipped'] },
          ],
          [
            'role_on_untracked_tickets',
            patch({ 'fix-merged': { lifecycleRole: null }, 'in-progress': { lifecycleRole: 'fix_merged' } }),
            409,
            { error: 'role_on_untracked_tickets', keys: [untracked.key] },
          ],
        ];

        for (const [name, payload, status, expected, clientGets] of cases) {
          const rest = await putWorkflow(desk, payload);
          const tool = await desk.tool(
            desk.adminToken,
            'set_workflow',
            z.record(z.string(), z.unknown()).parse(payload),
          );
          expect([name, rest.status, rest.body]).toEqual([name, status, expected]);
          expect([name, tool.isError, tool.data]).toEqual([name, true, { ...expected, ...clientGets }]);
        }
        expect(await readWorkflow(desk)).toEqual(current);
        expect(await desk.h.statusOf(occupied.key)).toBe('shipped');
      });
    },
  );

  test.concurrent(
    'a save that is not valid JSON of the right shape is a 400 on REST and a plain input error on MCP',
    async () => {
      await withDeskPair(async (desk) => {
        const before = await readWorkflow(desk);
        const misshapen = { ...bodyOf(before), statuses: [] };

        const viaRest = await putWorkflow(desk, misshapen);
        const viaMcp = await desk.tool(desk.adminToken, 'set_workflow', misshapen);

        expect(viaRest.status).toBe(400);
        expect(viaRest.body).toMatchObject({ error: 'invalid_request' });
        expect(viaMcp.isError).toBe(true);
        expect(viaMcp.data).toEqual({});
        expect(viaMcp.text).toContain('Input validation error');
      });
    },
  );
});

describe('deleting a status over REST and MCP', () => {
  test.concurrent('every refusal maps to one code and status on REST and one failure on MCP', async () => {
    await withDeskPair(async (desk) => {
      const held = await ticketIn(desk, 'in-progress');
      const workflow = await readWorkflow(desk);

      const known = { statuses: workflow.statuses.map((status) => status.key) };
      const cases: [string, string, string | null, number, Record<string, unknown>, Record<string, unknown>?][] = [
        ['status_not_found', 'ghost', null, 404, { error: 'status_not_found' }, known],
        ['initial_status', 'backlog', null, 409, { error: 'initial_status' }],
        ['move_target_required', 'in-progress', null, 409, { error: 'move_target_required', ticketCount: 1 }],
        ['move_target_invalid', 'in-progress', 'ghost', 400, { error: 'move_target_invalid' }, known],
        ['move_target_has_role', 'in-progress', 'fix-merged', 409, { error: 'move_target_has_role' }],
        ['close_target_required', 'closed', 'backlog', 409, { error: 'close_target_required' }],
        ['status_in_use', 'ready-on-dev', null, 409, { error: 'status_in_use', uses: [DEV_USE] }],
      ];

      for (const [name, key, moveTo, status, expected, clientGets] of cases) {
        const query = new URLSearchParams({ revision: workflow.revision, ...(moveTo === null ? {} : { moveTo }) });
        const rest = await desk.json(`${WORKFLOW}/statuses/${key}?${query.toString()}`, {
          method: 'DELETE',
          bearer: desk.adminToken,
        });
        const tool = await desk.tool(desk.adminToken, 'delete_workflow_status', {
          key,
          revision: workflow.revision,
          ...(moveTo === null ? {} : { moveTo }),
        });
        expect([name, rest.status, rest.body]).toEqual([name, status, expected]);
        expect([name, tool.isError, tool.data]).toEqual([name, true, { ...expected, ...clientGets }]);
      }
      expect(await readWorkflow(desk)).toEqual(workflow);
      expect(await desk.h.statusOf(held.key)).toBe('in-progress');
    });
  });

  test.concurrent(
    'a delete moves the tickets and answers the new workflow, with or without the revision on REST',
    async () => {
      await withDeskPair(async (desk) => {
        const first = await ticketIn(desk, 'in-progress');
        const second = await ticketIn(desk, 'ready');
        const workflow = await readWorkflow(desk);

        const viaRest = await desk.json(`${WORKFLOW}/statuses/in-progress?moveTo=backlog`, {
          method: 'DELETE',
          bearer: desk.adminToken,
        });
        const afterRest = Deleted.parse(viaRest.body);
        const viaMcp = await desk.tool(desk.adminToken, 'delete_workflow_status', {
          key: 'ready',
          moveTo: 'backlog',
          revision: afterRest.workflow.revision,
        });

        expect(viaRest.status).toBe(200);
        expect(afterRest).toMatchObject({ deleted: 'in-progress', moved: 1 });
        expect(afterRest.workflow.statuses.map((status) => status.key)).toEqual(
          workflow.statuses.map((status) => status.key).filter((key) => key !== 'in-progress'),
        );
        expect(viaMcp.isError).toBe(false);
        expect(Deleted.parse(viaMcp.data)).toMatchObject({ deleted: 'ready', moved: 1 });
        expect(await readWorkflow(desk)).toEqual(Deleted.parse(viaMcp.data).workflow);
        expect([await desk.h.statusOf(first.key), await desk.h.statusOf(second.key)]).toEqual(['backlog', 'backlog']);
      });
    },
  );
});

describe('the legacy statuses and transitions routes', () => {
  test.concurrent(
    'PUT /statuses carries boardVisibility and the lifecycle role, and refuses with the same codes as the atomic save',
    async () => {
      await withDeskPair(async (desk) => {
        const before = await readWorkflow(desk);
        const statuses = bodyOf(before).statuses;

        const added = await desk.json(`${WORKFLOW}/statuses`, {
          method: 'PUT',
          bearer: desk.adminToken,
          body: { statuses: [...statuses, statusBody(RELEASED)] },
        });
        const column = await desk.json(`${WORKFLOW}/statuses`, {
          method: 'PUT',
          bearer: desk.adminToken,
          body: { statuses: [...statuses, statusBody({ ...RELEASED, boardVisibility: 'column' })] },
        });
        const unknown = await desk.json(`${WORKFLOW}/transitions`, {
          method: 'PUT',
          bearer: desk.adminToken,
          body: { transitions: [{ from: 'backlog', to: 'ghost' }] },
        });
        const withEdge = await desk.json(`${WORKFLOW}/transitions`, {
          method: 'PUT',
          bearer: desk.adminToken,
          body: { transitions: [{ from: 'closed', to: 'released', name: 'Archive' }] },
        });

        expect(added.status).toBe(200);
        expect(WorkflowRead.parse(added.body).statuses.at(-1)).toMatchObject({
          key: 'released',
          boardVisibility: 'archive',
          lifecycleRole: 'released',
        });
        expect(column).toEqual({ status: 400, body: { error: 'invalid_workflow', reason: 'released_must_archive' } });
        expect(unknown).toEqual({ status: 400, body: { error: 'unknown_status', keys: ['ghost'] } });
        expect(WorkflowRead.parse(withEdge.body).transitions).toEqual([
          { from: 'closed', to: 'released', name: 'Archive' },
        ]);
        expect(WorkflowRead.parse((await desk.tool(desk.memberToken, 'list_statuses')).data)).toEqual(
          await readWorkflow(desk),
        );
      });
    },
  );
});
