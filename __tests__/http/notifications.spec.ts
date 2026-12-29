import { notifications } from '@desk/database/schemas/notifications.ts';
import { type AuthDeps, getUser } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { addComment, createTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { clockAt, createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'http://localhost:3600';
const PATH = '/api/me/notifications';
const PAGE = 50;

type CallInit = { method?: string; bearer?: string; cookie?: string; origin?: string };

type Person = 'alice' | 'bob' | 'carol';

type Harness = {
  auth: AuthDeps;
  deps: TicketDeps;
  id: Record<Person, string>;
  adminToken: string;
  call(path: string, init?: CallInit): Promise<Response>;
  as(person: Person, path: string, method?: string): Promise<Response>;
};

function fakeSessionResolver(deps: AuthDeps, sessions: Map<string, string>): SessionResolver {
  return async (cookieValue) => {
    const userId = sessions.get(cookieValue);
    if (userId === undefined) return null;
    const user = await getUser(deps, userId);
    if (user === null) return null;
    return {
      via: 'session',
      sessionId: cookieValue,
      userId,
      handle: user.handle,
      role: user.role,
      expiresAt: deps.clock.now().add({ hours: 1 }),
    };
  };
}

async function withApp(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const sessions = new Map<string, string>();
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: fakeSessionResolver(auth, sessions),
      deskTickets: { redact },
      projectAccess: everyProject,
    });
    const id = {
      alice: await insertUser(auth, { login: 'alice', role: 'admin', verified: true }),
      bob: await insertUser(auth, { login: 'bob', role: 'member', internalTeam: true, verified: true }),
      carol: await insertUser(auth, { login: 'carol', role: 'member', verified: true }),
    };
    for (const [login, userId] of Object.entries(id)) sessions.set(`${login}-session`, userId);
    const call: Harness['call'] = async (path, init = {}) => {
      const headers = new Headers();
      if (init.bearer !== undefined) headers.set('authorization', `Bearer ${init.bearer}`);
      if (init.cookie !== undefined) headers.set('cookie', `desk_session=${init.cookie}`);
      if (init.origin !== undefined) headers.set('origin', init.origin);
      return app.request(path, { method: init.method ?? 'GET', headers });
    };
    const events = createTicketEvents({ onListenerError: () => undefined });
    await run({
      auth,
      deps: { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS },
      id,
      adminToken: await mintTokenFor(auth, id.alice),
      call,
      as: (person, path, method = 'GET') => call(path, { method, cookie: `${person}-session`, origin: PUBLIC_URL }),
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const Feed = z.object({
  notifications: z.array(
    z.object({
      id: z.uuid(),
      kind: z.enum(['assigned', 'commented', 'moved']),
      ticketKey: z.string().nonempty(),
      ticketTitle: z.string(),
      headline: z.string(),
      actorName: z.string().nonempty(),
      statusName: z.string().nullable(),
      createdAt: z.iso.datetime(),
    }),
  ),
  unreadCount: z.number().int(),
  nextCursor: z.string().nullable(),
});

async function feedOf(response: Response): Promise<z.infer<typeof Feed>> {
  if (response.status !== 200) throw new Error(`notifications answered ${response.status}`);
  return Feed.parse(await response.json());
}

function userActor(userId: string): TicketActor {
  return { kind: 'user', userId, via: 'ui', canForce: false };
}

async function fileTicket(harness: Harness, assignees: readonly Person[], title = 'Export stops halfway') {
  const result = await createTicket(harness.deps, {
    source: 'desk',
    fields: { title },
    assigneeUserIds: assignees.map((person) => harness.id[person]),
    actor: userActor(harness.id.alice),
  });
  if (result.status !== 'created') throw new Error(`createTicket: ${result.status}`);
  return result.ticket;
}

async function commentByAlice(harness: Harness, key: string, body: string, deps = harness.deps): Promise<void> {
  const result = await addComment(deps, { key, body, kind: 'comment', actor: userActor(harness.id.alice) });
  if (result.status !== 'created') throw new Error(`addComment: ${result.status}`);
}

async function onlyItemOf(harness: Harness, person: Person): Promise<string> {
  const [item] = (await feedOf(await harness.as(person, PATH))).notifications;
  if (item === undefined) throw new Error(`${person} has no notification`);
  return item.id;
}

describe('the notification list over REST', () => {
  test.concurrent('marking one item read takes it off the list and lowers the count by one, once', async () => {
    await withApp(async (harness) => {
      const ticket = await fileTicket(harness, ['bob']);
      await commentByAlice(harness, ticket.key, 'Persimmon sentinel in the comment');
      const listed = await harness.as('bob', PATH);
      const listedText = await listed.clone().text();
      const before = await feedOf(listed);
      const target = before.notifications[0]?.id ?? '';
      const readState = async () =>
        (
          await harness.auth.db
            .select({ readAt: notifications.readAt })
            .from(notifications)
            .where(eq(notifications.id, target))
        )[0]?.readAt;

      const first = await feedOf(await harness.as('bob', `${PATH}/${target}/read`, 'POST'));
      const readAt = await readState();
      const repeated = await feedOf(await harness.as('bob', `${PATH}/${target}/read`, 'POST'));

      expect(before.unreadCount).toBe(2);
      expect(before.notifications.map((item) => item.kind)).toEqual(['commented', 'assigned']);
      expect(listed.headers.get('cache-control')).toBe('private, no-store');
      expect(listedText).not.toContain('Persimmon');
      expect(first.unreadCount).toBe(1);
      expect(first.notifications.map((item) => item.kind)).toEqual(['assigned']);
      expect(readAt).toBeInstanceOf(Date);
      expect(repeated).toEqual(first);
      expect(await readState()).toEqual(readAt);
    });
  });

  test.concurrent('nobody else can read an item, an admin included, and unknown ids answer the same', async () => {
    await withApp(async (harness) => {
      await fileTicket(harness, ['bob']);
      const item = await onlyItemOf(harness, 'bob');

      const responses = await Promise.all(
        [item, harness.auth.ids.generate(), 'not-an-id'].map((id) => harness.as('alice', `${PATH}/${id}/read`, 'POST')),
      );

      expect(responses.map((response) => response.status)).toEqual([404, 404, 404]);
      expect(await Promise.all(responses.map((response) => response.json()))).toEqual(
        Array.from({ length: 3 }, () => ({ error: 'not_found' })),
      );
      expect((await feedOf(await harness.as('bob', PATH))).unreadCount).toBe(1);
      expect((await feedOf(await harness.as('alice', PATH))).unreadCount).toBe(0);
    });
  });

  test.concurrent('older items follow the cursor, and mark all clears only the caller', async () => {
    await withApp(async (harness) => {
      const ticket = await fileTicket(harness, ['bob', 'carol']);
      const frozen: TicketDeps = {
        ...harness.deps,
        clock: clockAt(harness.auth.clock, harness.auth.clock.now().add({ minutes: 1 })),
      };
      for (let count = 0; count < PAGE + 2; count += 1) {
        await commentByAlice(harness, ticket.key, `Note ${count}`, frozen);
      }
      const stored = await harness.auth.db
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.recipientUserId, harness.id.bob))
        .orderBy(asc(notifications.createdAt), asc(notifications.id));

      const newest = await feedOf(await harness.as('bob', PATH));
      const older = await feedOf(
        await harness.as('bob', `${PATH}?${new URLSearchParams({ cursor: newest.nextCursor ?? '' })}`),
      );
      const cleared = await feedOf(await harness.as('bob', `${PATH}/read-all`, 'POST'));

      expect(newest.notifications).toHaveLength(PAGE);
      expect(newest.unreadCount).toBe(PAGE + 3);
      expect(older.notifications).toHaveLength(3);
      expect(older.nextCursor).toBeNull();
      expect([...newest.notifications, ...older.notifications].map((item) => item.id)).toEqual(
        stored.map((row) => row.id).reverse(),
      );
      expect(cleared).toEqual({ notifications: [], unreadCount: 0, nextCursor: null });
      expect((await feedOf(await harness.as('carol', PATH))).unreadCount).toBe(PAGE + 3);
    });
  });

  test.concurrent('a title that only repeats an issue number is masked for people outside the team', async () => {
    await withApp(async (harness) => {
      await fileTicket(harness, ['bob', 'carol'], 'Issue #4821');

      const inside = await feedOf(await harness.as('bob', PATH));
      const outside = await feedOf(await harness.as('carol', PATH));

      expect(inside.notifications.map((item) => [item.ticketTitle, item.headline])).toEqual([
        ['Issue #4821', 'Issue #4821'],
      ]);
      expect(outside.notifications.map((item) => [item.ticketTitle, item.headline])).toEqual([['Issue', 'Issue']]);
    });
  });

  test.concurrent('a cursor the server did not issue answers 400', async () => {
    await withApp(async (harness) => {
      const responses = await Promise.all(
        ['abc', `yesterday_${harness.auth.ids.generate()}`].map((cursor) =>
          harness.as('bob', `${PATH}?${new URLSearchParams({ cursor })}`),
        ),
      );

      expect(responses.map((response) => response.status)).toEqual([400, 400]);
    });
  });
});

describe('who may reach the notification list', () => {
  const ROUTES = [
    { path: PATH, method: 'GET' },
    { path: `${PATH}/read-all`, method: 'POST' },
    { path: `${PATH}/0190a8c4-3e5b-7c2d-8f10-5a6b7c8d9e0f/read`, method: 'POST' },
  ];

  test.concurrent('a browser session is required, so a token and an anonymous call are refused', async () => {
    await withApp(async (harness) => {
      const token = await Promise.all(
        ROUTES.map((route) => harness.call(route.path, { method: route.method, bearer: harness.adminToken })),
      );
      const anonymous = await Promise.all(
        ROUTES.map((route) => harness.call(route.path, { method: route.method, origin: PUBLIC_URL })),
      );

      expect(token.map((response) => response.status)).toEqual([403, 403, 403]);
      expect(await Promise.all(token.map((response) => response.json()))).toEqual(
        Array.from({ length: 3 }, () => ({ error: 'session_required' })),
      );
      expect(anonymous.map((response) => response.status)).toEqual([401, 401, 401]);
    });
  });

  test.concurrent('a write from another origin is refused and marks nothing', async () => {
    await withApp(async (harness) => {
      await fileTicket(harness, ['bob']);
      const item = await onlyItemOf(harness, 'bob');

      const responses = await Promise.all(
        [`${PATH}/read-all`, `${PATH}/${item}/read`].map((path) =>
          harness.call(path, { method: 'POST', cookie: 'bob-session', origin: 'https://evil.example' }),
        ),
      );

      expect(responses.map((response) => response.status)).toEqual([403, 403]);
      expect((await feedOf(await harness.as('bob', PATH))).unreadCount).toBe(1);
    });
  });
});
