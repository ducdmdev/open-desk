import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { insertProjects, type ProjectFixture } from '@tests/fixtures/projects.ts';
import { canonicalKeyOf } from '@web/ticket-key.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROJECTS: readonly ProjectFixture[] = [
  { key: 'SHOP', name: 'Online shop', isDefault: false, repos: [] },
  { key: 'INF', name: 'Infrastructure', isDefault: false, repos: [] },
];

const Rows = z.object({ tickets: z.array(z.object({ key: z.string() })) });
const Ticket = z.object({ ticket: z.object({ key: z.string(), project: z.object({ key: z.string() }) }) });

async function file(desk: DeskPair, project: string): Promise<string> {
  const result = await createTicket(desk.h.ticketDeps, {
    source: 'desk',
    actor: SYSTEM_JOB_ACTOR,
    project: { key: project },
    fields: { title: `Ticket of ${project}` },
  });
  if (result.status !== 'created') throw new Error(result.status);
  return result.ticket.key;
}

async function withMoved(run: (desk: DeskPair) => Promise<void>): Promise<void> {
  await withDeskPair(async (desk) => {
    await insertProjects(desk.h.ticketDeps, PROJECTS);
    for (const project of ['SHOP', 'INF', 'INF', 'INF']) await file(desk, project);
    const moved = await desk.tool(desk.memberToken, 'update_ticket_fields', {
      key: 'inf-3',
      patch: { project: 'SHOP' },
    });
    if (moved.isError) throw new Error(moved.text);
    await run(desk);
  });
}

describe('a ticket moved from INF to SHOP', () => {
  test.concurrent('keeps INF-3 at its address, and the next SHOP ticket takes the next SHOP number', async () => {
    await withMoved(async (desk) => {
      const read = await desk.json('/api/tickets/INF-3', { bearer: desk.memberToken });
      const other = await desk.json('/api/tickets/SHOP-3', { bearer: desk.memberToken });

      expect(read.status).toBe(200);
      expect(Ticket.parse(read.body).ticket).toEqual({ key: 'INF-3', project: { key: 'SHOP' } });
      expect(other.status).toBe(404);
      expect(canonicalKeyOf('inf-3')).toBe('INF-3');
      expect([await file(desk, 'SHOP'), await file(desk, 'INF')]).toEqual(['SHOP-2', 'INF-4']);
    });
  });

  test.concurrent.each(['INF-3', 'inf-3', 'Inf-3'])('is found by %s in search, over REST and MCP', async (typed) => {
    await withMoved(async (desk) => {
      const rest = await desk.json(`/api/tickets?text=${typed}`, { bearer: desk.memberToken });
      const searched = await desk.tool(desk.memberToken, 'search_tickets', { text: typed });
      const got = await desk.tool(desk.memberToken, 'get_ticket', { key: typed });
      const context = await desk.tool(desk.memberToken, 'get_work_context', { key: typed });

      expect(Rows.parse(rest.body).tickets).toEqual([{ key: 'INF-3' }]);
      expect(Rows.parse(searched.data).tickets).toEqual([{ key: 'INF-3' }]);
      expect(Ticket.parse(got.data).ticket).toEqual({ key: 'INF-3', project: { key: 'SHOP' } });
      expect(context.data).toMatchObject({ key: 'INF-3', project: { key: 'SHOP' } });
    });
  });

  test.concurrent('is one side of a relation by its key in any letter case', async () => {
    await withMoved(async (desk) => {
      const related = await desk.tool(desk.memberToken, 'add_ticket_relation', {
        key: 'shop-1',
        relatedKey: 'inf-3',
        kind: 'blocked_by',
      });
      const got = await desk.tool(desk.memberToken, 'get_ticket', { key: 'SHOP-1' });

      expect(related.isError).toBe(false);
      expect(got.data).toMatchObject({ ticket: { relations: { blockedBy: [{ key: 'INF-3' }] } } });
    });
  });

  test.concurrent.each(['INF-99', 'SHOP-3', 'nope-1'])('%s is a key no ticket has: not found', async (typed) => {
    await withMoved(async (desk) => {
      const got = await desk.tool(desk.memberToken, 'get_ticket', { key: typed });
      const rest = await desk.json(`/api/tickets/${typed.toUpperCase()}`, { bearer: desk.memberToken });

      expect(got.isError).toBe(true);
      expect(got.text).toContain('ticket_not_found');
      expect(rest.status).toBe(404);
    });
  });
});
