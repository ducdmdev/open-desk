import { savedBoardViews } from '@desk/database/schemas/saved-board-views.ts';
import { type AuthDeps, getUser } from '@desk/domain/auth.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import type { SavedBoardFilters } from '@desk/domain/saved-board-view-input.ts';
import { SAVED_BOARD_VIEW_LIMIT } from '@desk/domain/saved-board-views.ts';
import { createApp } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { FREE_TEXT_HINTS } from '@desk/utilities/free-text-gate.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'http://localhost:3600';
const PATH = '/api/me/board-views';
const DESK_USER_ID = '0190a8c4-3e5b-7c2d-8f10-5a6b7c8d9e0f';

const MINE: Omit<SavedBoardFilters, 'createdBy' | 'muted' | 'kind' | 'is' | 'order'> = {
  text: '',
  submitted: false,
  origin: { source: null, project: 'KIOSK' },
  assignee: { kind: 'me' },
  label: null,
  severity: null,
  priority: null,
  environment: null,
};

const EVERYTHING: SavedBoardFilters = {
  text: 'timeout',
  submitted: true,
  origin: { source: 'error', project: null },
  assignee: { kind: 'user', id: DESK_USER_ID, handle: 'alice' },
  createdBy: { kind: 'user', id: DESK_USER_ID, handle: 'bob' },
  label: 'regression',
  severity: 'S1',
  priority: 'P2',
  environment: 'production',
};

type CallInit = Omit<RequestInit, 'body'> & { bearer?: string; cookie?: string; origin?: string; body?: unknown };

type Harness = {
  deps: AuthDeps;
  adminId: string;
  memberId: string;
  adminToken: string;
  call(path: string, init?: CallInit): Promise<Response>;
  asAdmin(path: string, init?: CallInit): Promise<Response>;
  asMember(path: string, init?: CallInit): Promise<Response>;
};

type AppOptions = { deskTickets?: boolean };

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

async function withApp(run: (harness: Harness) => Promise<void>, options: AppOptions = {}): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const sessions = new Map<string, string>();
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: fakeSessionResolver(deps, sessions),
      ...(options.deskTickets === false ? {} : { deskTickets: { redact } }),
      projectAccess: everyProject,
    });
    const adminId = await insertUser(deps, { login: 'alice', role: 'admin', verified: true });
    const memberId = await insertUser(deps, { login: 'bob', role: 'member', internalTeam: true, verified: true });
    sessions.set('alice-session', adminId);
    sessions.set('bob-session', memberId);
    const call: Harness['call'] = async (path, init = {}) => {
      const { bearer, cookie, origin, headers, body, ...rest } = init;
      const merged = new Headers(headers);
      if (bearer !== undefined) merged.set('authorization', `Bearer ${bearer}`);
      if (cookie !== undefined) merged.set('cookie', `desk_session=${cookie}`);
      if (origin !== undefined) merged.set('origin', origin);
      if (body !== undefined) merged.set('content-type', 'application/json');
      const payload = body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) };
      return app.request(path, { ...rest, ...payload, headers: merged });
    };
    await run({
      deps,
      adminId,
      memberId,
      adminToken: await mintTokenFor(deps, adminId),
      call,
      asAdmin: (path, init = {}) => call(path, { cookie: 'alice-session', origin: PUBLIC_URL, ...init }),
      asMember: (path, init = {}) => call(path, { cookie: 'bob-session', origin: PUBLIC_URL, ...init }),
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const ViewBody = z.object({ view: z.object({ id: z.string().nonempty(), name: z.string(), filters: z.unknown() }) });
const ListBody = z.object({
  views: z.array(z.object({ id: z.string().nonempty(), name: z.string(), filters: z.unknown() })),
});
const ErrorBody = z.object({ error: z.string() }).passthrough();

async function create(harness: Harness, name: string, filters: SavedBoardFilters = MINE): Promise<string> {
  const response = await harness.asAdmin(PATH, { method: 'POST', body: { name, filters } });
  if (response.status !== 201) throw new Error(`could not save ${name}: ${response.status}`);
  return ViewBody.parse(await response.json()).view.id;
}

async function names(response: Response): Promise<string[]> {
  return ListBody.parse(await response.json()).views.map((view) => view.name);
}

describe('saved board views over REST', () => {
  test.concurrent(
    'a signed in person saves a view, sees it listed with the same filters, and nobody else does',
    async () => {
      await withApp(async (harness) => {
        const created = await harness.asAdmin(PATH, {
          method: 'POST',
          body: { name: ' Errors of prod ', filters: EVERYTHING },
        });
        const { view } = ViewBody.parse(await created.json());
        const listed = ListBody.parse(await (await harness.asAdmin(PATH)).json());
        const ofMember = await harness.asMember(PATH);

        expect(created.status).toBe(201);
        expect(view.name).toBe('Errors of prod');
        expect(listed.views).toEqual([{ id: view.id, name: 'Errors of prod', filters: EVERYTHING }]);
        expect(await names(ofMember)).toEqual([]);
      });
    },
  );

  test.concurrent('a view keeps who created the tickets, also as its only filter', async () => {
    await withApp(async (harness) => {
      const filedByMe: SavedBoardFilters = {
        ...MINE,
        origin: { source: null, project: null },
        assignee: { kind: 'all' },
        createdBy: { kind: 'me' },
      };

      const id = await create(harness, 'Filed by me', filedByMe);
      const listed = ListBody.parse(await (await harness.asAdmin(PATH)).json());

      expect(listed.views).toEqual([{ id, name: 'Filed by me', filters: filedByMe }]);
    });
  });

  test.concurrent('a view stored before the creator filter is read back without one', async () => {
    await withApp(async (harness) => {
      const id = harness.deps.ids.generate();
      await harness.deps.db.insert(savedBoardViews).values({
        id,
        userId: harness.adminId,
        name: 'Before the creator filter',
        filters: MINE,
        createdAt: harness.deps.clock.nowDate(),
        createdBy: harness.adminId,
      });

      const listed = ListBody.parse(await (await harness.asAdmin(PATH)).json());

      expect(listed.views).toStrictEqual([{ id, name: 'Before the creator filter', filters: MINE }]);
    });
  });

  test.concurrent('answers are never cached', async () => {
    await withApp(async (harness) => {
      const listed = await harness.asAdmin(PATH);
      const missing = await harness.asAdmin(`${PATH}/no-such-view`, { method: 'DELETE' });

      expect(listed.headers.get('cache-control')).toBe('private, no-store');
      expect(missing.headers.get('cache-control')).toBe('private, no-store');
    });
  });

  test.concurrent('delete removes the view from the list', async () => {
    await withApp(async (harness) => {
      const id = await create(harness, 'Before', EVERYTHING);

      const listed = ListBody.parse(await (await harness.asAdmin(PATH)).json());
      const deleted = await harness.asAdmin(`${PATH}/${id}`, { method: 'DELETE' });
      const afterDelete = await harness.asAdmin(PATH);

      expect(listed.views).toEqual([{ id, name: 'Before', filters: EVERYTHING }]);
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ deleted: id });
      expect(await names(afterDelete)).toEqual([]);
    });
  });

  test.concurrent('the view of one person cannot be deleted by another, an admin included', async () => {
    await withApp(async (harness) => {
      const ofAdmin = await create(harness, 'Admins view');
      const ofMemberResponse = await harness.asMember(PATH, {
        method: 'POST',
        body: { name: 'Members view', filters: MINE },
      });
      const ofMember = ViewBody.parse(await ofMemberResponse.json()).view.id;

      const deletedByMember = await harness.asMember(`${PATH}/${ofAdmin}`, { method: 'DELETE' });
      const deletedByAdmin = await harness.asAdmin(`${PATH}/${ofMember}`, { method: 'DELETE' });

      expect(
        await Promise.all(
          [deletedByMember, deletedByAdmin].map(async (response) => [
            response.status,
            ErrorBody.parse(await response.json()).error,
          ]),
        ),
      ).toEqual(Array.from({ length: 2 }, () => [404, 'view_not_found']));
      expect(await names(await harness.asAdmin(PATH))).toEqual(['Admins view']);
      expect(await names(await harness.asMember(PATH))).toEqual(['Members view']);
    });
  });

  test.concurrent('an unknown view answers 404 on delete', async () => {
    await withApp(async (harness) => {
      const deleted = await harness.asAdmin(`${PATH}/no-such-view`, { method: 'DELETE' });

      expect(deleted.status).toBe(404);
    });
  });
});

describe('who may reach saved board views', () => {
  test.concurrent('a caller without a session gets 401 on every route', async () => {
    await withApp(async (harness) => {
      const responses = await Promise.all([
        harness.call(PATH),
        harness.call(PATH, { method: 'POST', body: { name: 'x', filters: MINE } }),
        harness.call(`${PATH}/any`, { method: 'DELETE' }),
      ]);

      expect(responses.map((response) => response.status)).toEqual([401, 401, 401]);
    });
  });

  test.concurrent(
    'a bearer token is refused with session_required, because views belong to a person at the board',
    async () => {
      await withApp(async (harness) => {
        const { adminToken, call } = harness;
        const responses = await Promise.all([
          call(PATH, { bearer: adminToken }),
          call(PATH, { bearer: adminToken, method: 'POST', body: { name: 'x', filters: MINE } }),
          call(`${PATH}/any`, { bearer: adminToken, method: 'DELETE' }),
        ]);

        expect(responses.map((response) => response.status)).toEqual([403, 403, 403]);
        expect(
          await Promise.all(responses.map(async (response) => ErrorBody.parse(await response.json()).error)),
        ).toEqual(Array.from({ length: 3 }, () => 'session_required'));
      });
    },
  );

  test.concurrent('a session write from another origin is refused and saves nothing', async () => {
    await withApp(async (harness) => {
      const foreign = await harness.call(PATH, {
        method: 'POST',
        cookie: 'alice-session',
        origin: 'https://evil.example',
        body: { name: 'x', filters: MINE },
      });
      const absent = await harness.call(PATH, {
        method: 'POST',
        cookie: 'alice-session',
        body: { name: 'x', filters: MINE },
      });

      expect([foreign.status, absent.status]).toEqual([403, 403]);
      expect(await harness.deps.db.select().from(savedBoardViews)).toEqual([]);
    });
  });
});

describe('what a saved board view refuses', () => {
  test.concurrent('a body that is not a name with a snapshot answers 400 and saves nothing', async () => {
    await withApp(async (harness) => {
      const bodies: unknown[] = [
        { name: '   ', filters: MINE },
        { name: 'x', filters: { ...MINE, severity: 'S9' } },
        { name: 'x', filters: { ...MINE, extra: true } },
        { name: 'x' },
        { filters: MINE },
      ];

      const responses = await Promise.all(bodies.map((body) => harness.asAdmin(PATH, { method: 'POST', body })));
      const malformed = await harness.asAdmin(PATH, { method: 'POST', body: '{not json' });

      expect(responses.map((response) => response.status)).toEqual(bodies.map(() => 400));
      expect(ErrorBody.parse(await responses[0]?.json()).error).toBe('invalid_request');
      expect(ErrorBody.parse(await malformed.json()).error).toBe('invalid_json');
      expect(await harness.deps.db.select().from(savedBoardViews)).toEqual([]);
    });
  });

  test.concurrent('a snapshot that filters nothing answers 400 no_filters', async () => {
    await withApp(async (harness) => {
      const none: SavedBoardFilters = { ...MINE, origin: { source: null, project: null }, assignee: { kind: 'all' } };

      const response = await harness.asAdmin(PATH, { method: 'POST', body: { name: 'Nothing', filters: none } });

      expect([response.status, ErrorBody.parse(await response.json()).error]).toEqual([400, 'no_filters']);
    });
  });

  test.concurrent(
    'text the patient-data gate refuses answers 422 with the field and the rule, and saves nothing',
    async () => {
      await withApp(async (harness) => {
        const named = await harness.asAdmin(PATH, {
          method: 'POST',
          body: { name: 'test@example.invalid', filters: MINE },
        });
        const searched = await harness.asAdmin(PATH, {
          method: 'POST',
          body: { name: 'Fine', filters: { ...MINE, text: 'test@example.invalid' } },
        });
        const creator = await harness.asAdmin(PATH, {
          method: 'POST',
          body: {
            name: 'Fine',
            filters: { ...MINE, createdBy: { kind: 'user', id: DESK_USER_ID, handle: 'test@example.invalid' } },
          },
        });
        await create(harness, 'Fine');

        expect(named.status).toBe(422);
        expect(await named.json()).toEqual({
          error: 'text_refused',
          fields: [{ field: 'name', rule: 'email', hint: FREE_TEXT_HINTS.email }],
        });
        expect(await searched.json()).toEqual({
          error: 'text_refused',
          fields: [{ field: 'text', rule: 'email', hint: FREE_TEXT_HINTS.email }],
        });
        expect(await creator.json()).toEqual({
          error: 'text_refused',
          fields: [{ field: 'createdBy', rule: 'email', hint: FREE_TEXT_HINTS.email }],
        });
        expect(await names(await harness.asAdmin(PATH))).toEqual(['Fine']);
      });
    },
  );

  test.concurrent('the view after the limit answers 409 with the limit', async () => {
    await withApp(async (harness) => {
      const now = harness.deps.clock.nowDate();
      await harness.deps.db.insert(savedBoardViews).values(
        Array.from({ length: SAVED_BOARD_VIEW_LIMIT }, (_, index) => ({
          id: harness.deps.ids.generate(),
          userId: harness.adminId,
          name: `view ${index}`,
          filters: MINE,
          createdAt: now,
          createdBy: harness.adminId,
        })),
      );

      const response = await harness.asAdmin(PATH, { method: 'POST', body: { name: 'one too many', filters: MINE } });
      const other = await harness.asMember(PATH, { method: 'POST', body: { name: 'first of bob', filters: MINE } });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'view_limit_reached', limit: SAVED_BOARD_VIEW_LIMIT });
      expect(other.status).toBe(201);
    });
  });

  test.concurrent('without the redaction port a save answers 503 and a list still works', async () => {
    await withApp(
      async (harness) => {
        const saved = await harness.asAdmin(PATH, { method: 'POST', body: { name: 'x', filters: MINE } });
        const listed = await harness.asAdmin(PATH);

        expect([saved.status, listed.status]).toEqual([503, 200]);
        expect(ErrorBody.parse(await saved.json()).error).toBe('desk_tickets_unavailable');
      },
      { deskTickets: false },
    );
  });
});
