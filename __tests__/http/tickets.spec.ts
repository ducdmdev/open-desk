import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { githubMirrorCursors } from '@desk/database/schemas/github-mirror-cursors.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { notifications } from '@desk/database/schemas/notifications.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { type AuthDeps, getUser } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  createTicketEvents,
  GITHUB_MIRROR_ACTOR,
  type IssueBodySearch,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
} from '@desk/domain/ticket-context.ts';
import { TICKET_TITLE } from '@desk/domain/ticket-templates.ts';
import { addComment, createTicket } from '@desk/domain/tickets.ts';
import { createIssueBodySearch } from '@desk/github/issue-body-search.ts';
import { createApp } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createGithubAppTransports } from '@desk/resources/github-app-transport.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { FREE_TEXT_HINTS } from '@desk/utilities/free-text-gate.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { CORPUS_TEXTS } from '@tests/fixtures/external-prose.ts';
import { createFakeGithubApi, type FakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { holdIssue } from '@tests/fixtures/held-issue.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { corpusHits } from '@tests/fixtures/phi-corpus.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq, inArray } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'http://localhost:3600';

type CallInit = Omit<RequestInit, 'body'> & { bearer?: string; cookie?: string; origin?: string; body?: unknown };

type Harness = {
  deps: AuthDeps;
  events: StatusChangedEvent[];
  sessions: Map<string, string>;
  adminToken: string;
  memberToken: string;
  outsiderToken: string;
  adminId: string;
  memberId: string;
  outsiderId: string;
  call(path: string, init?: CallInit): Promise<Response>;
};

type AppOptions = {
  deskTickets?: boolean;
  bodySearch?: (context: { deps: AuthDeps; redact: RedactUtility }) => IssueBodySearch;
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

async function withApp(run: (harness: Harness) => Promise<void>, options: AppOptions = {}): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const sessions = new Map<string, string>();
    const events: StatusChangedEvent[] = [];
    const ticketEvents = createTicketEvents({ onListenerError: () => undefined });
    ticketEvents.onStatusChanged((event) => {
      events.push(event);
    });
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: fakeSessionResolver(deps, sessions),
      ticketEvents,
      ...(options.deskTickets === false ? {} : { deskTickets: { redact } }),
      ...(options.bodySearch === undefined ? {} : { bodySearch: options.bodySearch({ deps, redact }) }),
      projectAccess: everyProject,
    });
    const adminId = await insertUser(deps, { login: 'alice', role: 'admin', verified: true });
    const memberId = await insertUser(deps, { login: 'bob', role: 'member', internalTeam: true, verified: true });
    const outsiderId = await insertUser(deps, { login: 'carol', role: 'member' });
    await run({
      deps,
      events,
      sessions,
      adminId,
      memberId,
      outsiderId,
      adminToken: await mintTokenFor(deps, adminId),
      memberToken: await mintTokenFor(deps, memberId),
      outsiderToken: await mintTokenFor(deps, outsiderId),
      call: async (path, init = {}) => {
        const { bearer, cookie, origin, headers, body, ...rest } = init;
        const merged = new Headers(headers);
        if (bearer !== undefined) merged.set('authorization', `Bearer ${bearer}`);
        if (cookie !== undefined) merged.set('cookie', `desk_session=${cookie}`);
        if (origin !== undefined) merged.set('origin', origin);
        if (body !== undefined) merged.set('content-type', 'application/json');
        const payload = body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) };
        return app.request(path, { ...rest, ...payload, headers: merged });
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const TicketBody = z.object({
  ticket: z.object({
    id: z.string().nonempty(),
    key: z.string().regex(/^DESK-\d+$/),
    title: z.string(),
    status: z.object({ key: z.string() }),
  }),
});

const HistoryBody = z.object({
  history: z.array(
    z.object({
      field: z.string(),
      from: z.unknown(),
      to: z.unknown(),
      via: z.string(),
      forced: z.boolean(),
      actor: z.object({ kind: z.string(), userId: z.string().nullish(), handle: z.string().nullish() }),
    }),
  ),
});

const ListBody = z.object({
  tickets: z.array(z.object({ key: z.string() })),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
});

async function mirrorTicket(
  harness: Harness,
  input: { title: string; repo: string; number: number; labels: string[]; authorLogin?: string },
): Promise<string> {
  const created = await createTicket(
    { ...harness.deps, events: createTicketEvents({ onListenerError: () => undefined }), access: SYSTEM_ACCESS },
    {
      source: 'github',
      fields: { title: input.title },
      actor: GITHUB_MIRROR_ACTOR,
      github: {
        repo: input.repo,
        issueNumber: input.number,
        issueUrl: `https://github.com/${input.repo}/issues/${input.number}`,
        labels: input.labels,
        updatedAt: harness.deps.clock.nowDate(),
        ...(input.authorLogin === undefined ? {} : { authorLogin: input.authorLogin }),
      },
    },
  );
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

async function errorTicket(harness: Harness, input: { title: string; hash: string }): Promise<string> {
  const { deps } = harness;
  const now = deps.clock.nowDate();
  const fingerprintId = deps.ids.generate();
  await deps.db.insert(fingerprints).values({
    id: fingerprintId,
    projectId: await defaultProjectId(deps.db),
    hash: input.hash,
    keyParts: {
      service: 'shop-backend',
      kind: 'log',
      codeOrType: null,
      operation: null,
      messageTemplate: 'failed',
    },
    firstSeenAt: now,
    lastSeenAt: now,
    createdAt: now,
    createdBy: 'test',
  });
  const created = await createTicket(
    { ...deps, events: createTicketEvents({ onListenerError: () => undefined }), access: SYSTEM_ACCESS },
    { source: 'error', fields: { title: input.title, fingerprintId }, actor: SYSTEM_JOB_ACTOR },
  );
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

const BUG_SECTIONS = {
  type: 'bug',
  summary: 'Something fails',
  reproduction: 'Open the page',
  expectedResult: 'It works',
};

const TASK_SECTIONS = { type: 'task', summary: 'A piece of work', acceptanceCriteria: 'The work is merged' };

async function createVia(harness: Harness, body: Record<string, unknown>, bearer = harness.memberToken) {
  const response = await harness.call('/api/tickets', {
    method: 'POST',
    bearer,
    body: 'type' in body ? body : { ...TASK_SECTIONS, ...body },
  });
  expect(response.status).toBe(201);
  return TicketBody.parse(await response.json()).ticket;
}

describe('tickets REST', () => {
  test.concurrent('a ticket created through the API is a desk ticket', async () => {
    await withApp(async (harness) => {
      const ticket = await createVia(harness, { title: 'Filed through the API' });

      const [row] = await harness.deps.db
        .select({ source: tickets.source })
        .from(tickets)
        .where(eq(tickets.key, ticket.key));

      expect(row).toEqual({ source: 'desk' });
    });
  });

  test.concurrent(
    'the verification walk: create, refused skip, forced move, comment, three history entries',
    async () => {
      await withApp(async (harness) => {
        const { call, adminToken, events } = harness;
        const ticket = await createVia(harness, { title: 'Checkout throws on empty cart' }, adminToken);

        const refused = await call(`/api/tickets/${ticket.key}/status`, {
          method: 'POST',
          bearer: adminToken,
          body: { status: 'in-progress' },
        });
        const forced = await call(`/api/tickets/${ticket.key}/status`, {
          method: 'POST',
          bearer: adminToken,
          body: { status: 'in-progress', force: true },
        });
        const comment = await call(`/api/tickets/${ticket.key}/comments`, {
          method: 'POST',
          bearer: adminToken,
          body: { body: 'Forced: hotfix already in flight' },
        });
        const history = await call(`/api/tickets/${ticket.key}/history`, { bearer: adminToken });

        expect(refused.status).toBe(409);
        expect(await refused.json()).toEqual({
          error: 'transition_not_allowed',
          from: 'backlog',
          to: 'in-progress',
          allowed: ['ready', 'closed'],
        });
        expect(forced.status).toBe(200);
        expect(await forced.json()).toMatchObject({ forced: true, ticket: { status: { key: 'in-progress' } } });
        expect(comment.status).toBe(201);
        expect(history.status).toBe(200);
        const entries = HistoryBody.parse(await history.json()).history;
        expect(entries.map((entry) => [entry.field, entry.from, entry.to, entry.forced, entry.via])).toEqual([
          ['created', null, { status: 'backlog', title: 'Checkout throws on empty cart' }, false, 'api'],
          ['status', 'backlog', 'in-progress', true, 'api'],
          ['comment', null, expect.objectContaining({ kind: 'comment' }), false, 'api'],
        ]);
        expect(entries[1]?.actor).toEqual({ kind: 'user', userId: harness.adminId, handle: 'alice' });
        expect(events.map((event) => [event.from.key, event.to.key, event.forced])).toEqual([
          ['backlog', 'in-progress', true],
        ]);
      });
    },
  );

  test.concurrent('a member may move along the table but not force', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const ticket = await createVia(harness, { title: 'Member flow' });

      const forced = await call(`/api/tickets/${ticket.key}/status`, {
        method: 'POST',
        bearer: memberToken,
        body: { status: 'closed', force: true },
      });
      const skip = await call(`/api/tickets/${ticket.key}/status`, {
        method: 'POST',
        bearer: memberToken,
        body: { status: 'ready-on-staging', force: true },
      });

      expect(forced.status).toBe(200);
      expect(await forced.json()).toMatchObject({ forced: false });
      expect(skip.status).toBe(403);
      expect(await skip.json()).toEqual({ error: 'force_not_permitted' });
    });
  });

  test.concurrent('every adjacent seeded transition succeeds over HTTP', async () => {
    await withApp(async (harness) => {
      const ticket = await createVia(harness, { title: 'Walk the whole workflow' });
      const path = [
        'ready',
        'in-progress',
        'fix-merged',
        'ready-on-dev',
        'ready-on-staging',
        'closed',
        'backlog',
        'ready',
        'backlog',
      ];

      const statuses: number[] = [];
      for (const status of path) {
        const response = await harness.call(`/api/tickets/${ticket.key}/status`, {
          method: 'POST',
          bearer: harness.memberToken,
          body: { status },
        });
        statuses.push(response.status);
      }

      expect(statuses).toEqual(path.map(() => 200));
    });
  });

  test.concurrent('PATCH writes one history row per changed field; repeating it writes none', async () => {
    await withApp(async (harness) => {
      const { call, memberToken, memberId } = harness;
      const ticket = await createVia(harness, { title: 'Patch me' });
      const patch = { title: 'Patched', severity: 'S2', assigneeUserId: memberId, labels: ['ui'] };

      const first = await call(`/api/tickets/${ticket.key}`, { method: 'PATCH', bearer: memberToken, body: patch });
      const second = await call(`/api/tickets/${ticket.key}`, { method: 'PATCH', bearer: memberToken, body: patch });
      const history = HistoryBody.parse(
        await (await call(`/api/tickets/${ticket.key}/history`, { bearer: memberToken })).json(),
      ).history;

      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({
        changed: ['title', 'severity', 'assigneeUserId', 'labels'],
        ticket: { title: 'Patched', severity: 'S2', assignee: { id: memberId, handle: 'bob' }, labels: ['ui'] },
      });
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ changed: [] });
      expect(history.map((entry) => entry.field)).toEqual(['created', 'title', 'severity', 'assigneeUserId', 'labels']);
    });
  });

  test.concurrent('a ticket names the analysis texts a person wrote or emptied, and by whom', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const key = await errorTicket(harness, { title: 'Whose words', hash: 'a'.repeat(64) });
      const read = async () =>
        z
          .object({
            personFields: z
              .array(z.object({ field: z.string(), by: z.string().nullable(), via: z.string() }))
              .nullish(),
          })
          .parse(await (await call(`/api/tickets/${key}`, { bearer: memberToken })).json()).personFields;
      const untouched = await read();

      await call(`/api/tickets/${key}`, {
        method: 'PATCH',
        bearer: memberToken,
        body: { summary: 'In our words.', suspectedRootCause: 'A guess of ours.', severity: 'S2' },
      });
      await call(`/api/tickets/${key}`, { method: 'PATCH', bearer: memberToken, body: { suspectedRootCause: null } });

      expect(untouched).toBeUndefined();
      expect(await read()).toEqual([
        { field: 'summary', by: 'bob', via: 'api' },
        { field: 'suspectedRootCause', by: 'bob', via: 'api' },
      ]);
    });
  });

  test.concurrent(
    'PATCH rejects nulling a required field, unknown or system-only fields and empty patches',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken } = harness;
        const ticket = await createVia(harness, { title: 'Validate me' });

        const nullTitle = await call(`/api/tickets/${ticket.key}`, {
          method: 'PATCH',
          bearer: memberToken,
          body: { title: null },
        });
        const unknown = await call(`/api/tickets/${ticket.key}`, {
          method: 'PATCH',
          bearer: memberToken,
          body: { statusId: 'x' },
        });
        const empty = await call(`/api/tickets/${ticket.key}`, { method: 'PATCH', bearer: memberToken, body: {} });
        const evidence = await call(`/api/tickets/${ticket.key}`, {
          method: 'PATCH',
          bearer: memberToken,
          body: { evidence: { excerpt: 'pasted log line', traceIds: [] } },
        });
        const badAssignee = await call(`/api/tickets/${ticket.key}`, {
          method: 'PATCH',
          bearer: memberToken,
          body: { assigneeUserId: 'nobody' },
        });

        expect([nullTitle.status, unknown.status, empty.status, evidence.status, badAssignee.status]).toEqual([
          400, 400, 400, 400, 400,
        ]);
        expect(await badAssignee.json()).toEqual({ error: 'assignee_invalid' });
      });
    },
  );

  test.concurrent('GET /api/tickets filters by status and severity and refuses unknown sort fields', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const s2 = await createVia(harness, { ...BUG_SECTIONS, title: 'Severe', severity: 'S2' });
      await createVia(harness, { ...BUG_SECTIONS, title: 'Mild', severity: 'S4' });
      const moved = await createVia(harness, { ...BUG_SECTIONS, title: 'Severe but moved', severity: 'S2' });
      await call(`/api/tickets/${moved.key}/status`, {
        method: 'POST',
        bearer: memberToken,
        body: { status: 'ready' },
      });

      const filtered = await call('/api/tickets?status=backlog&severity=S2', { bearer: memberToken });
      const multi = await call('/api/tickets?status=backlog,ready&severity=S2&sort=key&direction=asc', {
        bearer: memberToken,
      });
      const injected = await call('/api/tickets?sort=title;drop%20table%20tickets', { bearer: memberToken });
      const badLimit = await call('/api/tickets?limit=100000', { bearer: memberToken });

      expect(filtered.status).toBe(200);
      expect(ListBody.parse(await filtered.json())).toEqual({
        tickets: [expect.objectContaining({ key: s2.key })],
        total: 1,
        limit: 50,
        offset: 0,
      });
      expect(ListBody.parse(await multi.json()).tickets.map((item) => item.key)).toEqual([s2.key, moved.key]);
      expect(injected.status).toBe(400);
      expect(badLimit.status).toBe(400);
    });
  });

  test.concurrent(
    'GET /api/tickets filters by source and by repository, and every item carries source, repository and GitHub labels',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken } = harness;
        const desk = await createVia(harness, { title: 'Filed by hand' });
        const kiosk = await mirrorTicket(harness, {
          title: 'Kiosk idle',
          repo: 'acme/kiosk',
          number: 88,
          labels: ['bug'],
        });
        const core = await mirrorTicket(harness, {
          title: 'Calendar export',
          repo: 'acme/shop',
          number: 1701,
          labels: ['bug', 'frontend'],
        });
        const Item = z.object({
          key: z.string(),
          source: z.enum(['error', 'github', 'desk']),
          githubRepo: z.string().nullable(),
          githubLabels: z.array(z.string()),
        });
        const keysOf = async (query: string) => {
          const response = await call(`/api/tickets?sort=key&direction=asc${query}`, { bearer: memberToken });
          expect(response.status).toBe(200);
          return z.object({ tickets: z.array(Item), total: z.number() }).parse(await response.json());
        };

        const everything = await keysOf('');
        const github = await keysOf('&source=github');
        const none = await keysOf('&source=error');
        const byRepo = await keysOf('&repo=acme/kiosk');
        const byRepoCase = await keysOf('&repo=Acme/Kiosk');
        const both = await keysOf('&source=desk&repo=acme/kiosk');

        expect(everything.tickets).toEqual([
          { key: desk.key, source: 'desk', githubRepo: null, githubLabels: [] },
          { key: kiosk, source: 'github', githubRepo: 'acme/kiosk', githubLabels: ['bug'] },
          { key: core, source: 'github', githubRepo: 'acme/shop', githubLabels: ['bug', 'frontend'] },
        ]);
        expect(github.tickets.map((item) => item.key)).toEqual([kiosk, core]);
        expect(github.total).toBe(2);
        expect(none).toEqual({ tickets: [], total: 0 });
        expect(byRepo.tickets.map((item) => item.key)).toEqual([kiosk]);
        expect(byRepoCase.tickets.map((item) => item.key)).toEqual([kiosk]);
        expect(both.tickets).toEqual([]);

        const detail = await call(`/api/tickets/${core}`, { bearer: memberToken });
        expect(await detail.json()).toMatchObject({
          ticket: {
            key: core,
            source: 'github',
            githubRepo: 'acme/shop',
            githubLabels: ['bug', 'frontend'],
            githubIssueNumber: 1701,
            githubIssueUrl: 'https://github.com/acme/shop/issues/1701',
          },
        });
      });
    },
  );

  test.concurrent('GET /api/tickets refuses an unknown source and a repository that is not owner/name', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;

      const statuses = await Promise.all(
        ['source=jira', 'source=', 'repo=shop', 'repo=a/b/c', 'repo=../etc', 'repo='].map(
          async (query) => (await call(`/api/tickets?${query}`, { bearer: memberToken })).status,
        ),
      );

      expect(statuses).toEqual([400, 400, 400, 400, 400, 400]);
    });
  });

  test.concurrent('a person cannot write the fields the mirror owns, on PATCH or on create', async () => {
    await withApp(async (harness) => {
      const { call, memberToken, adminToken } = harness;
      const key = await mirrorTicket(harness, {
        title: 'Mirrored',
        repo: 'acme/shop',
        number: 7,
        labels: ['bug'],
      });

      const patches = await Promise.all(
        [
          { source: 'desk' },
          { githubRepo: 'evil/repo' },
          { githubLabels: ['hijack'] },
          { githubUpdatedAt: '2026-01-01T00:00:00.000Z' },
        ].map(async (body) => {
          const response = await call(`/api/tickets/${key}`, { method: 'PATCH', bearer: adminToken, body });
          const refusal = z.object({ issues: z.array(z.object({ code: z.string() })) }).parse(await response.json());
          return [response.status, refusal.issues.map((issue) => issue.code)];
        }),
      );
      const create = await call('/api/tickets', {
        method: 'POST',
        bearer: memberToken,
        body: {
          ...TASK_SECTIONS,
          title: 'Pretends to be mirrored',
          source: 'github',
          githubRepo: 'acme/shop',
        },
      });

      expect(patches).toEqual(Array.from({ length: 4 }, () => [400, expect.arrayContaining(['unrecognized_keys'])]));
      expect(create.status).toBe(400);
      const after = await call(`/api/tickets/${key}`, { bearer: memberToken });
      expect(await after.json()).toMatchObject({
        ticket: { source: 'github', githubRepo: 'acme/shop', githubLabels: ['bug'] },
      });
    });
  });

  test.concurrent('GET /api/tickets/:key returns comments, history tail and links; unknown keys 404', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const ticket = await createVia(harness, { title: 'Detail' });
      const link = await call(`/api/tickets/${ticket.key}/links`, {
        method: 'POST',
        bearer: memberToken,
        body: { kind: 'pr', url: 'https://github.com/acme/shop/pull/7', number: 7 },
      });
      const again = await call(`/api/tickets/${ticket.key}/links`, {
        method: 'POST',
        bearer: memberToken,
        body: { kind: 'pr', url: 'https://github.com/acme/shop/pull/7', number: 7 },
      });
      const badUrl = await call(`/api/tickets/${ticket.key}/links`, {
        method: 'POST',
        bearer: memberToken,
        body: { kind: 'pr', url: 'javascript:alert(1)' },
      });

      const detail = await call(`/api/tickets/${ticket.key}`, { bearer: memberToken });
      const missing = await call('/api/tickets/DESK-999999', { bearer: memberToken });
      const malformed = await call('/api/tickets/not-a-key', { bearer: memberToken });

      expect([link.status, again.status, badUrl.status]).toEqual([201, 200, 400]);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({
        ticket: { key: ticket.key, comments: [], links: [{ kind: 'pr', number: 7 }] },
      });
      expect(missing.status).toBe(404);
      expect(malformed.status).toBe(404);
    });
  });

  test.concurrent(
    'an account outside the team reads and writes a ticket without its GitHub numbers and links',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, outsiderToken } = harness;
        const issueUrl = 'https://github.com/acme/shop/issues/86421';
        const trace = 'https://traces.example.com/trace/4bf92f3577b34da6';
        const pull = { kind: 'pr', url: 'https://github.com/acme/shop/pull/74321', state: 'open' };
        const key = await mirrorTicket(harness, {
          title: 'GitHub issue #86421',
          repo: 'acme/shop',
          number: 86421,
          labels: ['bug'],
        });
        const link = (bearer: string, body: unknown) =>
          call(`/api/tickets/${key}/links`, { method: 'POST', bearer, body });
        await link(memberToken, pull);
        await link(memberToken, { kind: 'trace', url: trace });
        await link(memberToken, { kind: 'trace', url: issueUrl });

        const patched = await call(`/api/tickets/${key}`, {
          method: 'PATCH',
          bearer: outsiderToken,
          body: { summary: 'Reported by phone' },
        });
        const patchedBody = await patched.json();
        const moved = await call(`/api/tickets/${key}/status`, {
          method: 'POST',
          bearer: outsiderToken,
          body: { status: TicketBody.parse(patchedBody).ticket.status.key },
        });
        const linkedAgain = await link(outsiderToken, pull);
        const read = async (path: string, bearer: string) => (await call(path, { bearer })).json();
        const detail = await read(`/api/tickets/${key}`, outsiderToken);
        const list = await read('/api/tickets', outsiderToken);
        const history = await read(`/api/tickets/${key}/history`, outsiderToken);

        expect([patched.status, moved.status, linkedAgain.status]).toEqual([200, 200, 200]);
        const outside = JSON.stringify([
          patchedBody,
          await moved.json(),
          await linkedAgain.json(),
          detail,
          list,
          history,
        ]);
        expect(outside).not.toMatch(
          /(?<![0-9a-f-])(?:86421|74321)(?![0-9a-f-])|github\.com\/acme\/shop\/(?:issues|pull)/,
        );
        expect(detail).toMatchObject({
          ticket: {
            title: 'GitHub issue',
            githubIssueUrl: null,
            links: [{ kind: 'trace', url: trace }],
            hiddenLinks: { count: 2, why: expect.stringContaining('does not see GitHub links') },
          },
        });
        expect(await read(`/api/tickets/${key}`, memberToken)).not.toHaveProperty('ticket.hiddenLinks');

        expect(await read(`/api/tickets/${key}`, memberToken)).toMatchObject({
          ticket: {
            title: 'GitHub issue #86421',
            githubIssueNumber: 86421,
            githubIssueUrl: issueUrl,
            links: [
              { kind: 'pr', number: 74321 },
              { kind: 'trace', url: trace },
              { kind: 'trace', url: issueUrl },
            ],
          },
        });
        expect(await read('/api/tickets', memberToken)).toMatchObject({
          tickets: [{ key, githubIssueUrl: issueUrl }],
        });
        const Page = z.object({ history: z.array(z.object({ id: z.string().nonempty() })) });
        const idsOf = (body: unknown) => Page.parse(body).history.map((entry) => entry.id);
        expect(idsOf(history)).toEqual(idsOf(await read(`/api/tickets/${key}/history`, memberToken)));
      });
    },
  );

  test.concurrent(
    'a text search outside the team neither finds nor counts the issue number of a stand-in title',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, outsiderToken } = harness;
        const mirrored = await mirrorTicket(harness, {
          title: 'GitHub issue #86421',
          repo: 'acme/shop',
          number: 86421,
          labels: [],
        });
        const typed = await createVia(harness, { title: 'Export fails for large sites' });
        const search = async (bearer: string, text: string) => {
          const response = await call(`/api/tickets?text=${encodeURIComponent(text)}`, { bearer });
          const { tickets: rows, total } = ListBody.parse(await response.json());
          return { keys: rows.map((row) => row.key), total };
        };
        const nothing = { keys: [], total: 0 };

        expect(await search(outsiderToken, '86421')).toEqual(nothing);
        expect(await search(outsiderToken, 'issue #8')).toEqual(nothing);
        expect(await search(outsiderToken, 'github issue')).toEqual({ keys: [mirrored], total: 1 });
        expect(await search(outsiderToken, 'large sites')).toEqual({ keys: [typed.key], total: 1 });
        expect(await search(memberToken, '86421')).toEqual({ keys: [mirrored], total: 1 });
      });
    },
  );

  test.concurrent(
    'a link takes a number the column can hold, and a pull request link derives it from the URL',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken } = harness;
        const ticket = await createVia(harness, { title: 'Link numbers' });
        const link = (body: Record<string, unknown>) =>
          call(`/api/tickets/${ticket.key}/links`, { method: 'POST', bearer: memberToken, body });
        const prUrl = (number: number) => `https://github.com/acme/shop/pull/${number}`;

        const overflow = await link({ kind: 'pr', url: prUrl(5), number: 99_999_999_999 });
        const column = await link({
          kind: 'issue',
          url: 'https://github.com/acme/shop/issues/5',
          number: 2_147_483_648,
        });
        const derived = await link({ kind: 'pr', url: prUrl(8001) });

        expect([overflow.status, column.status]).toEqual([400, 400]);
        expect(await overflow.json()).toMatchObject({ error: 'invalid_request' });
        expect(derived.status).toBe(201);
        expect(await derived.json()).toMatchObject({ created: true, link: { number: 8001, url: prUrl(8001) } });
      });
    },
  );

  test.concurrent('a link with an empty or blank state is stored with no state, as over MCP', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const ticket = await createVia(harness, { title: 'Link states' });
      const link = (number: number, state: string) =>
        call(`/api/tickets/${ticket.key}/links`, {
          method: 'POST',
          bearer: memberToken,
          body: { kind: 'pr', url: `https://github.com/acme/shop/pull/${number}`, state },
        });

      const empty = await link(61, '');
      const blank = await link(62, '   ');
      const padded = await link(63, ' merged ');
      const tooLong = await link(64, 'x'.repeat(33));

      expect([empty.status, blank.status, padded.status, tooLong.status]).toEqual([201, 201, 201, 400]);
      expect([await empty.json(), await blank.json(), await padded.json()]).toMatchObject([
        { link: { number: 61, state: null } },
        { link: { number: 62, state: null } },
        { link: { number: 63, state: 'merged' } },
      ]);
    });
  });

  test.concurrent(
    'a pull request link needs a GitHub pull request URL and the REST codes match the MCP ones',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken } = harness;
        const ticket = await createVia(harness, { title: 'Link kinds' });
        const link = (body: Record<string, unknown>) =>
          call(`/api/tickets/${ticket.key}/links`, { method: 'POST', bearer: memberToken, body });

        const issueAsPull = await link({ kind: 'pr', url: 'https://github.com/acme/shop/issues/12' });
        const otherHost = await link({ kind: 'pr', url: 'https://example.com/acme/shop/pull/12' });
        const contradiction = await link({
          kind: 'pr',
          url: 'https://github.com/acme/shop/pull/9002',
          number: 7777,
        });
        const first = await link({ kind: 'pr', url: 'https://github.com/Acme/Shop/pull/9001/files' });
        const variant = await link({ kind: 'pr', url: 'https://github.com/acme/shop/pull/9001' });
        const issue = await link({
          kind: 'issue',
          url: 'https://github.com/acme/shop/issues/12',
          number: 12,
        });

        expect(issueAsPull.status).toBe(400);
        expect(await issueAsPull.json()).toEqual({ error: 'invalid_pull_url' });
        expect(otherHost.status).toBe(400);
        expect(contradiction.status).toBe(400);
        expect(await contradiction.json()).toEqual({ error: 'pull_number_mismatch', urlNumber: 9002 });
        expect(first.status).toBe(201);
        expect(await first.json()).toMatchObject({
          created: true,
          link: { url: 'https://github.com/Acme/Shop/pull/9001', number: 9001 },
        });
        expect(variant.status).toBe(200);
        expect(await variant.json()).toMatchObject({ created: false });
        expect(issue.status).toBe(201);
      });
    },
  );

  test.concurrent('PATCH refuses null for the fields that cannot be cleared and clears the others', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const ticket = await createVia(harness, { title: 'Clear what can be cleared' });
      const patch = (body: Record<string, unknown>) =>
        call(`/api/tickets/${ticket.key}`, { method: 'PATCH', bearer: memberToken, body });

      const refused = await Promise.all(['title', 'labels', 'environments'].map((field) => patch({ [field]: null })));
      const cleared = await patch({ summary: null, labels: [] });

      expect(refused.map((response) => response.status)).toEqual([400, 400, 400]);
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ ticket: { summary: null, labels: [] } });
    });
  });

  test.concurrent('POST status to the current status stores the comment of a person', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const ticket = await createVia(harness, { title: 'Stay and say why' });

      const same = await call(`/api/tickets/${ticket.key}/status`, {
        method: 'POST',
        bearer: memberToken,
        body: { status: 'backlog', comment: 'Waiting for the design review' },
      });
      const detail = await call(`/api/tickets/${ticket.key}`, { bearer: memberToken });

      expect(same.status).toBe(200);
      expect(await same.json()).toMatchObject({
        unchanged: true,
        comment: { body: 'Waiting for the design review', kind: 'comment' },
      });
      expect(await detail.json()).toMatchObject({ ticket: { comments: [{ body: 'Waiting for the design review' }] } });
    });
  });

  test.concurrent('GET /api/tickets filters open or closed and reads label and environment without case', async () => {
    await withApp(async (harness) => {
      const { call, memberToken, adminToken } = harness;
      const open = await createVia(harness, {
        ...BUG_SECTIONS,
        title: 'Still open',
        environments: ['Staging'],
        labels: ['Auth-Flow'],
      });
      const closed = await createVia(harness, { title: 'Closed one' });
      const mirrored = await mirrorTicket(harness, {
        title: 'Mirrored',
        repo: 'acme/shop',
        number: 31,
        labels: ['Hotfix'],
      });
      await call(`/api/tickets/${closed.key}/status`, {
        method: 'POST',
        bearer: adminToken,
        body: { status: 'closed', force: true },
      });
      const keysOf = async (query: string) => {
        const response = await call(`/api/tickets?sort=key&direction=asc${query}`, { bearer: memberToken });
        expect(response.status).toBe(200);
        return ListBody.parse(await response.json()).tickets.map((item) => item.key);
      };

      expect(await keysOf('&state=open')).toEqual([open.key, mirrored]);
      expect(await keysOf('&state=closed')).toEqual([closed.key]);
      expect(await keysOf('&state=all')).toEqual([open.key, closed.key, mirrored]);
      expect(await keysOf('&label=hotfix')).toEqual([mirrored]);
      expect(await keysOf('&label=AUTH-FLOW')).toEqual([open.key]);
      expect(await keysOf('&environment=staging')).toEqual([open.key]);
      expect((await call('/api/tickets?state=maybe', { bearer: memberToken })).status).toBe(400);
    });
  });

  test.concurrent(
    'an error ticket carries its fingerprint as the ed- reference beside the row id, and a ticket without a fingerprint carries none',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken } = harness;
        const error = await errorTicket(harness, {
          title: 'backend: failed',
          hash: `0123456789abcdef${'f'.repeat(48)}`,
        });
        const github = await mirrorTicket(harness, {
          title: 'Kiosk idle',
          repo: 'acme/kiosk',
          number: 88,
          labels: ['bug'],
        });
        const Item = z.object({
          key: z.string(),
          fingerprintId: z.string().nullable(),
          fingerprintRef: z.string().nullable(),
        });

        const detail = await call(`/api/tickets/${error}`, { bearer: memberToken });
        const githubDetail = await call(`/api/tickets/${github}`, { bearer: memberToken });
        const list = await call('/api/tickets?sort=key&direction=asc', { bearer: memberToken });

        const errorItem = z.object({ ticket: Item }).parse(await detail.json()).ticket;
        expect(errorItem.fingerprintRef).toBe('ed-0123456789abcdef');
        expect(errorItem.fingerprintId).not.toBeNull();
        expect(errorItem.fingerprintId).not.toBe(errorItem.fingerprintRef);
        expect(z.object({ ticket: Item }).parse(await githubDetail.json()).ticket).toMatchObject({
          fingerprintId: null,
          fingerprintRef: null,
        });
        expect(
          z
            .object({ tickets: z.array(Item) })
            .parse(await list.json())
            .tickets.map((item) => [item.key, item.fingerprintRef]),
        ).toEqual([
          [error, 'ed-0123456789abcdef'],
          [github, null],
        ]);
      });
    },
  );

  test.concurrent(
    'the list and the detail carry the evidence of an open pull request, unknown when it is old, and none for a merged one',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, deps } = harness;
        const withPull = await createVia(harness, { title: 'With a pull request' });
        const without = await createVia(harness, { title: 'Without' });
        const merged = await createVia(harness, { title: 'Merged only' });
        const url = (number: number) => `https://github.com/acme/shop/pull/${number}`;
        const now = deps.clock.nowDate();
        const hourAgo = deps.clock.toDate(deps.clock.now().subtract({ hours: 1 }));
        const evidence = (number: number, state: 'open' | 'merged', fetchedAt: Date) => ({
          id: deps.ids.generate(),
          repo: 'acme/shop',
          number,
          url: url(number),
          state,
          headSha: 'a'.repeat(40),
          closingIssues: [{ repo: 'acme/shop', number: 41 }],
          ciVerdict: 'failure' as const,
          ciPassed: 4,
          ciFailed: 1,
          ciPending: 0,
          ciFetchedAt: fetchedAt,
          reviewDecision: 'approved' as const,
          reviewApprovals: 2,
          reviewChangesRequested: 0,
          reviewFetchedAt: now,
          lastError: 'checks_http_403',
          createdAt: now,
          createdBy: 'github',
        });
        await deps.db
          .insert(pullEvidence)
          .values([evidence(7, 'open', hourAgo), evidence(8, 'open', now), evidence(9, 'merged', now)]);
        for (const [ticket, number, state] of [
          [withPull, 7, 'open'],
          [withPull, 8, 'open'],
          [merged, 9, 'merged'],
        ] as const) {
          await call(`/api/tickets/${ticket.key}/links`, {
            method: 'POST',
            bearer: memberToken,
            body: { kind: 'pr', url: url(number), number, state },
          });
        }

        const detail = await call(`/api/tickets/${withPull.key}`, { bearer: memberToken });
        const list = await call('/api/tickets?sort=key&direction=asc', { bearer: memberToken });
        const mergedDetail = await call(`/api/tickets/${merged.key}`, { bearer: memberToken });

        const fresh = { staleSince: null, staleReason: null };
        const old = { staleSince: deps.clock.fromDate(hourAgo).toString(), staleReason: 'checks_http_403' };
        const open = (number: number, ci: unknown, reviews: unknown, stale: typeof fresh | typeof old = fresh) => ({
          url: url(number),
          repo: 'acme/shop',
          number,
          state: 'open',
          headSha: 'a'.repeat(40),
          title: null,
          author: null,
          failing: [],
          checks: ci,
          reviews,
          closingIssues: [{ repo: 'acme/shop', number: 41 }],
          error: 'checks_http_403',
          ...stale,
        });
        const approved = {
          decision: 'approved',
          approvals: 2,
          changesRequested: 0,
          fetchedAt: deps.clock.fromDate(now).toString(),
        };
        const staleChecks = {
          verdict: 'unknown',
          passed: 0,
          failed: 0,
          pending: 0,
          fetchedAt: deps.clock.fromDate(hourAgo).toString(),
        };
        const freshChecks = {
          verdict: 'failure',
          passed: 4,
          failed: 1,
          pending: 0,
          fetchedAt: deps.clock.fromDate(now).toString(),
        };
        expect(await detail.json()).toMatchObject({
          ticket: {
            links: [
              { number: 7, evidence: open(7, staleChecks, approved, old) },
              { number: 8, evidence: open(8, freshChecks, approved) },
            ],
          },
        });
        const listed = z
          .object({ tickets: z.array(z.object({ key: z.string(), pullRequest: z.unknown() })) })
          .parse(await list.json()).tickets;
        expect(Object.fromEntries(listed.map((entry) => [entry.key, entry.pullRequest]))).toEqual({
          [withPull.key]: open(8, freshChecks, approved),
          [without.key]: null,
          [merged.key]: null,
        });
        expect(await mergedDetail.json()).toMatchObject({
          ticket: { links: [{ number: 9, state: 'merged', evidence: null }] },
        });
      });
    },
  );

  test.concurrent('a session caller is recorded as via ui and must send the public Origin', async () => {
    await withApp(async (harness) => {
      const { call, sessions, memberId } = harness;
      sessions.set('bob-session', memberId);

      const noOrigin = await call('/api/tickets', {
        method: 'POST',
        cookie: 'bob-session',
        body: { ...TASK_SECTIONS, title: 'x' },
      });
      const ok = await call('/api/tickets', {
        method: 'POST',
        cookie: 'bob-session',
        origin: PUBLIC_URL,
        body: { ...TASK_SECTIONS, title: 'From the browser' },
      });
      const ticket = TicketBody.parse(await ok.json()).ticket;
      const history = HistoryBody.parse(
        await (await call(`/api/tickets/${ticket.key}/history`, { cookie: 'bob-session' })).json(),
      ).history;

      expect(noOrigin.status).toBe(403);
      expect(ok.status).toBe(201);
      expect(history.map((entry) => entry.via)).toEqual(['ui']);
    });
  });

  test.concurrent('anonymous callers get 401 and collectors get 403 on ticket routes', async () => {
    await withApp(async (harness) => {
      const { call, deps } = harness;
      const errorSourceId = await insertErrorSource(deps, 'dev');
      const collectorId = await insertUser(deps, { login: 'collector-dev', role: 'collector' });
      const collectorToken = await mintTokenFor(deps, collectorId, { errorSourceId });

      const anonymous = await call('/api/tickets');
      const collector = await call('/api/tickets', { bearer: collectorToken });
      const collectorWorkflow = await call('/api/workflow', { bearer: collectorToken });

      expect(anonymous.status).toBe(401);
      expect(collector.status).toBe(403);
      expect(collectorWorkflow.status).toBe(403);
    });
  });
});

const BUG_REQUEST = {
  ...BUG_SECTIONS,
  title: 'The export button does nothing',
  environments: ['dev'],
  component: 'billing',
  severity: 'S3',
};

const TemplatesBody = z.object({
  templates: z.array(
    z.object({
      type: z.string(),
      sections: z.array(z.object({ id: z.string().nonempty(), field: z.string(), required: z.boolean() })),
    }),
  ),
  title: z.object({ help: z.string() }),
  repositories: z.null(),
  attachments: z.null(),
});

describe('ticket templates REST', () => {
  test.concurrent(
    'GET /api/ticket-templates lists the three templates and a title help with no word about GitHub, and no repositories',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken } = harness;

        const response = await call('/api/ticket-templates', { bearer: memberToken });

        expect(response.status).toBe(200);
        const body = TemplatesBody.parse(await response.json());
        expect(body.templates.map((template) => template.type)).toEqual(['bug', 'feature', 'task']);
        expect(body.title.help).toBe(TICKET_TITLE.help);
        expect(body.title.help).not.toMatch(/github|issue/i);
        expect(body.templates[0]?.sections.filter((section) => section.required).map((section) => section.id)).toEqual([
          'current_situation',
          'steps_to_reproduce',
          'expected_result',
        ]);
        expect(body.repositories).toBeNull();
      });
    },
  );

  test.concurrent('the route needs a signed-in human', async () => {
    await withApp(async (harness) => {
      const { call, deps } = harness;
      const collectorToken = await mintTokenFor(
        deps,
        await insertUser(deps, { login: 'collector-dev', role: 'collector' }),
      );

      const anonymous = await call('/api/ticket-templates');
      const collector = await call('/api/ticket-templates', { bearer: collectorToken });

      expect([anonymous.status, collector.status]).toEqual([401, 403]);
    });
  });
});

describe('typed desk tickets REST', () => {
  test.concurrent(
    'POST creates a typed ticket on the desk and answers 201 with the ticket and no publication; nothing is queued for GitHub',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, deps } = harness;

        const response = await call('/api/tickets', { method: 'POST', bearer: memberToken, body: BUG_REQUEST });

        expect(response.status).toBe(201);
        const body = z.record(z.string(), z.unknown()).parse(await response.json());
        expect(Object.keys(body)).toEqual(['ticket']);
        expect(body).toMatchObject({
          ticket: { type: 'bug', source: 'desk', summary: 'Something fails', environments: ['dev'], severity: 'S3' },
        });
        expect(await deps.db.select().from(issuePublications)).toEqual([]);
      });
    },
  );

  test.concurrent('POST names what is wrong, refuses a repo field and stores nothing', async () => {
    await withApp(async (harness) => {
      const { call, memberToken, deps } = harness;
      const post = (body: Record<string, unknown>) =>
        call('/api/tickets', { method: 'POST', bearer: memberToken, body });

      const missing = await post({ type: 'bug', title: 'Incomplete', summary: 'Something fails' });
      const unknown = await post({ ...TASK_SECTIONS, title: 'Too much', severity: 'S2' });
      const phi = await post({
        ...BUG_REQUEST,
        title: 'Mail anna.test@example.org',
        reproduction: 'Record 12.04.1980 fails.',
      });
      const repo = await post({ ...BUG_REQUEST, repo: 'acme/shop' });
      const otherRepo = await post({ ...BUG_REQUEST, repo: 'someone/else' });
      const untyped = await post({ title: 'No type', summary: 'Something' });

      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual({
        error: 'template_section_missing',
        sections: ['reproduction', 'expectedResult'],
      });
      expect(unknown.status).toBe(400);
      expect(await unknown.json()).toEqual({ error: 'template_section_unknown', fields: ['severity'] });
      expect(phi.status).toBe(422);
      expect(await phi.json()).toEqual({
        error: 'text_refused',
        fields: [
          { field: 'title', rule: 'email', hint: FREE_TEXT_HINTS.email },
          { field: 'reproduction', rule: 'date', hint: FREE_TEXT_HINTS.date },
        ],
      });
      expect([repo.status, otherRepo.status]).toEqual([400, 400]);
      expect(await repo.json()).toMatchObject({ error: 'invalid_request' });
      expect(await otherRepo.json()).toMatchObject({ error: 'invalid_request' });
      expect(untyped.status).toBe(400);
      expect(await untyped.json()).toMatchObject({ error: 'invalid_request' });
      expect(await deps.db.select().from(tickets)).toEqual([]);
    });
  });

  test.concurrent('POST answers 503 when the server was built without the desk ticket ports', async () => {
    await withApp(
      async (harness) => {
        const response = await harness.call('/api/tickets', {
          method: 'POST',
          bearer: harness.memberToken,
          body: BUG_REQUEST,
        });

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'desk_tickets_unavailable' });
      },
      { deskTickets: false },
    );
  });

  test.concurrent('a project is written and read on a server built without the desk ticket ports', async () => {
    await withApp(
      async (harness) => {
        const bearer = harness.adminToken;
        const created = await harness.call('/api/projects', {
          method: 'POST',
          bearer,
          body: { key: 'SHOP', name: 'shop' },
        });
        const patched = await harness.call('/api/projects/DESK', { method: 'PATCH', bearer, body: { revision: 1 } });
        const read = await harness.call('/api/projects', { bearer: harness.memberToken });

        expect([created.status, patched.status]).toEqual([201, 200]);
        expect(read.status).toBe(200);
        expect(await read.json()).toMatchObject({ projects: [{ key: 'DESK' }, { key: 'SHOP' }] });
      },
      { deskTickets: false },
    );
  });

  test.concurrent('PATCH writes acceptance criteria with a history row and clears them with null', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const ticket = await createVia(harness, { title: 'Criteria' });

      const set = await call(`/api/tickets/${ticket.key}`, {
        method: 'PATCH',
        bearer: memberToken,
        body: { acceptanceCriteria: '- Merged\n- Released' },
      });
      const cleared = await call(`/api/tickets/${ticket.key}`, {
        method: 'PATCH',
        bearer: memberToken,
        body: { acceptanceCriteria: null },
      });

      expect(await set.json()).toMatchObject({
        changed: ['acceptanceCriteria'],
        ticket: { acceptanceCriteria: '- Merged\n- Released' },
      });
      expect(await cleared.json()).toMatchObject({
        changed: ['acceptanceCriteria'],
        ticket: { acceptanceCriteria: null },
      });
    });
  });
});

describe('the author of a ticket REST', () => {
  const Author = z.object({
    kind: z.enum(['user', 'github', 'system', 'agent']),
    userId: z.string().nullable(),
    handle: z.string().nullable(),
    githubLogin: z.string().nullable(),
  });
  const Row = z.object({ key: z.string(), author: Author });
  const Rows = z.object({ tickets: z.array(Row) });
  const Detail = z.object({ ticket: Row });

  const seedAuthors = async (harness: Harness) => {
    const filed = await createVia(harness, { title: 'Filed by a person' });
    const ingested = await errorTicket(harness, { title: 'An ingested error', hash: 'a'.repeat(64) });
    const known = await mirrorTicket(harness, {
      title: 'Opened by a desk person',
      repo: 'acme/shop',
      number: 41,
      labels: [],
      authorLogin: 'alice',
    });
    const typed = await mirrorTicket(harness, {
      title: 'Opened by someone with an unverified desk login',
      repo: 'acme/shop',
      number: 42,
      labels: [],
      authorLogin: 'carol',
    });
    const stranger = await mirrorTicket(harness, {
      title: 'Opened by a stranger',
      repo: 'acme/shop',
      number: 43,
      labels: [],
      authorLogin: 'dave',
    });
    return { filed: filed.key, ingested, known, typed, stranger };
  };

  test.concurrent(
    'the list and the detail carry the author of a person-filed, an ingested and a mirrored ticket, for the team and for a person outside it',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, outsiderToken, adminToken, memberId } = harness;
        const keys = await seedAuthors(harness);
        const expected = {
          [keys.filed]: { kind: 'user', userId: memberId, handle: 'bob', githubLogin: 'bob' },
          [keys.ingested]: { kind: 'system', userId: null, handle: null, githubLogin: null },
          [keys.known]: { kind: 'github', userId: harness.adminId, handle: 'alice', githubLogin: 'alice' },
          [keys.typed]: { kind: 'github', userId: null, handle: null, githubLogin: 'carol' },
          [keys.stranger]: { kind: 'github', userId: null, handle: null, githubLogin: 'dave' },
        };

        for (const bearer of [memberToken, outsiderToken, adminToken]) {
          const listed = Rows.parse(await (await call('/api/tickets?limit=50', { bearer })).json());
          expect(Object.fromEntries(listed.tickets.map((row) => [row.key, row.author]))).toEqual(expected);
          for (const [key, author] of Object.entries(expected)) {
            const detail = Detail.parse(await (await call(`/api/tickets/${key}`, { bearer })).json());
            expect(detail.ticket.author, key).toEqual(author);
          }
        }
      });
    },
  );

  test.concurrent(
    'POST, PATCH, status and assignees answer the ticket with its author, and an unverified login shows as the desk handle with no GitHub login',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, outsiderToken, outsiderId, memberId, deps } = harness;
        const created = await call('/api/tickets', { method: 'POST', bearer: memberToken, body: BUG_REQUEST });
        const createdBody = await created.json();
        const { ticket } = TicketBody.parse(createdBody);
        const person = { kind: 'user', userId: memberId, handle: 'bob', githubLogin: 'bob' };

        const patched = await call(`/api/tickets/${ticket.key}`, {
          method: 'PATCH',
          bearer: memberToken,
          body: { title: 'Renamed export problem' },
        });
        const moved = await call(`/api/tickets/${ticket.key}/status`, {
          method: 'POST',
          bearer: memberToken,
          body: { status: 'ready' },
        });
        const assigned = await call(`/api/tickets/${ticket.key}/assignees`, {
          method: 'PUT',
          bearer: memberToken,
          body: { assignees: ['alice'] },
        });
        const byOutsider = await call('/api/tickets', {
          method: 'POST',
          bearer: outsiderToken,
          body: { ...BUG_REQUEST, title: 'Filed by an unverified login' },
        });

        expect(createdBody).toMatchObject({ ticket: { author: person } });
        for (const response of [patched, moved, assigned]) {
          expect(response.status).toBe(200);
          expect(Detail.parse(await response.json()).ticket.author).toEqual(person);
        }
        expect(byOutsider.status).toBe(201);
        const raw = await byOutsider.text();
        expect(JSON.parse(raw)).toMatchObject({
          ticket: {
            author: { kind: 'user', userId: outsiderId, handle: 'carol', githubLogin: null },
          },
        });
        expect(await deps.db.select().from(issuePublications)).toEqual([]);
      });
    },
  );
});

describe('the Created by filter of the board list', () => {
  const SHOP = 'acme/shop';
  const Page = z.object({
    tickets: z.array(
      z.object({ key: z.string(), author: z.object({ kind: z.string(), userId: z.string().nullable() }) }),
    ),
    total: z.number(),
  });
  const BOARD = 'view=board&sort=key&direction=asc&text=export+stalls';

  const agentTicket = async (harness: Harness, title: string): Promise<string> => {
    const created = await createTicket(
      { ...harness.deps, events: createTicketEvents({ onListenerError: () => undefined }), access: SYSTEM_ACCESS },
      { source: 'desk', fields: { title }, actor: { kind: 'agent', userId: null, via: 'job', canForce: false } },
    );
    if (created.status !== 'created') throw new Error(created.status);
    return created.ticket.key;
  };

  const seedPeople = async (harness: Harness) => {
    await harness.deps.db.update(users).set({ githubLogin: 'Bob-Builder' }).where(eq(users.id, harness.memberId));
    const mine = await createVia(harness, { title: 'Export stalls, filed by bob' });
    const hers = await createVia(harness, { title: 'Export stalls, filed by alice' }, harness.adminToken);
    const imported = await mirrorTicket(harness, {
      title: 'Export stalls, imported from bob',
      repo: SHOP,
      number: 51,
      labels: [],
      authorLogin: 'bob-builder',
    });
    const unverified = await mirrorTicket(harness, {
      title: 'Export stalls, imported from carol',
      repo: SHOP,
      number: 52,
      labels: [],
      authorLogin: 'carol',
    });
    const ingested = await errorTicket(harness, { title: 'Export stalls, ingested', hash: 'b'.repeat(64) });
    const noted = await agentTicket(harness, 'Export stalls, noted by the agent');
    return { mine: mine.key, hers: hers.key, imported, unverified, ingested, noted };
  };

  const listed = async (harness: Harness, query: string, bearer = harness.memberToken) => {
    const response = await harness.call(`/api/tickets?${query}`, { bearer });
    expect(response.status).toBe(200);
    const page = Page.parse(await response.json());
    return { keys: page.tickets.map((ticket) => ticket.key), total: page.total, tickets: page.tickets };
  };

  test.concurrent('a named person matches their desk tickets and their verified imports, and nobody else', async () => {
    await withApp(async (harness) => {
      const keys = await seedPeople(harness);

      const byBob = await listed(harness, `${BOARD}&createdBy=${harness.memberId}`, harness.adminToken);
      const byAlice = await listed(harness, `${BOARD}&createdBy=${harness.adminId}`);
      const byCarol = await listed(harness, `${BOARD}&createdBy=${harness.outsiderId}`);
      const anyone = await listed(harness, BOARD);

      expect(byBob).toMatchObject({ keys: [keys.mine, keys.imported], total: 2 });
      expect(byAlice).toMatchObject({ keys: [keys.hers], total: 1 });
      expect(byCarol).toMatchObject({ keys: [], total: 0 });
      expect(anyone.total).toBe(6);
    });
  });

  test.concurrent('Me is the signed-in person, and the filter composes with another facet', async () => {
    await withApp(async (harness) => {
      const keys = await seedPeople(harness);

      expect((await listed(harness, `${BOARD}&createdBy=me`)).keys).toEqual([keys.mine, keys.imported]);
      expect((await listed(harness, `${BOARD}&createdBy=me`, harness.adminToken)).keys).toEqual([keys.hers]);
      expect((await listed(harness, `${BOARD}&createdBy=me&source=github`)).keys).toEqual([keys.imported]);
      expect((await listed(harness, `${BOARD}&createdBy=me&source=error`)).keys).toEqual([]);
    });
  });

  test.concurrent('the total and the pages are those of the filtered list', async () => {
    await withApp(async (harness) => {
      const keys = await seedPeople(harness);

      const first = await listed(harness, `${BOARD}&createdBy=me&limit=1`);
      const second = await listed(harness, `${BOARD}&createdBy=me&limit=1&offset=1`);

      expect(first).toMatchObject({ keys: [keys.mine], total: 2 });
      expect(second).toMatchObject({ keys: [keys.imported], total: 2 });
    });
  });

  test.concurrent('a disabled person keeps their desk tickets and loses the link to their imports', async () => {
    await withApp(async (harness) => {
      const keys = await seedPeople(harness);
      await harness.deps.db.update(users).set({ disabled: true }).where(eq(users.id, harness.memberId));

      const found = await listed(harness, `${BOARD}&createdBy=${harness.memberId}`, harness.adminToken);

      expect(found.keys).toEqual([keys.mine]);
    });
  });

  test.concurrent('the first load of the board names the desk person behind a verified import only', async () => {
    await withApp(async (harness) => {
      const keys = await seedPeople(harness);

      const board = await listed(harness, 'view=board&sort=updated&direction=desc&limit=200');
      const userOf = new Map(board.tickets.map((ticket) => [ticket.key, ticket.author.userId]));

      expect(userOf.get(keys.imported)).toBe(harness.memberId);
      expect(userOf.get(keys.mine)).toBe(harness.memberId);
      expect(userOf.get(keys.unverified)).toBeNull();
      expect(userOf.get(keys.ingested)).toBeNull();
      expect(userOf.get(keys.noted)).toBeNull();
    });
  });

  test.concurrent.each([
    ['a word that is not me', 'view=board&createdBy=nobody'],
    ['an empty value', 'view=board&createdBy='],
    ['a login instead of a desk id', 'view=board&createdBy=bob'],
    ['a UUID that is not version 7', 'view=board&createdBy=6f1c1a52-9d52-4f0a-8b9a-6f2a1a1c9d10'],
    ['no board view', 'createdBy=me'],
  ])('refuses %s as invalid_request', async (_name, query) => {
    await withApp(async (harness) => {
      const response = await harness.call(`/api/tickets?${query}`, { bearer: harness.memberToken });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    });
  });
});

describe('workflow REST', () => {
  const WorkflowBody = z.object({
    statuses: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        category: z.enum(['open', 'active', 'done']),
        color: z.string(),
        isInitial: z.boolean(),
        isTerminal: z.boolean(),
        lifecycleRole: z.enum(['fix_merged', 'deployed', 'in_review']).nullish(),
      }),
    ),
    transitions: z.array(z.object({ from: z.string(), to: z.string(), name: z.string() })),
  });

  test.concurrent('GET returns the nine statuses and twenty-four transitions to any human', async () => {
    await withApp(async ({ call, memberToken }) => {
      const response = await call('/api/workflow', { bearer: memberToken });

      expect(response.status).toBe(200);
      const workflow = WorkflowBody.parse(await response.json());
      expect(workflow.statuses.map((status) => status.key)).toEqual([
        'backlog',
        'ready',
        'in-progress',
        'in-review',
        'fix-merged',
        'ready-on-dev',
        'ready-on-staging',
        'closed',
        'archived',
      ]);
      expect(workflow.transitions).toHaveLength(24);
      expect(
        workflow.statuses
          .filter((status) => status.lifecycleRole != null)
          .map((status) => [status.key, status.lifecycleRole]),
      ).toEqual([
        ['in-review', 'in_review'],
        ['fix-merged', 'fix_merged'],
        ['ready-on-dev', 'deployed'],
        ['ready-on-staging', 'deployed'],
      ]);
    });
  });

  test.concurrent('only admins edit; a new transition takes effect for the next move', async () => {
    await withApp(async (harness) => {
      const { call, adminToken, memberToken } = harness;
      const workflow = WorkflowBody.parse(await (await call('/api/workflow', { bearer: adminToken })).json());
      const transitions = [...workflow.transitions, { from: 'backlog', to: 'in-progress', name: 'Fast track' }];

      const memberAttempt = await call('/api/workflow/transitions', {
        method: 'PUT',
        bearer: memberToken,
        body: { transitions },
      });
      const adminEdit = await call('/api/workflow/transitions', {
        method: 'PUT',
        bearer: adminToken,
        body: { transitions },
      });
      const ticket = await createVia(harness, { title: 'Fast tracked' });
      const move = await call(`/api/tickets/${ticket.key}/status`, {
        method: 'POST',
        bearer: memberToken,
        body: { status: 'in-progress' },
      });

      expect(memberAttempt.status).toBe(403);
      expect(adminEdit.status).toBe(200);
      expect(WorkflowBody.parse(await adminEdit.json()).transitions).toHaveLength(25);
      expect(move.status).toBe(200);
    });
  });

  test.concurrent('PUT statuses renames and adds; dropping a status is refused with 409', async () => {
    await withApp(async ({ call, adminToken }) => {
      const workflow = WorkflowBody.parse(await (await call('/api/workflow', { bearer: adminToken })).json());
      const renamed = workflow.statuses.map((status) =>
        status.key === 'in-progress' ? { ...status, name: 'Developing' } : status,
      );

      const ok = await call('/api/workflow/statuses', {
        method: 'PUT',
        bearer: adminToken,
        body: { statuses: renamed },
      });
      const dropped = await call('/api/workflow/statuses', {
        method: 'PUT',
        bearer: adminToken,
        body: { statuses: renamed.filter((status) => status.key !== 'closed') },
      });
      const badKey = await call('/api/workflow/statuses', {
        method: 'PUT',
        bearer: adminToken,
        body: { statuses: [...renamed, { ...renamed[1], key: 'Bad Key!', isInitial: false }] },
      });

      expect(ok.status).toBe(200);
      expect(WorkflowBody.parse(await ok.json()).statuses.find((status) => status.key === 'in-progress')?.name).toBe(
        'Developing',
      );
      expect(dropped.status).toBe(409);
      expect(await dropped.json()).toEqual({ error: 'status_removed', keys: ['closed'] });
      expect(badKey.status).toBe(400);
    });
  });

  test.concurrent('PUT statuses moves lifecycle roles, clears omitted ones and maps refusals to 400', async () => {
    await withApp(async ({ call, adminToken, deps }) => {
      const workflow = WorkflowBody.parse(await (await call('/api/workflow', { bearer: adminToken })).json());
      const put = (statuses: unknown) =>
        call('/api/workflow/statuses', { method: 'PUT', bearer: adminToken, body: { statuses } });
      const bindingsOf = async (response: Response) =>
        WorkflowBody.parse(await response.json())
          .statuses.filter((status) => status.lifecycleRole != null)
          .map((status) => [status.key, status.lifecycleRole]);
      const moved = workflow.statuses.map((status) => {
        if (status.key === 'fix-merged') return { ...status, lifecycleRole: null };
        if (status.key === 'in-progress') return { ...status, lifecycleRole: 'fix_merged' };
        return status;
      });

      const ok = await put(moved);
      const bare = workflow.statuses.map(({ lifecycleRole, ...status }) => status);
      const inUse = await put(bare);
      await deps.db.update(releaseEnvironments).set({ statusId: null });
      const omitted = await put(bare);
      const secondFixMerged = await put(
        workflow.statuses.map((status) =>
          status.key === 'in-progress' ? { ...status, lifecycleRole: 'fix_merged' } : status,
        ),
      );
      const secondInReview = await put(
        workflow.statuses.map((status) =>
          status.key === 'in-progress' ? { ...status, lifecycleRole: 'in_review' } : status,
        ),
      );
      const doneInReview = await put(
        workflow.statuses.map((status) =>
          status.key === 'in-review'
            ? { ...status, lifecycleRole: null }
            : { ...status, lifecycleRole: status.key === 'closed' ? 'in_review' : status.lifecycleRole },
        ),
      );
      const unknownRole = await put(
        workflow.statuses.map((status) => (status.key === 'backlog' ? { ...status, lifecycleRole: 'bogus' } : status)),
      );

      expect(ok.status).toBe(200);
      expect(await bindingsOf(ok)).toEqual([
        ['in-progress', 'fix_merged'],
        ['in-review', 'in_review'],
        ['ready-on-dev', 'deployed'],
        ['ready-on-staging', 'deployed'],
      ]);
      expect([inUse.status, await inUse.json()]).toEqual([
        409,
        {
          error: 'status_in_use',
          uses: [
            {
              status: 'ready-on-dev',
              project: 'DESK',
              environment: 'dev',
              projectName: 'Default',
              environmentName: 'Dev',
            },
            {
              status: 'ready-on-staging',
              project: 'DESK',
              environment: 'staging',
              projectName: 'Default',
              environmentName: 'Staging',
            },
          ],
        },
      ]);
      expect(omitted.status).toBe(200);
      expect(await bindingsOf(omitted)).toEqual([]);
      expect(secondFixMerged.status).toBe(400);
      expect(await secondFixMerged.json()).toEqual({ error: 'invalid_workflow', reason: 'fix_merged_count' });
      expect(secondInReview.status).toBe(400);
      expect(await secondInReview.json()).toEqual({ error: 'invalid_workflow', reason: 'in_review_count' });
      expect(doneInReview.status).toBe(400);
      expect(await doneInReview.json()).toEqual({ error: 'invalid_workflow', reason: 'lifecycle_on_done' });
      expect(unknownRole.status).toBe(400);
      expect(await unknownRole.json()).toMatchObject({ error: 'invalid_request' });
    });
  });

  test.concurrent('DELETE a status with tickets requires moveTo, then moves them', async () => {
    await withApp(async (harness) => {
      const { call, adminToken } = harness;
      const ticket = await createVia(harness, { title: 'Lives in develop' });
      await call(`/api/tickets/${ticket.key}/status`, {
        method: 'POST',
        bearer: adminToken,
        body: { status: 'ready' },
      });

      const memberAttempt = await call('/api/workflow/statuses/ready?moveTo=backlog', {
        method: 'DELETE',
        bearer: harness.memberToken,
      });
      const withoutTarget = await call('/api/workflow/statuses/ready', {
        method: 'DELETE',
        bearer: adminToken,
      });
      const deleted = await call('/api/workflow/statuses/ready?moveTo=backlog', {
        method: 'DELETE',
        bearer: adminToken,
      });
      const after = TicketBody.parse(await (await call(`/api/tickets/${ticket.key}`, { bearer: adminToken })).json());

      expect(memberAttempt.status).toBe(403);
      expect(withoutTarget.status).toBe(409);
      expect(await withoutTarget.json()).toEqual({ error: 'move_target_required', ticketCount: 1 });
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toMatchObject({ deleted: 'ready', moved: 1 });
      expect(after.ticket.status.key).toBe('backlog');
    });
  });
});

describe('release environments REST', () => {
  const Environment = z.object({
    id: z.string().nonempty(),
    project: z.string(),
    key: z.string(),
    name: z.string(),
    position: z.number(),
    versionUrl: z.string().nullable(),
    versionField: z.string(),
    repo: z.string(),
    isClosing: z.boolean(),
    statusKey: z.string().nullable(),
    graceMs: z.number(),
    pollIntervalMs: z.number(),
    enabled: z.boolean(),
    lastPolledAt: z.string().nullable(),
    lastPollError: z.string().nullable(),
    lastVersion: z.string().nullable(),
  });
  const EnvironmentsBody = z.object({ environments: z.array(Environment) });
  const ProjectEnvironmentsBody = z.object({ revision: z.number(), environments: z.array(Environment) });
  const DESK = '/api/projects/DESK/environments';

  async function read(call: Harness['call'], bearer: string, path: string = DESK) {
    return ProjectEnvironmentsBody.parse(await (await call(path, { bearer })).json());
  }

  async function holdShop(call: Harness['call'], bearer: string): Promise<void> {
    const held = await call('/api/projects/DESK', {
      method: 'PATCH',
      bearer,
      body: { revision: (await read(call, bearer)).revision, repos: ['acme/shop'] },
    });
    if (held.status !== 200) throw new Error(`hold acme/shop: ${held.status}`);
  }

  test.concurrent('GET lists a project and all projects to any human and refuses a collector', async () => {
    await withApp(async ({ call, memberToken, deps }) => {
      const errorSourceId = await insertErrorSource(deps, 'dev');
      const collectorId = await insertUser(deps, { login: 'collector-dev', role: 'collector' });
      const collectorToken = await mintTokenFor(deps, collectorId, { errorSourceId });

      for (const path of [DESK, '/api/release-environments']) {
        const member = await call(path, { bearer: memberToken });
        const collector = await call(path, { bearer: collectorToken });
        const anonymous = await call(path);

        expect(member.status).toBe(200);
        expect(
          EnvironmentsBody.parse(await member.json()).environments.map((environment) => [
            environment.project,
            environment.key,
            environment.isClosing,
            environment.enabled,
            environment.versionUrl,
            environment.statusKey,
          ]),
        ).toEqual([
          ['DESK', 'dev', false, false, null, 'ready-on-dev'],
          ['DESK', 'staging', false, false, null, 'ready-on-staging'],
          ['DESK', 'production', true, false, null, null],
        ]);
        expect(collector.status).toBe(403);
        expect(anonymous.status).toBe(401);
      }
      expect((await read(call, memberToken)).revision).toBe(1);
      const unknown = await call('/api/projects/NOPE/environments', { bearer: memberToken });
      expect([unknown.status, await unknown.json()]).toEqual([404, { error: 'project_not_found' }]);
    });
  });

  test.concurrent('PUT is admin only, takes the GET body back, and answers the domain refusals', async () => {
    await withApp(async ({ call, adminToken, memberToken, sessions, adminId }) => {
      await holdShop(call, adminToken);
      const current = await read(call, adminToken);
      const edited = current.environments.map((environment) =>
        environment.key === 'dev'
          ? { ...environment, repo: 'acme/shop', versionUrl: 'https://dev.example.test/api/config', enabled: true }
          : environment,
      );
      const patched = (key: string, changes: Record<string, unknown>) =>
        current.environments.map((environment) =>
          environment.key === key ? { ...environment, ...changes } : environment,
        );
      const put = (
        environments: unknown,
        init: { bearer?: string; cookie?: string; origin?: string; revision?: number; path?: string } = {},
      ) => {
        const { revision = current.revision, path = DESK, ...credentials } = init;
        return call(path, { ...credentials, method: 'PUT', body: { revision, environments } });
      };
      const admin = { bearer: adminToken };
      sessions.set('alice-session', adminId);

      const memberAttempt = await put(edited, { bearer: memberToken });
      const noOrigin = await put(edited, { cookie: 'alice-session' });
      const refusals = {
        closingNotEnabled: await put(edited, admin),
        enabledWithoutUrl: await put(patched('production', { repo: 'acme/shop', enabled: true }), admin),
        closingWithStatus: await put(patched('production', { statusKey: 'ready-on-dev' }), admin),
        statusNotDeployed: await put(patched('dev', { statusKey: 'fix-merged' }), admin),
        repoNotInProject: await put(patched('dev', { repo: 'acme/kiosk' }), admin),
        staleRevision: await put(current.environments, { ...admin, revision: current.revision - 1 }),
        unknownProject: await put(current.environments, { ...admin, path: '/api/projects/NOPE/environments' }),
      };
      const answers = Object.fromEntries(
        await Promise.all(
          Object.entries(refusals).map(async ([name, response]) => [
            name,
            [response.status, await response.json()] as const,
          ]),
        ),
      );
      const unknownField = await put([{ ...current.environments[0], surprise: true }], admin);
      const fractionalGrace = await put(
        current.environments.map((environment) => ({ ...environment, graceMs: 1.5 })),
        admin,
      );
      const withoutRevision = await call(DESK, {
        ...admin,
        method: 'PUT',
        body: { environments: current.environments },
      });
      const unchanged = await put(current.environments, admin);

      expect(memberAttempt.status).toBe(403);
      expect(noOrigin.status).toBe(403);
      expect(answers).toEqual({
        closingNotEnabled: [400, { error: 'invalid_release_environments', reason: 'closing_count' }],
        enabledWithoutUrl: [400, { error: 'invalid_release_environments', reason: 'enabled_without_url' }],
        closingWithStatus: [400, { error: 'invalid_release_environments', reason: 'closing_has_status' }],
        statusNotDeployed: [400, { error: 'invalid_release_environments', reason: 'status_not_deployed' }],
        repoNotInProject: [400, { error: 'repo_not_in_project', repos: ['acme/kiosk'] }],
        staleRevision: [409, expect.objectContaining({ error: 'project_changed' })],
        unknownProject: [404, { error: 'project_not_found' }],
      });
      expect(unknownField.status).toBe(400);
      expect(await unknownField.json()).toMatchObject({ error: 'invalid_request' });
      expect(fractionalGrace.status).toBe(400);
      expect(await fractionalGrace.json()).toMatchObject({ error: 'invalid_request' });
      expect(withoutRevision.status).toBe(400);
      expect(unchanged.status).toBe(200);
      expect(ProjectEnvironmentsBody.parse(await unchanged.json())).toEqual({
        revision: current.revision + 1,
        environments: current.environments,
      });
    });
  });

  test.concurrent('PUT with a valid list from a session with the public Origin stores it', async () => {
    await withApp(async ({ call, sessions, adminId, adminToken }) => {
      sessions.set('alice-session', adminId);
      await holdShop(call, adminToken);
      const current = await read(call, adminToken);
      const edited = current.environments.map((environment) =>
        environment.key === 'production'
          ? { ...environment, repo: 'acme/shop', versionUrl: 'https://app.example.test/api/config', enabled: true }
          : environment,
      );

      const stored = await call(DESK, {
        method: 'PUT',
        cookie: 'alice-session',
        origin: PUBLIC_URL,
        body: { revision: current.revision, environments: edited },
      });
      const afterwards = await read(call, adminToken);

      expect(stored.status).toBe(200);
      expect(afterwards.revision).toBe(current.revision + 1);
      const production = afterwards.environments.find((environment) => environment.key === 'production');
      expect(production).toMatchObject({ enabled: true, versionUrl: 'https://app.example.test/api/config' });
    });
  });

  test.concurrent('refuses with 409 to release a ticket whose project has no evidence for it', async () => {
    await withApp(async (harness) => {
      const { call, adminToken } = harness;
      const Statuses = z.object({
        statuses: z.array(
          z.object({
            key: z.string(),
            name: z.string(),
            category: z.string(),
            color: z.string(),
            isInitial: z.boolean(),
            isTerminal: z.boolean(),
            lifecycleRole: z.string().nullable(),
            boardVisibility: z.string(),
          }),
        ),
      });
      const workflow = Statuses.parse(await (await call('/api/workflow', { bearer: adminToken })).json());
      const released = {
        key: 'released',
        name: 'Released',
        category: 'done',
        color: '#0f766e',
        isInitial: false,
        isTerminal: true,
        lifecycleRole: 'released',
        boardVisibility: 'archive',
      };
      const saved = await call('/api/workflow/statuses', {
        method: 'PUT',
        bearer: adminToken,
        body: { statuses: [...workflow.statuses, released] },
      });
      const ticket = await createVia(harness, { title: 'Not shipped' });

      const refused = await call(`/api/tickets/${ticket.key}/status`, {
        method: 'POST',
        bearer: adminToken,
        body: { status: 'released', force: true },
      });

      expect(saved.status).toBe(200);
      expect([refused.status, await refused.json()]).toEqual([409, { error: 'release_evidence_missing' }]);
    });
  });

  test.concurrent(
    'refuses with 409 to drop an environment with a recorded state, and to take its repository away',
    async () => {
      await withApp(async (harness) => {
        const { call, adminToken, deps } = harness;
        await holdShop(call, adminToken);
        const seeded = await read(call, adminToken);
        const saved = await call(DESK, {
          method: 'PUT',
          bearer: adminToken,
          body: {
            revision: seeded.revision,
            environments: seeded.environments.map((environment) => ({ ...environment, repo: 'acme/shop' })),
          },
        });
        const current = ProjectEnvironmentsBody.parse(await saved.json());
        const ticket = await createVia(harness, { title: 'Fixed once' });
        const [row] = await deps.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, ticket.key));
        const now = deps.clock.nowDate();
        const audit = { createdAt: now, createdBy: 'system' };
        const ticketId = row?.id ?? '';
        const fixId = deps.ids.generate();
        await deps.db
          .insert(ticketFixes)
          .values({ id: fixId, ticketId, repo: 'acme/shop', prNumber: 7, source: 'manual', ...audit });
        await deps.db.insert(ticketEnvironmentStates).values({
          id: deps.ids.generate(),
          ticketId,
          releaseEnvironmentId: current.environments[0]?.id ?? '',
          fixId,
          version: '1.0.0',
          deployedAt: now,
          ...audit,
        });

        const dropped = await call(DESK, {
          method: 'PUT',
          bearer: adminToken,
          body: { revision: current.revision, environments: current.environments.slice(1) },
        });
        const repoTaken = await call('/api/projects/DESK', {
          method: 'PATCH',
          bearer: adminToken,
          body: { revision: current.revision, repos: [] },
        });

        expect([dropped.status, await dropped.json()]).toEqual([
          409,
          { error: 'environment_in_use', keys: ['dev'], count: 1, tickets: [ticket.key] },
        ]);
        expect([repoTaken.status, await repoTaken.json()]).toEqual([
          409,
          {
            error: 'repo_in_use',
            conflicts: ['dev', 'staging', 'production'].map((key) => ({ value: 'acme/shop', key })),
          },
        ]);
      });
    },
  );
});

const CommentBody = z.object({
  comment: z.object({
    id: z.string().nonempty(),
    body: z.string(),
    kind: z.string(),
    author: z.object({ kind: z.string(), userId: z.string().nullish(), handle: z.string().nullish() }),
    createdAt: z.string(),
    editedAt: z.string().nullable(),
  }),
});

describe('comment editing REST', () => {
  async function commentOn(harness: Harness, key: string, bearer: string, body: string): Promise<string> {
    const response = await harness.call(`/api/tickets/${key}/comments`, { method: 'POST', bearer, body: { body } });
    expect(response.status).toBe(201);
    return CommentBody.parse(await response.json()).comment.id;
  }

  const patch = (harness: Harness, key: string, commentId: string, bearer: string | undefined, body: unknown) =>
    harness.call(`/api/tickets/${key}/comments/${commentId}`, { method: 'PATCH', ...(bearer ? { bearer } : {}), body });

  test.concurrent(
    'PATCH edits your own comment: 200 with the comment, editedAt set, shown by GET and recorded in the history',
    async () => {
      await withApp(async (harness) => {
        const ticket = await createVia(harness, { title: 'Thread to edit' });
        const commentId = await commentOn(harness, ticket.key, harness.memberToken, 'First draft');

        const edited = await patch(harness, ticket.key, commentId, harness.memberToken, { body: '  Second draft  ' });
        const detail = await harness.call(`/api/tickets/${ticket.key}`, { bearer: harness.memberToken });
        const history = await harness.call(`/api/tickets/${ticket.key}/history`, { bearer: harness.memberToken });

        expect(edited.status).toBe(200);
        const { comment } = CommentBody.parse(await edited.json());
        expect(comment).toMatchObject({ id: commentId, body: 'Second draft', kind: 'comment' });
        expect(comment.editedAt).toEqual(expect.any(String));
        expect(await detail.json()).toMatchObject({
          ticket: { comments: [{ id: commentId, body: 'Second draft', editedAt: comment.editedAt }] },
        });
        const entries = HistoryBody.parse(await history.json()).history;
        expect(entries.map((entry) => [entry.field, entry.from, entry.to, entry.via])).toEqual([
          ['created', null, expect.anything(), 'api'],
          ['comment', null, expect.objectContaining({ kind: 'comment' }), 'api'],
          ['comment_edited', { commentId, body: 'First draft' }, { commentId }, 'api'],
        ]);
      });
    },
  );

  test.concurrent('PATCH answers 200 with the unedited comment when the body is the stored one', async () => {
    await withApp(async (harness) => {
      const ticket = await createVia(harness, { title: 'Same text' });
      const commentId = await commentOn(harness, ticket.key, harness.memberToken, 'Stays as it is');

      const response = await patch(harness, ticket.key, commentId, harness.memberToken, { body: 'Stays as it is' });
      const history = await harness.call(`/api/tickets/${ticket.key}/history`, { bearer: harness.memberToken });

      expect(response.status).toBe(200);
      expect(CommentBody.parse(await response.json()).comment).toMatchObject({ id: commentId, editedAt: null });
      expect(HistoryBody.parse(await history.json()).history.map((entry) => entry.field)).toEqual([
        'created',
        'comment',
      ]);
    });
  });

  test.concurrent(
    'PATCH refuses with 403 not_comment_author, also for an admin, and with 409 comment_has_reply',
    async () => {
      await withApp(async (harness) => {
        const ticket = await createVia(harness, { title: 'Refusals' });
        const commentId = await commentOn(harness, ticket.key, harness.memberToken, 'Bob wrote this');

        const byAdmin = await patch(harness, ticket.key, commentId, harness.adminToken, { body: 'Alice rewrites' });
        await commentOn(harness, ticket.key, harness.adminToken, 'Alice replies');
        const afterReply = await patch(harness, ticket.key, commentId, harness.memberToken, { body: 'Bob rewrites' });
        const detail = await harness.call(`/api/tickets/${ticket.key}`, { bearer: harness.memberToken });

        expect(byAdmin.status).toBe(403);
        expect(await byAdmin.json()).toEqual({ error: 'not_comment_author' });
        expect(afterReply.status).toBe(409);
        expect(await afterReply.json()).toEqual({ error: 'comment_has_reply' });
        expect(await detail.json()).toMatchObject({
          ticket: { comments: [{ body: 'Bob wrote this', editedAt: null }, { body: 'Alice replies' }] },
        });
      });
    },
  );

  test.concurrent(
    'PATCH answers 404 for an unknown ticket and for an unknown comment, with their own codes',
    async () => {
      await withApp(async (harness) => {
        const ticket = await createVia(harness, { title: 'Nothing to edit' });
        const other = await createVia(harness, { title: 'Has the comment' });
        const elsewhere = await commentOn(harness, other.key, harness.memberToken, 'On the other ticket');

        const noTicket = await patch(harness, 'DESK-99999', elsewhere, harness.memberToken, { body: 'New' });
        const noComment = await patch(harness, ticket.key, 'no-such-comment', harness.memberToken, { body: 'New' });
        const wrongTicket = await patch(harness, ticket.key, elsewhere, harness.memberToken, { body: 'New' });

        expect([noTicket.status, noComment.status, wrongTicket.status]).toEqual([404, 404, 404]);
        expect(await noTicket.json()).toEqual({ error: 'ticket_not_found' });
        expect(await noComment.json()).toEqual({ error: 'comment_not_found' });
        expect(await wrongTicket.json()).toEqual({ error: 'comment_not_found' });
      });
    },
  );

  test.concurrent(
    'PATCH needs a credential and a body: 401 without a token, 400 for a blank body or an extra key',
    async () => {
      await withApp(async (harness) => {
        const ticket = await createVia(harness, { title: 'Validation' });
        const commentId = await commentOn(harness, ticket.key, harness.memberToken, 'Valid');

        const anonymous = await patch(harness, ticket.key, commentId, undefined, { body: 'New' });
        const blank = await patch(harness, ticket.key, commentId, harness.memberToken, { body: '   ' });
        const extra = await patch(harness, ticket.key, commentId, harness.memberToken, {
          body: 'New',
          kind: 'feedback',
        });

        expect(anonymous.status).toBe(401);
        expect([blank.status, extra.status]).toEqual([400, 400]);
        expect(await blank.json()).toMatchObject({ error: 'invalid_request' });
      });
    },
  );
});

describe('ticket relations REST', () => {
  const Peer = z.object({
    key: z.string(),
    title: z.string(),
    status: z.object({ key: z.string(), category: z.string() }),
  });
  const RelationsBody = z.object({
    ticket: z.object({
      relations: z.object({
        parent: Peer.nullable(),
        subTickets: z.array(Peer),
        openSubTicketCount: z.number(),
        blockedBy: z.array(Peer),
        blocks: z.array(Peer),
      }),
    }),
  });
  const Changed = z.object({ changed: z.boolean() });

  const relate = (harness: Harness, method: 'PUT' | 'DELETE', path: string, bearer: string | undefined) =>
    harness.call(`/api/tickets/${path}`, { method, ...(bearer ? { bearer } : {}) });
  const relationsOf = async (harness: Harness, key: string, bearer = harness.memberToken) =>
    RelationsBody.parse(await (await harness.call(`/api/tickets/${key}`, { bearer })).json()).ticket.relations;
  const relationHistory = async (harness: Harness, key: string) =>
    HistoryBody.parse(await (await harness.call(`/api/tickets/${key}/history`, { bearer: harness.memberToken })).json())
      .history.filter((entry) => entry.field === 'relation')
      .map((entry) => [entry.from, entry.to, entry.via, entry.actor.handle]);

  test.concurrent(
    'PUT sets a parent: both pages show it, each history gets one row, and repeating it changes nothing',
    async () => {
      await withApp(async (harness) => {
        const parent = await createVia(harness, { title: 'The epic' });
        const child = await createVia(harness, { title: 'The slice' });

        const first = await relate(harness, 'PUT', `${child.key}/relations/parent/${parent.key}`, harness.memberToken);
        const again = await relate(harness, 'PUT', `${child.key}/relations/parent/${parent.key}`, harness.memberToken);

        expect(first.status).toBe(200);
        expect(Changed.parse(await first.json())).toEqual({ changed: true });
        expect(Changed.parse(await again.json())).toEqual({ changed: false });
        expect((await relationsOf(harness, child.key)).parent).toMatchObject({
          key: parent.key,
          title: 'The epic',
          status: { key: 'backlog', category: 'open' },
        });
        const shown = await relationsOf(harness, parent.key);
        expect(shown.subTickets.map((peer) => [peer.key, peer.title])).toEqual([[child.key, 'The slice']]);
        expect(shown.openSubTicketCount).toBe(1);
        expect(await relationHistory(harness, child.key)).toEqual([
          [null, { kind: 'parent', direction: 'outgoing', key: parent.key }, 'api', 'bob'],
        ]);
        expect(await relationHistory(harness, parent.key)).toEqual([
          [null, { kind: 'parent', direction: 'incoming', key: child.key }, 'api', 'bob'],
        ]);
      });
    },
  );

  test.concurrent(
    'PUT sets a blocker: the blocked ticket and the blocker show each other, and a blocker that is done stays listed as done',
    async () => {
      await withApp(async (harness) => {
        const blocker = await createVia(harness, { title: 'Migrate first' });
        const blocked = await createVia(harness, { title: 'Then ship' });
        await relate(harness, 'PUT', `${blocked.key}/relations/blocked_by/${blocker.key}`, harness.memberToken);

        const closed = await harness.call(`/api/tickets/${blocker.key}/status`, {
          method: 'POST',
          bearer: harness.memberToken,
          body: { status: 'closed' },
        });

        expect(closed.status).toBe(200);
        const waiting = await relationsOf(harness, blocked.key);
        expect(waiting.blockedBy).toMatchObject([{ key: blocker.key, status: { key: 'closed', category: 'done' } }]);
        expect((await relationsOf(harness, blocker.key)).blocks.map((peer) => peer.key)).toEqual([blocked.key]);
        const unchanged = await harness.call(`/api/tickets/${blocked.key}`, { bearer: harness.memberToken });
        expect(await unchanged.json()).toMatchObject({ ticket: { status: { key: 'backlog' } } });
      });
    },
  );

  test.concurrent(
    'DELETE takes the relation off both pages with one history row each; repeating it, or the other kind, changes nothing',
    async () => {
      await withApp(async (harness) => {
        const a = await createVia(harness, { title: 'A' });
        const b = await createVia(harness, { title: 'B' });
        await relate(harness, 'PUT', `${b.key}/relations/blocked_by/${a.key}`, harness.memberToken);

        const wrongKind = await relate(harness, 'DELETE', `${b.key}/relations/parent/${a.key}`, harness.memberToken);
        const removed = await relate(harness, 'DELETE', `${b.key}/relations/blocked_by/${a.key}`, harness.memberToken);
        const again = await relate(harness, 'DELETE', `${b.key}/relations/blocked_by/${a.key}`, harness.memberToken);

        expect(Changed.parse(await wrongKind.json())).toEqual({ changed: false });
        expect(Changed.parse(await removed.json())).toEqual({ changed: true });
        expect(Changed.parse(await again.json())).toEqual({ changed: false });
        expect((await relationsOf(harness, b.key)).blockedBy).toEqual([]);
        expect((await relationsOf(harness, a.key)).blocks).toEqual([]);
        expect(await relationHistory(harness, b.key)).toEqual([
          [null, { kind: 'blocked_by', direction: 'outgoing', key: a.key }, 'api', 'bob'],
          [{ kind: 'blocked_by', direction: 'outgoing', key: a.key }, null, 'api', 'bob'],
        ]);
        expect(await relationHistory(harness, a.key)).toHaveLength(2);
      });
    },
  );

  test.concurrent('an admin may relate tickets too', async () => {
    await withApp(async (harness) => {
      const parent = await createVia(harness, { title: 'Parent' });
      const child = await createVia(harness, { title: 'Child' });
      const added = await relate(harness, 'PUT', `${child.key}/relations/parent/${parent.key}`, harness.adminToken);

      expect(Changed.parse(await added.json())).toEqual({ changed: true });
      expect((await relationsOf(harness, child.key)).parent?.key).toBe(parent.key);
      const same = await relate(harness, 'PUT', `${child.key}/relations/parent/${parent.key}`, harness.memberToken);
      expect(same.status).toBe(200);
      expect(Changed.parse(await same.json())).toEqual({ changed: false });
    });
  });

  test.concurrent(
    'PUT with replace takes the old parent away in the same step, with both changes in the history',
    async () => {
      await withApp(async (harness) => {
        const first = await createVia(harness, { title: 'The first epic' });
        const second = await createVia(harness, { title: 'The second epic' });
        const child = await createVia(harness, { title: 'The slice' });
        await relate(harness, 'PUT', `${child.key}/relations/parent/${first.key}`, harness.memberToken);
        const replace = (path: string, body: unknown) =>
          harness.call(`/api/tickets/${path}`, { method: 'PUT', bearer: harness.memberToken, body });

        const replaced = await replace(`${child.key}/relations/parent/${second.key}`, { replace: true });
        const again = await replace(`${child.key}/relations/parent/${second.key}`, { replace: true });
        const kept = await replace(`${child.key}/relations/parent/${first.key}`, { replace: false });
        const blocker = await replace(`${child.key}/relations/blocked_by/${first.key}`, { replace: true });
        const unknown = await replace(`${child.key}/relations/parent/${first.key}`, { swap: true });

        expect([replaced.status, await replaced.json()]).toEqual([200, { changed: true }]);
        expect([again.status, await again.json()]).toEqual([200, { changed: false }]);
        expect([kept.status, await kept.json()]).toEqual([409, { error: 'parent_exists' }]);
        expect([blocker.status, await blocker.json()]).toEqual([400, { error: 'replace_needs_parent' }]);
        expect([unknown.status, await unknown.json()]).toEqual([
          400,
          expect.objectContaining({ error: 'invalid_request' }),
        ]);
        expect((await relationsOf(harness, child.key)).parent?.key).toBe(second.key);
        expect((await relationsOf(harness, first.key)).subTickets).toEqual([]);
        expect((await relationHistory(harness, child.key)).map(([from, to]) => [from, to])).toEqual([
          [null, { kind: 'parent', direction: 'outgoing', key: first.key }],
          [{ kind: 'parent', direction: 'outgoing', key: first.key }, null],
          [null, { kind: 'parent', direction: 'outgoing', key: second.key }],
        ]);
        expect(await relationHistory(harness, first.key)).toHaveLength(2);
        expect(await harness.deps.db.select().from(notifications)).toEqual([]);
      });
    },
  );

  test.concurrent('GET link-candidates answers the tickets the link can lead to, and only to people', async () => {
    await withApp(async (harness) => {
      const child = await createVia(harness, { title: 'The slice' });
      const epic = await createVia(harness, { title: 'The voucher epic' });
      await createVia(harness, { title: 'Something else' });
      const get = (path: string) => harness.call(`/api/tickets/${path}`, { bearer: harness.memberToken });
      const Found = z.object({ candidates: z.array(z.object({ key: z.string(), headline: z.string() })) });

      const found = await get(`${child.key}/link-candidates?kind=parent&text=voucher`);
      const unknownKind = await get(`${child.key}/link-candidates?kind=sibling`);
      const unknownTicket = await get('DESK-99999/link-candidates?kind=parent');
      const anonymous = await harness.call(`/api/tickets/${child.key}/link-candidates?kind=parent`, {});

      expect(found.status).toBe(200);
      expect(Found.parse(await found.json()).candidates).toEqual([{ key: epic.key, headline: 'The voucher epic' }]);
      expect(unknownKind.status).toBe(400);
      expect([unknownTicket.status, await unknownTicket.json()]).toEqual([404, { error: 'ticket_not_found' }]);
      expect(anonymous.status).toBe(401);
    });
  });

  test.concurrent('the refusals have their own status and code, and write nothing', async () => {
    await withApp(async (harness) => {
      const a = await createVia(harness, { title: 'A' });
      const b = await createVia(harness, { title: 'B' });
      const c = await createVia(harness, { title: 'C' });
      await relate(harness, 'PUT', `${b.key}/relations/parent/${a.key}`, harness.memberToken);
      await relate(harness, 'PUT', `${c.key}/relations/blocked_by/${b.key}`, harness.memberToken);

      const outcomes = await Promise.all([
        relate(harness, 'PUT', `${a.key}/relations/parent/${a.key}`, harness.memberToken),
        relate(harness, 'PUT', `${a.key}/relations/parent/${b.key}`, harness.memberToken),
        relate(harness, 'PUT', `${b.key}/relations/parent/${c.key}`, harness.memberToken),
        relate(harness, 'PUT', `${b.key}/relations/blocked_by/${c.key}`, harness.memberToken),
        relate(harness, 'PUT', `${a.key}/relations/parent/DESK-99999`, harness.memberToken),
        relate(harness, 'PUT', `DESK-99999/relations/parent/${a.key}`, harness.memberToken),
        relate(harness, 'DELETE', `${a.key}/relations/blocked_by/${a.key}`, harness.memberToken),
      ]);

      expect(outcomes.map((response) => response.status)).toEqual([400, 409, 409, 409, 404, 404, 400]);
      expect(await Promise.all(outcomes.map((response) => response.json()))).toEqual([
        { error: 'relation_self' },
        { error: 'relation_cycle' },
        { error: 'parent_exists' },
        { error: 'relation_cycle' },
        { error: 'ticket_not_found' },
        { error: 'ticket_not_found' },
        { error: 'relation_self' },
      ]);
      expect((await relationsOf(harness, a.key)).parent).toBeNull();
      expect((await relationsOf(harness, b.key)).parent?.key).toBe(a.key);
      expect(await relationHistory(harness, a.key)).toHaveLength(1);
      expect(await relationHistory(harness, c.key)).toHaveLength(1);
    });
  });

  test.concurrent(
    'a kind the desk does not know is a 400 invalid_request, and a request needs a credential',
    async () => {
      await withApp(async (harness) => {
        const a = await createVia(harness, { title: 'A' });
        const b = await createVia(harness, { title: 'B' });

        const unknownKind = await relate(harness, 'PUT', `${a.key}/relations/sibling/${b.key}`, harness.memberToken);
        const unknownKindRemoved = await relate(
          harness,
          'DELETE',
          `${a.key}/relations/sibling/${b.key}`,
          harness.memberToken,
        );
        const anonymous = await relate(harness, 'PUT', `${a.key}/relations/parent/${b.key}`, undefined);

        expect([unknownKind.status, unknownKindRemoved.status]).toEqual([400, 400]);
        expect(await unknownKind.json()).toMatchObject({ error: 'invalid_request' });
        expect(anonymous.status).toBe(401);
        expect((await relationsOf(harness, a.key)).parent).toBeNull();
      });
    },
  );

  test.concurrent(
    'a viewer who sees no GitHub details gets the related ticket without the issue number in its stand-in title',
    async () => {
      await withApp(async (harness) => {
        const mirrored = await mirrorTicket(harness, {
          title: 'GitHub issue #86421',
          repo: 'acme/shop',
          number: 86421,
          labels: [],
        });
        const own = await createVia(harness, { title: 'Our slice' });
        await relate(harness, 'PUT', `${own.key}/relations/parent/${mirrored}`, harness.memberToken);

        const outside = await relationsOf(harness, own.key, harness.outsiderToken);
        const inside = await relationsOf(harness, own.key, harness.memberToken);
        const outsideParent = await relationsOf(harness, mirrored, harness.outsiderToken);

        expect(outside.parent?.title).toBe('GitHub issue');
        expect(inside.parent?.title).toBe('GitHub issue #86421');
        expect(outsideParent.subTickets.map((peer) => peer.title)).toEqual(['Our slice']);
        expect(JSON.stringify(outside)).not.toContain('86421');
      });
    },
  );
});

describe('collaboration reads REST', () => {
  const get = (harness: Harness, path: string, bearer: string | undefined) =>
    harness.call(path, { ...(bearer === undefined ? {} : { bearer }) });

  async function commentOn(harness: Harness, key: string, bearer: string, body: string): Promise<void> {
    const response = await harness.call(`/api/tickets/${key}/comments`, { method: 'POST', bearer, body: { body } });
    expect(response.status).toBe(201);
  }

  test.concurrent(
    'GET /brief answers the brief to every human role: sections, links by kind, work context and the comments',
    async () => {
      await withApp(async (harness) => {
        const ticket = await createVia(harness, { title: 'Brief this ticket' });
        const link = await harness.call(`/api/tickets/${ticket.key}/links`, {
          method: 'POST',
          bearer: harness.memberToken,
          body: { kind: 'issue', url: 'https://github.com/acme/shop/issues/12' },
        });
        expect(link.status).toBe(201);
        await commentOn(harness, ticket.key, harness.memberToken, 'First question');
        await commentOn(harness, ticket.key, harness.adminToken, 'First answer');

        const asMember = await get(harness, `/api/tickets/${ticket.key}/brief`, harness.memberToken);
        const asAdmin = await get(harness, `/api/tickets/${ticket.key}/brief`, harness.adminToken);
        const later = await get(
          harness,
          `/api/tickets/${ticket.key}/brief?commentsSince=2999-01-01T00:00:00Z`,
          harness.memberToken,
        );

        expect([asMember.status, asAdmin.status, later.status]).toEqual([200, 200, 200]);
        const body = await asMember.json();
        expect(body).toMatchObject({
          brief: {
            ticket: { key: ticket.key, type: 'task', source: 'desk' },
            links: {
              pr: [],
              issue: [{ url: 'https://github.com/acme/shop/issues/12' }],
              commit: [],
              trace: [],
            },
            workContext: { key: ticket.key },
            comments: [
              { body: 'First question', editedAt: null },
              { body: 'First answer', editedAt: null },
            ],
            omittedComments: 0,
          },
        });
        expect(
          z
            .object({ brief: z.object({ sections: z.array(z.object({ id: z.string().nonempty() })) }) })
            .parse(body)
            .brief.sections.map((section) => section.id),
        ).toEqual(['what_to_do', 'definition_of_done', 'component']);
        expect(await later.json()).toMatchObject({ brief: { comments: [], omittedComments: 0 } });
      });
    },
  );

  test.concurrent(
    'GET /brief is 404 ticket_not_found for an unknown key, 401 without a credential, 403 for a collector token and 400 for a bad query',
    async () => {
      await withApp(async (harness) => {
        const ticket = await createVia(harness, { title: 'Guarded brief' });
        const errorSourceId = await insertErrorSource(harness.deps, 'dev');
        const collectorId = await insertUser(harness.deps, { login: 'collector-dev', role: 'collector' });
        const collectorToken = await mintTokenFor(harness.deps, collectorId, { errorSourceId });
        const path = `/api/tickets/${ticket.key}/brief`;

        const unknown = await get(harness, '/api/tickets/DESK-99999/brief', harness.memberToken);
        const anonymous = await get(harness, path, undefined);
        const collector = await get(harness, path, collectorToken);
        const badDate = await get(harness, `${path}?commentsSince=yesterday`, harness.memberToken);
        const extra = await get(harness, `${path}?limit=5`, harness.memberToken);

        expect([unknown.status, await unknown.json()]).toEqual([404, { error: 'ticket_not_found' }]);
        expect([anonymous.status, collector.status]).toEqual([401, 403]);
        expect([badDate.status, extra.status]).toEqual([400, 400]);
        expect(await badDate.json()).toMatchObject({ error: 'invalid_request' });
      });
    },
  );

  test.concurrent(
    'GET /brief answers 400 invalid_request for a commentsSince finer than a nanosecond and accepts one of exactly nanoseconds',
    async () => {
      await withApp(async (harness) => {
        const ticket = await createVia(harness, { title: 'Precise brief' });
        const path = `/api/tickets/${ticket.key}/brief`;

        const beyondNanoseconds = await get(
          harness,
          `${path}?commentsSince=2026-12-14T08:00:00.1234567890Z`,
          harness.memberToken,
        );
        const nanoseconds = await get(
          harness,
          `${path}?commentsSince=2026-12-14T08:00:00.123456789Z`,
          harness.memberToken,
        );

        expect([beyondNanoseconds.status, nanoseconds.status]).toEqual([400, 200]);
        expect(await beyondNanoseconds.json()).toMatchObject({
          error: 'invalid_request',
          issues: [{ path: ['commentsSince'] }],
        });
      });
    },
  );

  test.concurrent(
    'an account outside the team reads the brief and the queue, and links an issue, without GitHub numbers and links',
    async () => {
      await withApp(async (harness) => {
        const { memberToken, outsiderToken } = harness;
        const repo = 'acme/shop';
        const issueUrl = `https://github.com/${repo}/issues/86421`;
        const pullUrl = `https://github.com/${repo}/pull/74321`;
        const linkedIssue = `https://github.com/${repo}/issues/12`;
        const trace = 'https://traces.example.com/trace/4bf92f3577b34da6';
        const key = await mirrorTicket(harness, { title: 'GitHub issue #86421', repo, number: 86421, labels: ['bug'] });
        const link = (bearer: string, body: unknown) =>
          harness.call(`/api/tickets/${key}/links`, { method: 'POST', bearer, body });
        await link(memberToken, { kind: 'pr', url: pullUrl, state: 'open' });
        await link(memberToken, { kind: 'trace', url: trace });
        await link(memberToken, { kind: 'trace', url: issueUrl });
        await addComment(
          { ...harness.deps, events: createTicketEvents({ onListenerError: () => undefined }), access: SYSTEM_ACCESS },
          { key, body: `Pull request ${repo}#74321 is open for review.`, kind: 'comment', actor: SYSTEM_JOB_ACTOR },
        );
        const assignTo = async (assigneeUserId: string) =>
          harness.call(`/api/tickets/${key}`, { method: 'PATCH', bearer: memberToken, body: { assigneeUserId } });
        const read = async (path: string, bearer: string) => (await get(harness, path, bearer)).json();
        const numbers = /(?<![0-9a-f-])(?:86421|74321)(?![0-9a-f-])|github\.com\/acme\/shop\/(?:issues|pull)/;
        expect((await assignTo(harness.outsiderId)).status).toBe(200);

        const brief = await read(`/api/tickets/${key}/brief`, outsiderToken);
        const queue = await read('/api/me/queue', outsiderToken);
        const linked = await link(outsiderToken, { kind: 'issue', url: linkedIssue });
        const linkedAgain = await link(outsiderToken, { kind: 'issue', url: linkedIssue });
        const linkedBody = await linked.json();
        const linkedAgainBody = await linkedAgain.json();

        expect(JSON.stringify([brief, queue, linkedBody, linkedAgainBody])).not.toMatch(numbers);
        expect(brief).toMatchObject({
          brief: {
            ticket: { key, title: 'GitHub issue' },
            links: { pr: [], issue: [], commit: [], trace: [{ url: trace }] },
            hiddenLinks: { count: 2 },
            workContext: { issue: null, pullRequests: [], fixes: [], hiddenLinks: { count: 2 } },
            comments: [{ body: 'Pull request (hidden) is open for review.' }],
          },
        });
        expect(queue).toMatchObject({
          assigned: { total: 1, tickets: [{ key, title: 'GitHub issue', githubIssueUrl: null }] },
          filedByMe: { total: 0, tickets: [] },
        });
        expect([linked.status, linkedBody, linkedAgain.status, linkedAgainBody]).toEqual([
          201,
          { created: true },
          200,
          { created: false },
        ]);

        expect((await assignTo(harness.memberId)).status).toBe(200);
        const teamBrief = await read(`/api/tickets/${key}/brief`, memberToken);
        const teamQueue = await read('/api/me/queue', memberToken);

        expect(numbers.test(JSON.stringify(teamBrief))).toBe(true);
        expect(teamBrief).toMatchObject({
          brief: {
            ticket: { title: 'GitHub issue #86421' },
            links: { pr: [{ url: pullUrl }], issue: [{ url: linkedIssue }] },
            comments: [{ body: `Pull request ${repo}#74321 is open for review.` }],
          },
        });
        expect(teamQueue).toMatchObject({
          assigned: { tickets: [{ key, title: 'GitHub issue #86421', githubIssueUrl: issueUrl }] },
        });
      });
    },
  );

  test.concurrent(
    'GET /api/people lists people to every human role, the locked out marked, with no e-mail, and /api/users stays admin only',
    async () => {
      await withApp(async (harness) => {
        const daveId = await insertUser(harness.deps, { login: 'dave', role: 'member', disabled: true });
        const errorSourceId = await insertErrorSource(harness.deps, 'dev');
        const collectorId = await insertUser(harness.deps, { login: 'collector-dev', role: 'collector' });
        const collectorToken = await mintTokenFor(harness.deps, collectorId, { errorSourceId });
        await harness.deps.db
          .update(users)
          .set({ email: 'bob@private.example', displayName: 'Bob Builder' })
          .where(eq(users.id, harness.memberId));

        const asMember = await get(harness, '/api/people', harness.memberToken);
        const asAdmin = await get(harness, '/api/people?text=BUILD&limit=5', harness.adminToken);
        const anonymous = await get(harness, '/api/people', undefined);
        const collector = await get(harness, '/api/people', collectorToken);
        const badLimit = await get(harness, '/api/people?limit=0', harness.memberToken);
        const users403 = await get(harness, '/api/users', harness.memberToken);

        expect(asMember.status).toBe(200);
        const text = await asMember.text();
        expect(JSON.parse(text)).toEqual({
          people: [
            { id: harness.adminId, handle: 'alice', displayName: null, role: 'admin' },
            { id: harness.memberId, handle: 'bob', displayName: 'Bob Builder', role: 'member' },
            { id: harness.outsiderId, handle: 'carol', displayName: null, role: 'member' },
            { id: daveId, handle: 'dave', displayName: null, role: 'member', lockedOut: true },
          ],
          total: 4,
          limit: 50,
        });
        expect(text).not.toContain('private.example');
        expect(await asAdmin.json()).toMatchObject({ people: [{ id: harness.memberId }], total: 1, limit: 5 });
        expect([anonymous.status, collector.status, badLimit.status, users403.status]).toEqual([401, 403, 400, 403]);
      });
    },
  );

  test.concurrent(
    'GET /api/me/queue lists my open assigned tickets and the ones I filed that I am not an assignee of, with totals and a limit',
    async () => {
      await withApp(async (harness) => {
        const forBob = await createVia(
          harness,
          { title: 'First chore', assigneeUserId: harness.memberId },
          harness.adminToken,
        );
        const forAlice = await createVia(harness, { title: 'Second chore', assigneeUserId: harness.adminId });
        const unassigned = await createVia(harness, { title: 'Third chore' });
        const closed = await createVia(
          harness,
          { title: 'Fourth chore', assigneeUserId: harness.memberId },
          harness.adminToken,
        );
        const moved = await harness.call(`/api/tickets/${closed.key}/status`, {
          method: 'POST',
          bearer: harness.adminToken,
          body: { status: 'closed' },
        });
        expect(moved.status).toBe(200);

        const asMember = await get(harness, '/api/me/queue', harness.memberToken);
        const limited = await get(harness, '/api/me/queue?limit=1', harness.memberToken);
        const anonymous = await get(harness, '/api/me/queue', undefined);
        const badLimit = await get(harness, '/api/me/queue?limit=0', harness.memberToken);
        const unknownParam = await get(harness, '/api/me/queue?recentlyMoved=1', harness.memberToken);

        expect(asMember.status).toBe(200);
        expect(await asMember.json()).toMatchObject({
          limit: 25,
          assigned: { total: 1, tickets: [{ key: forBob.key, title: 'First chore', status: { key: 'backlog' } }] },
          filedByMe: { total: 2, tickets: [{ key: unassigned.key }, { key: forAlice.key }] },
        });
        expect(await limited.json()).toMatchObject({
          limit: 1,
          filedByMe: { total: 2, tickets: [{ key: unassigned.key }] },
        });
        expect([anonymous.status, badLimit.status, unknownParam.status]).toEqual([401, 400, 400]);
      });
    },
  );

  test.concurrent(
    'GET /api/me/queue puts a ticket with several assignees in the assigned list of each, with them all, and not in my filedByMe',
    async () => {
      await withApp(async (harness) => {
        const shared = await createVia(
          harness,
          { title: 'Shared chore', assignees: ['bob', 'alice'] },
          harness.adminToken,
        );
        const handedOver = await createVia(harness, { title: 'Handed over', assignees: ['bob'] }, harness.adminToken);

        const asAdmin = await get(harness, '/api/me/queue', harness.adminToken);
        const asMember = await get(harness, '/api/me/queue', harness.memberToken);
        const searched = await get(harness, '/api/tickets?assignee=me&state=open', harness.adminToken);

        expect(await asAdmin.json()).toMatchObject({
          assigned: {
            total: 1,
            tickets: [
              {
                key: shared.key,
                assignee: { handle: 'bob' },
                assignees: [{ handle: 'bob' }, { handle: 'alice' }],
              },
            ],
          },
          filedByMe: { total: 1, tickets: [{ key: handedOver.key, assignees: [{ handle: 'bob' }] }] },
        });
        expect(await asMember.json()).toMatchObject({
          assigned: { total: 2, tickets: [{ key: handedOver.key }, { key: shared.key }] },
          filedByMe: { total: 0, tickets: [] },
        });
        expect(await searched.json()).toMatchObject({ tickets: [{ key: shared.key }] });
      });
    },
  );
});

describe('ticket assignees REST', () => {
  const AssigneesBody = z.object({
    ticket: z.object({
      key: z.string(),
      assignee: z.object({ id: z.string().nonempty() }).nullable(),
      assignees: z.array(z.object({ id: z.string().nonempty(), handle: z.string() })),
    }),
    changed: z.boolean(),
  });
  const IssueShown = z.object({
    key: z.string(),
    githubIssueNumber: z.number().nullable(),
    githubIssueUrl: z.string().nullable(),
  });

  test.concurrent(
    'POST takes assignees as handles or GitHub logins and keeps them on the desk; an unresolvable one names its position, not its text, and stores nothing',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, deps, adminId, memberId } = harness;

        const created = await call('/api/tickets', {
          method: 'POST',
          bearer: memberToken,
          body: { ...BUG_REQUEST, assignees: ['ALICE', 'bob'] },
        });
        const refused = await call('/api/tickets', {
          method: 'POST',
          bearer: memberToken,
          body: { ...BUG_REQUEST, title: 'A second problem', assignees: ['alice', 'nobody-by-that-name'] },
        });
        const both = await call('/api/tickets', {
          method: 'POST',
          bearer: memberToken,
          body: { ...BUG_REQUEST, title: 'A third problem', assigneeUserId: adminId, assignees: ['alice'] },
        });
        const bothNull = await call('/api/tickets', {
          method: 'POST',
          bearer: memberToken,
          body: { ...BUG_REQUEST, title: 'A fourth problem', assigneeUserId: null, assignees: null },
        });

        expect(created.status).toBe(201);
        const createdText = await created.text();
        expect(JSON.parse(createdText)).toMatchObject({
          ticket: { assignee: { id: adminId }, assignees: [{ id: adminId }, { id: memberId }] },
        });
        expect(createdText).not.toContain('githubAssigneeReport');
        expect(refused.status).toBe(400);
        const refusedText = await refused.text();
        expect(JSON.parse(refusedText)).toEqual({
          error: 'assignee_invalid',
          problems: [{ reason: 'unknown', index: 1 }],
        });
        expect(refusedText).not.toContain('nobody-by-that-name');
        expect(both.status).toBe(400);
        expect(await both.json()).toEqual({
          error: 'assignee_invalid',
          problems: [{ reason: 'both_fields', index: null }],
        });
        expect(bothNull.status).toBe(400);
        expect(await bothNull.json()).toEqual({
          error: 'assignee_invalid',
          problems: [{ reason: 'both_fields', index: null }],
        });
        expect(await deps.db.select({ key: tickets.key }).from(tickets)).toHaveLength(1);
      });
    },
  );

  test.concurrent('PUT with add and remove keeps what others changed meanwhile, and records it once', async () => {
    await withApp(async (harness) => {
      const { call, memberToken, adminId, memberId, outsiderId: third, deps } = harness;
      const ticket = await createVia(harness, { ...BUG_REQUEST }, memberToken);
      const put = (body: unknown) =>
        call(`/api/tickets/${ticket.key}/assignees`, { method: 'PUT', bearer: memberToken, body });
      await put({ assignees: ['alice'] });
      await put({ assignees: ['alice', 'carol'] });

      const added = await put({ add: [`id:${memberId}`], remove: [adminId] });
      const same = await put({ add: [`id:${memberId}`], remove: [] });

      expect(added.status).toBe(200);
      expect(AssigneesBody.parse(await added.json())).toMatchObject({
        changed: true,
        ticket: { assignees: [{ id: third }, { id: memberId }] },
      });
      expect(AssigneesBody.parse(await same.json())).toMatchObject({ changed: false });
      const history = await deps.db
        .select({ from: ticketHistory.fromValue, to: ticketHistory.toValue })
        .from(ticketHistory)
        .where(eq(ticketHistory.field, 'assignees'))
        .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
      expect(history.at(-1)).toEqual({ from: [adminId, third], to: [third, memberId] });
      expect(history).toHaveLength(3);
    });
  });

  test.concurrent(
    'PUT with add and remove takes a locked-out person off, never puts one on, and keeps the limit',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, adminId, memberId, outsiderId: carol, deps } = harness;
        const ticket = await createVia(harness, { ...BUG_REQUEST }, memberToken);
        const dan = await insertUser(deps, { login: 'dan', role: 'member' });
        const put = (body: unknown) =>
          call(`/api/tickets/${ticket.key}/assignees`, { method: 'PUT', bearer: memberToken, body });
        await put({ assignees: ['carol', 'alice'] });
        await deps.db
          .update(users)
          .set({ disabled: true })
          .where(inArray(users.id, [carol, dan]));

        const kept = await put({ add: [`id:${memberId}`], remove: [] });
        const locked = await put({ add: [`id:${dan}`], remove: [] });
        const extra = [];
        for (let index = 0; index < 8; index += 1) {
          extra.push(await insertUser(deps, { login: `extra-${index}`, role: 'member' }));
        }
        const many = await put({ add: extra.map((id) => `id:${id}`), remove: [] });
        const off = await put({ add: [], remove: [carol] });
        const nothing = await put({ add: [], remove: [] });
        const mixed = await put({ assignees: ['alice'], add: ['bob'] });

        expect(AssigneesBody.parse(await kept.json()).ticket.assignees.map((person) => person.id)).toEqual([
          carol,
          adminId,
          memberId,
        ]);
        expect([locked.status, await locked.json()]).toEqual([
          400,
          { error: 'assignee_invalid', problems: [{ reason: 'unknown', index: 0 }] },
        ]);
        expect([many.status, await many.json()]).toEqual([
          400,
          { error: 'assignee_invalid', problems: [{ reason: 'too_many', index: 10 }] },
        ]);
        expect(AssigneesBody.parse(await off.json()).ticket.assignees.map((person) => person.id)).toEqual([
          adminId,
          memberId,
        ]);
        expect(AssigneesBody.parse(await nothing.json())).toMatchObject({ changed: false });
        expect(mixed.status).toBe(400);
      });
    },
  );

  test.concurrent(
    'PUT replaces the list in one transaction, answers the ticket and whether it changed with no GitHub copy, and records the change once',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, adminId, memberId } = harness;
        const ticket = await createVia(harness, { ...BUG_REQUEST }, memberToken);
        const put = (key: string, body: unknown, bearer = memberToken) =>
          call(`/api/tickets/${key}/assignees`, { method: 'PUT', bearer, body });

        const set = await put(ticket.key, { assignees: ['bob', 'alice'] });
        const same = await put(ticket.key, { assignees: ['bob', 'alice'] });
        const cleared = await put(ticket.key, { assignees: [] });

        expect(set.status).toBe(200);
        const setBody = z.record(z.string(), z.unknown()).parse(await set.json());
        expect(Object.keys(setBody).sort()).toEqual(['changed', 'ticket']);
        expect(AssigneesBody.parse(setBody)).toMatchObject({
          changed: true,
          ticket: { assignee: { id: memberId }, assignees: [{ id: memberId }, { id: adminId }] },
        });
        expect(AssigneesBody.parse(await same.json())).toMatchObject({ changed: false });
        expect(AssigneesBody.parse(await cleared.json())).toMatchObject({
          changed: true,
          ticket: { assignee: null, assignees: [] },
        });
        const history = HistoryBody.parse(
          await (await call(`/api/tickets/${ticket.key}/history`, { bearer: memberToken })).json(),
        );
        expect(history.history.filter((row) => row.field === 'assignees').map((row) => [row.from, row.to])).toEqual([
          [[], [memberId, adminId]],
          [[memberId, adminId], []],
        ]);
        expect(history.history.map((row) => row.field)).not.toContain('github_assignees');
      });
    },
  );

  test.concurrent(
    'POST and PUT take the first entry of the list as the primary, and the same people in another order is a change with one history row',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, adminId, memberId } = harness;
        const put = (key: string, body: unknown) =>
          call(`/api/tickets/${key}/assignees`, { method: 'PUT', bearer: memberToken, body });
        const created = await call('/api/tickets', {
          method: 'POST',
          bearer: memberToken,
          body: { ...BUG_REQUEST, assignees: ['bob', 'alice'] },
        });
        const { ticket } = AssigneesBody.pick({ ticket: true }).parse(await created.json());

        const reordered = await put(ticket.key, { assignees: ['alice', 'bob'] });
        const repeated = await put(ticket.key, { assignees: ['alice', 'bob'] });
        const back = await put(ticket.key, { assignees: ['bob', 'alice'] });

        expect(ticket).toMatchObject({ assignee: { id: memberId }, assignees: [{ id: memberId }, { id: adminId }] });
        expect(AssigneesBody.parse(await reordered.json())).toMatchObject({
          changed: true,
          ticket: { assignee: { id: adminId }, assignees: [{ id: adminId }, { id: memberId }] },
        });
        expect(AssigneesBody.parse(await repeated.json())).toMatchObject({
          changed: false,
          ticket: { assignee: { id: adminId } },
        });
        expect(AssigneesBody.parse(await back.json())).toMatchObject({
          changed: true,
          ticket: { assignee: { id: memberId }, assignees: [{ id: memberId }, { id: adminId }] },
        });
        const history = HistoryBody.parse(
          await (await call(`/api/tickets/${ticket.key}/history`, { bearer: memberToken })).json(),
        );
        expect(history.history.filter((row) => row.field === 'assignees').map((row) => [row.from, row.to])).toEqual([
          [
            [memberId, adminId],
            [adminId, memberId],
          ],
          [
            [adminId, memberId],
            [memberId, adminId],
          ],
        ]);
      });
    },
  );

  test.concurrent(
    'PUT on a ticket that points at an older GitHub issue changes the desk only: no action is queued and no assignee report appears',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, deps } = harness;
        const ticket = await createVia(harness, { ...BUG_REQUEST });
        await holdIssue(deps, { key: ticket.key, number: 7 });

        const set = await call(`/api/tickets/${ticket.key}/assignees`, {
          method: 'PUT',
          bearer: memberToken,
          body: { assignees: ['alice'] },
        });
        const read = await call(`/api/tickets/${ticket.key}`, { bearer: memberToken });

        const setText = await set.text();
        const readText = await read.text();
        expect(AssigneesBody.parse(JSON.parse(setText))).toMatchObject({ changed: true });
        expect(`${setText}${readText}`).not.toContain('githubAssigneeReport');
        expect(JSON.parse(readText)).toMatchObject({
          ticket: { githubIssueNumber: 7, assignees: [{ handle: 'alice' }] },
        });
      });
    },
  );

  test.concurrent(
    'a person outside the internal team never sees the issue number or address of an older issue, on PUT, on a read or on the list',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, outsiderToken, deps } = harness;
        const ticket = await createVia(harness, { ...BUG_REQUEST });
        await holdIssue(deps, { key: ticket.key, number: 7 });
        const shown = async (response: Response) => {
          const raw = await response.text();
          const parsed = IssueShown.parse(z.object({ ticket: IssueShown }).parse(JSON.parse(raw)).ticket);
          return { raw, seen: [parsed.githubIssueNumber, parsed.githubIssueUrl] };
        };
        const listed = async (response: Response) => {
          const found = z
            .object({ tickets: z.array(IssueShown) })
            .parse(await response.json())
            .tickets.find((entry) => entry.key === ticket.key);
          return found === undefined ? null : [found.githubIssueNumber, found.githubIssueUrl];
        };

        const put = await shown(
          await call(`/api/tickets/${ticket.key}/assignees`, {
            method: 'PUT',
            bearer: outsiderToken,
            body: { assignees: ['alice'] },
          }),
        );
        const read = await shown(await call(`/api/tickets/${ticket.key}`, { bearer: outsiderToken }));
        const list = await listed(await call('/api/tickets', { bearer: outsiderToken }));
        const team = await shown(await call(`/api/tickets/${ticket.key}`, { bearer: memberToken }));

        const nothing = [null, null];
        expect([put.seen, read.seen, list]).toEqual([nothing, nothing, nothing]);
        expect(`${put.raw}${read.raw}`).not.toMatch(/github\.com|"githubIssueNumber":7/);
        expect(team.seen).toEqual([7, 'https://github.com/acme/shop/issues/7']);
      });
    },
  );

  test.concurrent('POST retry is gone: no route answers it, with or without a credential', async () => {
    await withApp(async (harness) => {
      const { call, memberToken, adminToken } = harness;
      const ticket = await createVia(harness, { ...BUG_REQUEST, assignees: ['alice'] });
      const retry = (bearer?: string) =>
        call(`/api/tickets/${ticket.key}/assignees/retry`, {
          method: 'POST',
          ...(bearer === undefined ? {} : { bearer }),
        });

      const member = await retry(memberToken);
      const admin = await retry(adminToken);
      const anonymous = await retry();

      expect([member.status, admin.status, anonymous.status]).toEqual([404, 404, 404]);
    });
  });

  test.concurrent(
    'PUT refuses what it cannot resolve, a body of the wrong shape, an unknown ticket and strangers',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, deps } = harness;
        const ticket = await createVia(harness, { title: 'Assigned' });
        const collectorId = await insertUser(deps, { login: 'collector-dev', role: 'collector' });
        const collectorToken = await mintTokenFor(deps, collectorId);
        const put = (key: string, body: unknown, bearer?: string) =>
          call(`/api/tickets/${key}/assignees`, { method: 'PUT', ...(bearer === undefined ? {} : { bearer }), body });

        const unknown = await put(ticket.key, { assignees: ['bob', 'zed'] }, memberToken);
        const tooMany = await put(
          ticket.key,
          { assignees: Array.from({ length: 11 }, (_, index) => `user${index}`) },
          memberToken,
        );
        const extra = await put(ticket.key, { assignees: [], note: 'x' }, memberToken);
        const missing = await put(ticket.key, {}, memberToken);
        const absent = await put('DESK-999', { assignees: [] }, memberToken);
        const anonymous = await put(ticket.key, { assignees: [] });
        const collector = await put(ticket.key, { assignees: [] }, collectorToken);

        expect(unknown.status).toBe(400);
        expect(await unknown.json()).toEqual({
          error: 'assignee_invalid',
          problems: [{ reason: 'unknown', index: 1 }],
        });
        expect([tooMany.status, extra.status, missing.status]).toEqual([400, 400, 400]);
        expect(await tooMany.json()).toMatchObject({ error: 'invalid_request' });
        expect(absent.status).toBe(404);
        expect(await absent.json()).toEqual({ error: 'ticket_not_found' });
        expect([anonymous.status, collector.status]).toEqual([401, 403]);
        const read = await call(`/api/tickets/${ticket.key}`, { bearer: memberToken });
        expect(await read.json()).toMatchObject({ ticket: { assignee: null, assignees: [] } });
      });
    },
  );

  test.concurrent(
    'PATCH of the singular assignee on a ticket with several is a conflict that names the list route',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, adminId, memberId } = harness;
        const ticket = await createVia(harness, { title: 'Shared' });
        await call(`/api/tickets/${ticket.key}/assignees`, {
          method: 'PUT',
          bearer: memberToken,
          body: { assignees: ['bob', 'alice'] },
        });

        const other = await call(`/api/tickets/${ticket.key}`, {
          method: 'PATCH',
          bearer: memberToken,
          body: { assigneeUserId: adminId },
        });
        const same = await call(`/api/tickets/${ticket.key}`, {
          method: 'PATCH',
          bearer: memberToken,
          body: { assigneeUserId: memberId },
        });
        const found = await call(`/api/tickets?assignee=${adminId}`, { bearer: memberToken });

        expect(other.status).toBe(409);
        expect(await other.json()).toMatchObject({ error: 'assignee_conflict' });
        expect(await same.json()).toMatchObject({ changed: [] });
        expect(ListBody.parse(await found.json()).tickets.map((row) => row.key)).toEqual([ticket.key]);
      });
    },
  );
});

describe('ticket labels REST', () => {
  const LabelsBody = z.object({
    ticket: z.object({ key: z.string(), labels: z.array(z.string()) }),
    changed: z.array(z.string()),
  });

  test.concurrent('PUT with add and remove keeps what others changed meanwhile, and records it once', async () => {
    await withApp(async (harness) => {
      const { call, memberToken, deps } = harness;
      const ticket = await createVia(harness, { title: 'Sort the labels', labels: ['cart'] });
      const put = (body: unknown) =>
        call(`/api/tickets/${ticket.key}/labels`, { method: 'PUT', bearer: memberToken, body });
      await call(`/api/tickets/${ticket.key}`, {
        method: 'PATCH',
        bearer: memberToken,
        body: { labels: ['cart', 'voucher'] },
      });

      const changed = await put({ add: ['release'], remove: ['cart'] });
      const same = await put({ add: ['release'], remove: ['cart'] });

      expect(changed.status).toBe(200);
      expect(LabelsBody.parse(await changed.json())).toMatchObject({
        changed: ['labels'],
        ticket: { labels: ['release', 'voucher'] },
      });
      expect(LabelsBody.parse(await same.json())).toMatchObject({ changed: [] });
      const history = await deps.db
        .select({ from: ticketHistory.fromValue, to: ticketHistory.toValue })
        .from(ticketHistory)
        .where(eq(ticketHistory.field, 'labels'))
        .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
      expect(history.at(-1)).toEqual({ from: ['cart', 'voucher'], to: ['release', 'voucher'] });
      expect(history).toHaveLength(2);
    });
  });

  test.concurrent('two labels added at the same moment both stay', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const ticket = await createVia(harness, { title: 'Both at once' });
      const add = (name: string) =>
        call(`/api/tickets/${ticket.key}/labels`, {
          method: 'PUT',
          bearer: memberToken,
          body: { add: [name], remove: [] },
        });

      const answers = await Promise.all([add('cart'), add('voucher'), add('release')]);

      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
      const stored = await call(`/api/tickets/${ticket.key}`, { bearer: memberToken });
      expect(await stored.json()).toMatchObject({ ticket: { labels: ['cart', 'release', 'voucher'] } });
    });
  });

  test.concurrent('PUT refuses a secret, a 51st label, a whole list and an unknown ticket', async () => {
    await withApp(async (harness) => {
      const { call, memberToken } = harness;
      const ticket = await createVia(harness, { title: 'Refuse me' });
      const put = (body: unknown, key = ticket.key) =>
        call(`/api/tickets/${key}/labels`, { method: 'PUT', bearer: memberToken, body });
      const many = Array.from({ length: 50 }, (_, index) => `label-${index}`);
      expect((await put({ add: many, remove: [] })).status).toBe(200);

      const secret = await put({ add: ['password=Tr0ub4dor'], remove: ['label-1'] });
      const fiftyOne = await put({ add: ['one-more'], remove: [] });
      const swapped = await put({ add: ['one-more'], remove: ['label-1'] });
      const whole = await put({ labels: ['cart'] });
      const unknown = await put({ add: ['cart'], remove: [] }, 'DESK-999999');

      expect([secret.status, await secret.json()]).toMatchObject([
        422,
        { error: 'text_refused', fields: [{ field: 'labels', rule: 'secret' }] },
      ]);
      expect([fiftyOne.status, await fiftyOne.json()]).toEqual([400, { error: 'too_many_labels' }]);
      expect(swapped.status).toBe(200);
      expect(whole.status).toBe(400);
      expect(unknown.status).toBe(404);
    });
  });
});

describe('assignable users REST', () => {
  const AssignableBody = z
    .object({
      users: z.array(
        z.object({
          id: z.string().nonempty(),
          handle: z.string(),
          githubLogin: z.string().nullable(),
          githubLoginState: z.enum(['verified', 'unverified', 'none']),
        }),
      ),
    })
    .strict();

  test.concurrent(
    'lists live people for a member with their login state, takes no repository and says nothing about what GitHub accepts',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, deps } = harness;
        await insertUser(deps, { login: 'dave', role: 'member', disabled: true });
        await insertUser(deps, { login: 'collector-dev', role: 'collector' });

        const plain = await call('/api/users/assignable', { bearer: memberToken });
        const withRepo = await call('/api/users/assignable?repo=acme/kiosk', { bearer: memberToken });
        const elsewhere = await call('/api/users/assignable?repo=someone/else', { bearer: memberToken });
        const malformed = await call('/api/users/assignable?repo=not-a-slug&limit=3', { bearer: memberToken });

        expect([plain.status, withRepo.status, elsewhere.status, malformed.status]).toEqual([200, 200, 200, 200]);
        const raw = await plain.text();
        const first = AssignableBody.parse(JSON.parse(raw));
        expect(first.users.map((user) => [user.handle, user.githubLogin, user.githubLoginState])).toEqual([
          ['alice', 'alice', 'verified'],
          ['bob', 'bob', 'verified'],
          ['carol', null, 'unverified'],
        ]);
        expect(raw).not.toMatch(/githubAssignable|githubList|"repo"/);
        for (const other of [withRepo, elsewhere, malformed]) expect(await other.json()).toEqual(JSON.parse(raw));
      });
    },
  );

  test.concurrent(
    'a login nobody confirmed on GitHub shows as the desk handle, never as a GitHub login, and is marked unverified',
    async () => {
      await withApp(async (harness) => {
        const { call, memberToken, deps } = harness;
        const insurance = await insertUser(deps, { login: 'B987654321', role: 'member' });
        const waiting = await insertUser(deps, { login: 'carol-waiting', role: 'member' });
        const ticket = await createVia(harness, { title: 'Sensitive login' });

        const assigned = await call(`/api/tickets/${ticket.key}/assignees`, {
          method: 'PUT',
          bearer: memberToken,
          body: { assignees: [insurance, waiting] },
        });
        const directory = await call('/api/users/assignable', { bearer: memberToken });
        const shown = await call(`/api/tickets/${ticket.key}`, { bearer: memberToken });
        const listed = await call('/api/tickets', { bearer: memberToken });

        const raw = await Promise.all([assigned, directory, shown, listed].map((response) => response.text()));
        expect(assigned.status).toBe(200);
        expect(JSON.parse(raw[2] ?? '')).toMatchObject({
          ticket: {
            assignees: [
              { id: insurance, handle: 'B987654321', githubLogin: null },
              { id: waiting, handle: 'carol-waiting', githubLogin: null },
            ],
          },
        });
        const people = AssignableBody.parse(JSON.parse(raw[1] ?? '')).users.filter(
          (user) => user.id === insurance || user.id === waiting,
        );
        expect(people).toEqual([
          {
            id: insurance,
            handle: 'B987654321',
            githubLogin: null,
            githubLoginState: 'unverified',
          },
          {
            id: waiting,
            handle: 'carol-waiting',
            githubLogin: null,
            githubLoginState: 'unverified',
          },
        ]);
      });
    },
  );

  test.concurrent(
    'works without the desk ports, needs a signed-in human, and leaves the admin user list admin-only',
    async () => {
      await withApp(
        async (harness) => {
          const { call, memberToken, adminToken, deps } = harness;
          const collectorToken = await mintTokenFor(
            deps,
            await insertUser(deps, { login: 'collector-dev', role: 'collector' }),
          );

          const anonymous = await call('/api/users/assignable');
          const collector = await call('/api/users/assignable', { bearer: collectorToken });
          const bare = await call('/api/users/assignable', { bearer: memberToken });
          const memberList = await call('/api/users', { bearer: memberToken });
          const adminList = await call('/api/users', { bearer: adminToken });

          expect([anonymous.status, collector.status]).toEqual([401, 403]);
          expect(bare.status).toBe(200);
          expect(AssignableBody.parse(await bare.json()).users.length).toBeGreaterThan(0);
          expect(memberList.status).toBe(403);
          expect(adminList.status).toBe(200);
        },
        { deskTickets: false },
      );
    },
  );
});

describe('the project of a ticket for a viewer who sees no GitHub details', () => {
  test.concurrent(
    'the list, the detail and the filter answer the project of a mirrored issue while its address stays hidden',
    async () => {
      await withApp(async (harness) => {
        const { call, deps, memberToken, outsiderToken } = harness;
        await insertProjects(deps);
        const mirrored = await createTicket(
          { ...deps, events: createTicketEvents({ onListenerError: () => undefined }), access: SYSTEM_ACCESS },
          {
            source: 'github',
            fields: { title: 'Kiosk idle screen' },
            actor: GITHUB_MIRROR_ACTOR,
            github: {
              repo: 'acme/kiosk',
              issueNumber: 88,
              issueUrl: 'https://github.com/acme/kiosk/issues/88',
              labels: [],
              updatedAt: deps.clock.nowDate(),
            },
          },
        );
        if (mirrored.status !== 'created') throw new Error(mirrored.status);
        const Seen = z.object({
          githubIssueUrl: z.string().nullable(),
          project: z.object({ key: z.string(), name: z.string() }),
        });
        const detailOf = async (bearer: string) =>
          Seen.parse(
            z
              .object({ ticket: Seen })
              .parse(await (await call(`/api/tickets/${mirrored.ticket.key}`, { bearer })).json()).ticket,
          );
        const listOf = async (bearer: string, query: string) =>
          z
            .object({ tickets: z.array(Seen.extend({ key: z.string() })) })
            .parse(await (await call(`/api/tickets?${query}`, { bearer })).json()).tickets;

        const project = { key: 'KIOSK', name: 'kiosk' };
        expect(await detailOf(outsiderToken)).toEqual({ githubIssueUrl: null, project });
        expect(await detailOf(memberToken)).toEqual({
          githubIssueUrl: 'https://github.com/acme/kiosk/issues/88',
          project,
        });
        expect(await listOf(outsiderToken, 'project=KIOSK')).toEqual([
          { key: mirrored.ticket.key, githubIssueUrl: null, project },
        ]);
        expect(await listOf(outsiderToken, 'project=DESK')).toEqual([]);
      });
    },
  );
});

describe('searching the words of a mirrored GitHub issue over REST', () => {
  const SHOP = 'acme/shop';
  const Found = z.object({
    tickets: z.array(z.object({ key: z.string() })),
    total: z.number(),
    githubBodySearch: z.enum(['complete', 'partial', 'rate_limited', 'unavailable', 'skipped']).nullish(),
  });

  type World = { fake: FakeGithubApi; lines: LoggedLine[]; bodySearch: NonNullable<AppOptions['bodySearch']> };

  async function world(): Promise<World> {
    const scope = createScope();
    const clock = await scope.resolve(dateUtility);
    await scope.dispose();
    const fake = createFakeGithubApi(clock);
    const { log, lines } = recordingLog();
    return {
      fake,
      lines,
      bodySearch: ({ deps, redact }) =>
        createIssueBodySearch({
          privacyOf: async () => 'healthcare-de',
          transports: createGithubAppTransports(
            { apiBaseUrl: 'http://fake-github.test', appId: '1', privateKey: fake.privateKeyPem },
            fake.request,
            deps.clock,
          ),
          listRepos: async () => [{ owner: 'acme', name: 'shop' }],
          clock: deps.clock,
          redact,
          log,
        }),
    };
  }

  async function mirror(
    harness: Harness,
    fake: FakeGithubApi,
    input: { title: string; body: string; authorLogin?: string },
  ) {
    const issue = fake.seedIssue({ title: input.title, body: input.body });
    const created = await createTicket(
      { ...harness.deps, events: createTicketEvents({ onListenerError: () => undefined }), access: SYSTEM_ACCESS },
      {
        source: 'github',
        fields: { title: input.title },
        actor: GITHUB_MIRROR_ACTOR,
        github: {
          repo: SHOP,
          issueNumber: issue.number,
          issueUrl: `https://github.com/${SHOP}/issues/${issue.number}`,
          labels: [],
          updatedAt: harness.deps.clock.nowDate(),
          ...(input.authorLogin === undefined ? {} : { authorLogin: input.authorLogin }),
        },
      },
    );
    if (created.status !== 'created') throw new Error(created.status);
    const now = harness.deps.clock.nowDate();
    await harness.deps.db.insert(issuePublications).values({
      id: harness.deps.ids.generate(),
      ticketId: created.ticket.id,
      issueNumber: issue.number,
      issueNodeId: `I_fake_${issue.number}`,
      repo: SHOP,
      createdAt: now,
      createdBy: 'github',
    });
    return created.ticket.key;
  }

  function searches(fake: FakeGithubApi) {
    return fake.calls.filter((call) => call.path === '/search/issues');
  }

  async function snapshot(harness: Harness): Promise<string> {
    const { db } = harness.deps;
    return JSON.stringify([
      await db.select().from(tickets),
      await db.select().from(issuePublications),
      await db.select().from(ticketHistory),
      await db.select().from(ticketComments),
      await db.select().from(githubMirrorCursors),
    ]);
  }

  const BOARD = 'view=board&sort=updated&direction=desc&limit=200&offset=0';

  test.concurrent('a team member finds a mirrored issue by a word of its body on the board view', async () => {
    const { fake, bodySearch } = await world();
    await withApp(
      async (harness) => {
        const slow = await mirror(harness, fake, { title: 'Export is slow', body: 'The nightly export stalls' });
        await mirror(harness, fake, { title: 'Login redirect', body: 'Nothing about it' });

        const response = await harness.call(`/api/tickets?${BOARD}&text=nightly+export`, {
          bearer: harness.memberToken,
        });
        const narrowed = await harness.call(`/api/tickets?${BOARD}&text=nightly+export&source=desk`, {
          bearer: harness.memberToken,
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        const body = Found.parse(await response.json());
        expect(body.tickets.map((ticket) => ticket.key)).toEqual([slow]);
        expect(body).toMatchObject({ total: 1, githubBodySearch: 'complete' });
        expect(Found.parse(await narrowed.json())).toEqual({ tickets: [], total: 0 });
        expect(searches(fake)).toHaveLength(1);
      },
      { bodySearch },
    );
  });

  test.concurrent('the Created by filter narrows the body matches to the issues of that person', async () => {
    const { fake, bodySearch } = await world();
    await withApp(
      async (harness) => {
        const mine = await mirror(harness, fake, {
          title: 'Export is slow',
          body: 'The nightly export stalls',
          authorLogin: 'bob',
        });
        await mirror(harness, fake, {
          title: 'Login redirect',
          body: 'The nightly export stalls here too',
          authorLogin: 'stranger',
        });

        const byPerson = Found.parse(
          await (
            await harness.call(`/api/tickets?${BOARD}&text=nightly+export&createdBy=me`, {
              bearer: harness.memberToken,
            })
          ).json(),
        );
        const searchesForBob = searches(fake).length;
        const byOutsider = Found.parse(
          await (
            await harness.call(`/api/tickets?${BOARD}&text=nightly+export&createdBy=${harness.outsiderId}`, {
              bearer: harness.memberToken,
            })
          ).json(),
        );

        expect(byPerson.tickets.map((ticket) => ticket.key)).toEqual([mine]);
        expect(byPerson).toMatchObject({ total: 1, githubBodySearch: 'complete' });
        expect(byOutsider).toMatchObject({ tickets: [], total: 0, githubBodySearch: 'complete' });
        expect(searches(fake)).toHaveLength(searchesForBob);
      },
      { bodySearch },
    );
  });

  test.concurrent(
    'the list view finds it too, and a title word still finds it without GitHub having to match',
    async () => {
      const { fake, bodySearch } = await world();
      await withApp(
        async (harness) => {
          const slow = await mirror(harness, fake, { title: 'Export is slow', body: 'The nightly export stalls' });

          const byBody = Found.parse(
            await (await harness.call('/api/tickets?text=nightly+export', { bearer: harness.memberToken })).json(),
          );
          const byTitle = Found.parse(
            await (await harness.call('/api/tickets?text=slow', { bearer: harness.memberToken })).json(),
          );

          expect(byBody.tickets.map((ticket) => ticket.key)).toEqual([slow]);
          expect(byTitle.tickets.map((ticket) => ticket.key)).toEqual([slow]);
          expect([byBody.githubBodySearch, byTitle.githubBodySearch]).toEqual(['complete', 'complete']);
        },
        { bodySearch },
      );
    },
  );

  test.concurrent('bodies=false searches the desk alone, reads no GitHub and says nothing of it', async () => {
    const { fake, bodySearch } = await world();
    await withApp(
      async (harness) => {
        await mirror(harness, fake, { title: 'Export is slow', body: 'The nightly export stalls' });
        const titled = await mirror(harness, fake, { title: 'Nightly export', body: 'Nothing about it' });

        const response = await harness.call(`/api/tickets?${BOARD}&text=nightly+export&bodies=false`, {
          bearer: harness.memberToken,
        });

        expect(response.status).toBe(200);
        const body = Found.parse(await response.json());
        expect(body.tickets.map((ticket) => ticket.key)).toEqual([titled]);
        expect(body).not.toHaveProperty('githubBodySearch');
        expect(fake.calls).toEqual([]);
      },
      { bodySearch },
    );
  });

  test.concurrent('words put the best match first unless another order is asked', async () => {
    const { fake, bodySearch } = await world();
    await withApp(
      async (harness) => {
        const older = await mirror(harness, fake, { title: 'Nightly export stalls', body: 'x' });
        const newer = await mirror(harness, fake, { title: 'Login redirect', body: 'x' });
        await harness.call(`/api/tickets/${newer}`, {
          bearer: harness.memberToken,
          method: 'PATCH',
          body: { summary: 'Also the nightly export' },
        });
        const keys = async (query: string) =>
          Found.parse(
            await (await harness.call(`/api/tickets?${query}`, { bearer: harness.memberToken })).json(),
          ).tickets.map((ticket) => ticket.key);

        expect(await keys('text=nightly&bodies=false')).toEqual([older, newer]);
        expect(await keys('text=nightly&bodies=false&sort=updated')).toEqual([newer, older]);
        expect(await keys('text=nightly&bodies=false&sort=relevance')).toEqual([older, newer]);
      },
      { bodySearch },
    );
  });

  test.concurrent('a reader outside the team gets no body match, no coverage word and no read of GitHub', async () => {
    const { fake, bodySearch } = await world();
    await withApp(
      async (harness) => {
        await mirror(harness, fake, { title: 'Export is slow', body: 'The nightly export stalls' });

        const response = await harness.call(`/api/tickets?${BOARD}&text=nightly+export`, {
          bearer: harness.outsiderToken,
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).not.toBe('private, no-store');
        expect(await response.json()).toEqual({ tickets: [], total: 0, limit: 200, offset: 0 });
        expect(fake.calls).toEqual([]);
      },
      { bodySearch },
    );
  });

  test.concurrent(
    'when GitHub cannot be read the Desk matches are listed and the answer says unavailable',
    async () => {
      const { fake, lines, bodySearch } = await world();
      await withApp(
        async (harness) => {
          const slow = await mirror(harness, fake, { title: 'Export is slow', body: 'The nightly export stalls' });
          fake.failWith(503, { times: 10, match: 'GET /search/issues' });

          const byTitle = Found.parse(
            await (await harness.call(`/api/tickets?${BOARD}&text=slow`, { bearer: harness.memberToken })).json(),
          );
          const byBody = Found.parse(
            await (
              await harness.call(`/api/tickets?${BOARD}&text=nightly+export`, { bearer: harness.memberToken })
            ).json(),
          );

          expect(byTitle.tickets.map((ticket) => ticket.key)).toEqual([slow]);
          expect(byTitle.githubBodySearch).toBe('unavailable');
          expect(byBody).toMatchObject({ tickets: [], total: 0, githubBodySearch: 'unavailable' });
          expect(lines.map((line) => line.attributes)).toEqual([
            { repo: SHOP, code: 'http_503' },
            { repo: SHOP, code: 'http_503' },
          ]);
        },
        { bodySearch },
      );
    },
  );

  test.concurrent('a rate limit is told as such and holds the next searches back without another read', async () => {
    const { fake, bodySearch } = await world();
    await withApp(
      async (harness) => {
        const slow = await mirror(harness, fake, { title: 'Export is slow', body: 'The nightly export stalls' });
        fake.rateLimitNext(1, 60);

        const first = Found.parse(
          await (await harness.call(`/api/tickets?${BOARD}&text=slow`, { bearer: harness.memberToken })).json(),
        );
        const callsAfterFirst = fake.calls.length;
        const second = Found.parse(
          await (await harness.call(`/api/tickets?${BOARD}&text=slow`, { bearer: harness.memberToken })).json(),
        );

        expect(first.tickets.map((ticket) => ticket.key)).toEqual([slow]);
        expect([first.githubBodySearch, second.githubBodySearch]).toEqual(['rate_limited', 'rate_limited']);
        expect(fake.calls).toHaveLength(callsAfterFirst);
      },
      { bodySearch },
    );
  });

  test.concurrent('words that are not plain words are not sent to GitHub: the Desk search alone answers', async () => {
    const { fake, bodySearch } = await world();
    await withApp(
      async (harness) => {
        const keyed = await mirror(harness, fake, { title: 'Export is slow', body: 'The nightly export stalls' });

        const response = Found.parse(
          await (
            await harness.call(`/api/tickets?${BOARD}&text=${encodeURIComponent(keyed.toLowerCase())}`, {
              bearer: harness.memberToken,
            })
          ).json(),
        );
        const qualifier = Found.parse(
          await (
            await harness.call(`/api/tickets?${BOARD}&text=${encodeURIComponent('repo:other/project')}`, {
              bearer: harness.memberToken,
            })
          ).json(),
        );

        expect(response).toMatchObject({ total: 1, githubBodySearch: 'skipped' });
        expect(qualifier).toMatchObject({ tickets: [], total: 0, githubBodySearch: 'skipped' });
        expect(searches(fake)).toEqual([]);
      },
      { bodySearch },
    );
  });

  test.concurrent(
    'searching reads issue bodies but stores, returns and logs none of their text: nothing in the Desk changes',
    async () => {
      const { fake, lines, bodySearch } = await world();
      await withApp(
        async (harness) => {
          const bodies = CORPUS_TEXTS.map((text) => `The nightly export stalls. ${text}`);
          for (const [index, body] of bodies.entries()) {
            await mirror(harness, fake, { title: `Export ${index}`, body });
          }
          const before = await snapshot(harness);

          const team = await harness.call(`/api/tickets?${BOARD}&text=nightly+export`, { bearer: harness.memberToken });
          const listed = await harness.call('/api/tickets?text=nightly+export', { bearer: harness.memberToken });
          const outsider = await harness.call(`/api/tickets?${BOARD}&text=nightly+export`, {
            bearer: harness.outsiderToken,
          });
          const payloads = [await team.text(), await listed.text(), await outsider.text()];

          expect(Found.parse(JSON.parse(payloads[0] ?? '')).total).toBe(bodies.length);
          expect(searches(fake)).toHaveLength(2);
          expect(await snapshot(harness)).toBe(before);
          expect(corpusHits(JSON.stringify({ rows: await snapshot(harness), payloads, lines }))).toEqual([]);
          expect(JSON.stringify({ payloads, lines })).not.toContain('stalls');
        },
        { bodySearch },
      );
    },
  );
});

describe('POST /api/tickets/archive', () => {
  const Answer = z.object({
    to: z.string(),
    results: z.array(z.object({ key: z.string(), outcome: z.string(), from: z.string().nullish() })),
  });

  async function filed(harness: Harness, title: string): Promise<string> {
    const response = await harness.call('/api/tickets', {
      bearer: harness.adminToken,
      method: 'POST',
      body: { type: 'task', title, summary: 'why', acceptanceCriteria: 'done' },
    });
    return TicketBody.parse(await response.json()).ticket.key;
  }

  test.concurrent('archives the closed tickets it is given and tells what happened to each', async () => {
    await withApp(async (harness) => {
      const closed = await filed(harness, 'Closed one');
      const open = await filed(harness, 'Open one');
      await harness.call(`/api/tickets/${closed}/status`, {
        bearer: harness.adminToken,
        method: 'POST',
        body: { status: 'closed' },
      });

      const response = await harness.call('/api/tickets/archive', {
        bearer: harness.memberToken,
        method: 'POST',
        body: { keys: [closed, open] },
      });
      const history = await harness.call(`/api/tickets/${closed}/history`, { bearer: harness.memberToken });

      expect(response.status).toBe(200);
      expect(Answer.parse(await response.json())).toEqual({
        to: 'archived',
        results: [
          { key: closed, outcome: 'archived', from: 'closed' },
          { key: open, outcome: 'not_closed', from: 'backlog' },
        ],
      });
      const entries = z
        .object({ history: z.array(z.object({ field: z.string(), to: z.unknown(), via: z.string() })) })
        .parse(await history.json()).history;
      expect(entries.at(-1)).toMatchObject({ field: 'status', to: 'archived', via: 'api' });
    });
  });

  test.concurrent('takes 1 to 200 keys, only from people, and nothing else', async () => {
    await withApp(async (harness) => {
      const collectorId = await insertUser(harness.deps, { login: 'collector-dev', role: 'collector' });
      const collector = await mintTokenFor(harness.deps, collectorId);
      const send = (body: unknown, bearer?: string) =>
        harness.call('/api/tickets/archive', { method: 'POST', body, ...(bearer === undefined ? {} : { bearer }) });

      const statuses = [
        await send({ keys: [] }, harness.adminToken),
        await send({ keys: Array.from({ length: 201 }, (_, index) => `DESK-${index + 1}`) }, harness.adminToken),
        await send({ keys: ['DESK-1'], force: true }, harness.adminToken),
        await send({ keys: ['DESK-1'] }),
        await send({ keys: ['DESK-1'] }, collector),
      ].map((response) => response.status);

      expect(statuses).toEqual([400, 400, 400, 401, 403]);
    });
  });
});
