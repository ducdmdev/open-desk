import { sourceTokens } from '@desk/database/schemas/source-tokens.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const Suggested = z.object({ key: z.string().nullable() });

const Issued = z.object({ issued: z.object({ id: z.string().nonempty() }) });

const Listed = z.object({
  errorSources: z.array(
    z.object({ key: z.string(), tokens: z.array(z.object({ id: z.string().nonempty() })).nullish() }),
  ),
});

const Tickets = z.object({
  tickets: z.array(
    z.object({
      key: z.string(),
      closedBy: z.object({ kind: z.string(), handle: z.string().nullable() }).nullish(),
    }),
  ),
});

const Users = z.object({
  users: z.array(
    z.object({
      handle: z.string(),
      signedIn: z.boolean(),
      cameBy: z.string(),
      lastSeenAt: z.string().nullish(),
    }),
  ),
});

function taskCalled(title: string) {
  return { type: 'task', title, summary: 'What there is to do.', acceptanceCriteria: 'It is done.' };
}

async function send(desk: DeskPair, method: string, path: string, body?: unknown, bearer: string = desk.adminToken) {
  return desk.json(path, { method, bearer, ...(body === undefined ? {} : { body }) });
}

async function suggestion(desk: DeskPair, name: string): Promise<string | null> {
  const answer = await send(desk, 'GET', `/api/projects/key-suggestion?name=${encodeURIComponent(name)}`);
  return Suggested.parse(answer.body).key;
}

async function tokensOf(desk: DeskPair, source: string): Promise<string[]> {
  const answer = await send(desk, 'GET', '/api/projects/DESK/error-sources');
  const found = Listed.parse(answer.body).errorSources.find((entry) => entry.key === source);
  return (found?.tokens ?? []).map((token) => token.id);
}

describe('what the remaining pages ask the desk', () => {
  test.concurrent('a project key is suggested from the name and never one that was used before', async () => {
    await withDeskPair(async (desk) => {
      const first = await suggestion(desk, 'Mein Laden & Söhne');
      const created = await send(desk, 'POST', '/api/projects', { key: 'MEINLADEN', name: 'Mein Laden' });
      const second = await suggestion(desk, 'Mein Laden & Söhne');
      const removed = await desk.rest('/api/projects/MEINLADEN?revision=1', {
        method: 'DELETE',
        bearer: desk.adminToken,
      });
      const third = await suggestion(desk, 'Mein Laden & Söhne');
      const asMember = await desk.rest('/api/projects/key-suggestion?name=Shop', { bearer: desk.memberToken });

      expect(created.status).toBe(201);
      expect(removed.status).toBe(200);
      expect([first, second, third]).toEqual(['MEINLADEN', 'MEINLADEN2', 'MEINLADEN2']);
      expect(asMember.status).toBe(403);
    });
  });

  test.concurrent('a new token can replace one that was never used and leaves a used one alone', async () => {
    await withDeskPair(async (desk) => {
      const source = {
        key: 'shop-web',
        displayName: 'Shop web',
        kind: 'http',
        environment: 'production',
        settings: {},
      };
      const created = await send(desk, 'POST', '/api/projects/DESK/error-sources', source);
      const used = Issued.parse(created.body).issued;
      await desk.h.auth.db
        .update(sourceTokens)
        .set({ lastUsedAt: desk.h.clock.nowDate() })
        .where(eq(sourceTokens.id, used.id));
      const path = '/api/projects/DESK/error-sources/shop-web/tokens';
      const unused = Issued.parse((await send(desk, 'POST', path, { expiresAt: null })).body).issued;

      const full = await send(desk, 'POST', path, { expiresAt: null });
      const replaced = await send(desk, 'POST', path, { expiresAt: null, replaceUnused: true });
      const after = await tokensOf(desk, 'shop-web');

      expect(full.status).toBe(409);
      expect(replaced.status).toBe(201);
      expect(after).toContain(used.id);
      expect(after).not.toContain(unused.id);
      expect(after).toContain(Issued.parse(replaced.body).issued.id);
    });
  });

  test.concurrent('a closed ticket says by whom it was closed, an open one does not', async () => {
    await withDeskPair(async (desk) => {
      await desk.h.auth.db
        .update(workflowStatuses)
        .set({ boardVisibility: 'archive' })
        .where(eq(workflowStatuses.key, 'closed'));
      const open = await send(desk, 'POST', '/api/tickets', taskCalled('Still open'));
      const done = await send(desk, 'POST', '/api/tickets', taskCalled('Old matter'));
      const key = z.object({ ticket: z.object({ key: z.string() }) }).parse(done.body).ticket.key;
      const moved = await send(desk, 'POST', `/api/tickets/${key}/status`, { status: 'closed', force: true });

      const archive = Tickets.parse((await send(desk, 'GET', '/api/tickets?boardVisibility=archive')).body).tickets;
      const board = Tickets.parse((await send(desk, 'GET', '/api/tickets?boardVisibility=column')).body).tickets;

      expect([open.status, done.status, moved.status]).toEqual([201, 201, 200]);
      expect(archive.map((ticket) => [ticket.key, ticket.closedBy])).toEqual([
        [key, { kind: 'user', handle: 'alice' }],
      ]);
      expect(board.map((ticket) => ticket.closedBy ?? null)).toEqual([null]);
    });
  });

  test.concurrent('the list of people says how each got in and when the desk last saw them', async () => {
    await withDeskPair(async (desk) => {
      await send(desk, 'POST', '/api/users', { githubLogin: 'carol', role: 'member' });

      const people = Users.parse((await send(desk, 'GET', '/api/users')).body).users;
      const byHandle = new Map(people.map((person) => [person.handle, person]));

      expect(byHandle.get('carol')).toMatchObject({ cameBy: 'invitation', signedIn: false });
      expect(byHandle.get('carol')?.lastSeenAt ?? null).toBeNull();
      expect(byHandle.get('alice')?.lastSeenAt).toBeTruthy();
    });
  });
});
