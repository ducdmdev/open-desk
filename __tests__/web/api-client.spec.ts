import { TICKET_TEMPLATE_LIST, TICKET_TITLE } from '@desk/domain/ticket-templates.ts';
import {
  type ApiClient,
  createApiClient,
  type FetchLike,
  loadBoard,
  type NewTicketRequest,
  type ProjectCreateRequest,
  type ProjectView,
} from '@web/api.ts';
import { describe, expect, test } from 'vitest';

type Recorded = {
  path: string;
  method: string;
  headers: Headers;
  body: unknown;
  form: FormData | null;
  credentials: string | undefined;
};

type Reply = { status: number; body?: unknown } | 'network-error' | 'broken-body';

function harness(
  replies: Reply[],
  away?: () => boolean,
): {
  client: ApiClient;
  calls: Recorded[];
  unauthorized: () => number;
  warnings: string[];
} {
  const calls: Recorded[] = [];
  const warnings: string[] = [];
  let unauthorizedCount = 0;
  const queue = [...replies];
  const fetchFake: FetchLike = async (path, init) => {
    calls.push({
      path,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      form: init.body instanceof FormData ? init.body : null,
      credentials: init.credentials,
    });
    const reply = queue.shift();
    if (reply === undefined) throw new Error(`unexpected request ${path}`);
    if (reply === 'network-error') throw new TypeError('Failed to fetch');
    if (reply === 'broken-body') {
      const stream = new ReadableStream({
        start(controller) {
          controller.error(new TypeError('connection reset'));
        },
      });
      return new Response(stream, { status: 200 });
    }
    if (reply.body === undefined) return new Response(null, { status: reply.status });
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  const client = createApiClient({
    fetch: fetchFake,
    onUnauthorized: () => {
      unauthorizedCount += 1;
    },
    onWarning: (message) => {
      warnings.push(message);
    },
    ...(away === undefined ? {} : { away }),
  });
  return { client, calls, unauthorized: () => unauthorizedCount, warnings };
}

const STATUS = { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' };

describe('desk web api client: filing a ticket by hand', () => {
  test.concurrent('the templates are read in registry order with the help of the title', async () => {
    const { client, calls } = harness([
      {
        status: 200,
        body: { templates: TICKET_TEMPLATE_LIST, title: TICKET_TITLE, repositories: null, attachments: null },
      },
    ]);

    const read = await client.ticketTemplates();

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([['GET', '/api/ticket-templates', null]]);
    expect(read.ok && read.data.title).toEqual(TICKET_TITLE);
    expect(read.ok && read.data.attachments).toBeNull();
    expect(read.ok && read.data.templates.map((template) => [template.type, template.label])).toEqual([
      ['bug', 'Bug'],
      ['feature', 'Feature'],
      ['task', 'Task'],
    ]);
    expect(read.ok && read.data.templates.map((template) => template.sections.map((section) => section.id))).toEqual(
      TICKET_TEMPLATE_LIST.map((template) => template.sections.map((section) => section.id)),
    );
  });

  test.concurrent(
    'a section the web does not know or an answer with no title help is unreadable, and a refusal keeps its code',
    async () => {
      const [bug] = TICKET_TEMPLATE_LIST;
      const surprising = { ...bug, sections: [{ ...bug?.sections[0], field: 'surprise' }] };
      const { client } = harness([
        { status: 200, body: { templates: [surprising], title: TICKET_TITLE, attachments: null } },
        { status: 200, body: { templates: TICKET_TEMPLATE_LIST, attachments: null } },
        { status: 200, body: { templates: TICKET_TEMPLATE_LIST, title: TICKET_TITLE } },
        { status: 404, body: { error: 'not_found' } },
      ]);

      expect(await client.ticketTemplates()).toEqual({ ok: false, error: { kind: 'invalid_response' } });
      expect(await client.ticketTemplates()).toEqual({ ok: false, error: { kind: 'invalid_response' } });
      expect(await client.ticketTemplates()).toEqual({ ok: false, error: { kind: 'invalid_response' } });
      expect(await client.ticketTemplates()).toEqual({
        ok: false,
        error: { kind: 'request_failed', status: 404, code: 'not_found' },
      });
    },
  );

  test.concurrent('creating posts the request as it is and reads the ticket back', async () => {
    const created = ticketBody({ key: 'DESK-12', source: 'desk', type: 'bug', acceptanceCriteria: null });
    const { client, calls } = harness([{ status: 201, body: { ticket: created } }]);
    const request: NewTicketRequest = {
      type: 'bug',
      title: 'login does nothing',
      summary: 'the button stays grey',
      environments: ['staging'],
      priority: 'P2',
      labels: ['login'],
      project: 'shop',
    };

    const filed = await client.createTicket(request);

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([['POST', '/api/tickets', request]]);
    expect(calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(filed.ok && [filed.data.ticket.key, filed.data.ticket.type, Object.keys(filed.data)]).toEqual([
      'DESK-12',
      'bug',
      ['ticket'],
    ]);
  });

  test.concurrent('a refusal keeps the fields, sections and rules the dialog shows', async () => {
    const gate = [
      { field: 'title', rule: 'proper_noun' },
      { field: 'summary', rule: 'email' },
    ];
    const { client } = harness([
      { status: 422, body: { error: 'text_refused', fields: gate } },
      { status: 400, body: { error: 'template_section_missing', sections: ['summary', 'reproduction'] } },
      { status: 400, body: { error: 'template_section_unknown', fields: ['reproduction'] } },
      { status: 503, body: { error: 'desk_tickets_unavailable' } },
    ]);
    const request = { type: 'bug', title: 'x' } as const;

    const results = [
      await client.createTicket(request),
      await client.createTicket(request),
      await client.createTicket(request),
      await client.createTicket(request),
    ];

    expect(results[0]).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 422, code: 'text_refused', detail: { gate } },
    });
    expect(results[1]).toMatchObject({
      error: { code: 'template_section_missing', detail: { sections: ['summary', 'reproduction'] } },
    });
    expect(results[2]).toMatchObject({
      error: { code: 'template_section_unknown', detail: { fields: ['reproduction'] } },
    });
    expect(results[3]).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 503, code: 'desk_tickets_unavailable' },
    });
  });

  test.concurrent('a list of fields of neither shape is left out, and an ended session calls the handler', async () => {
    const { client, unauthorized } = harness([
      { status: 422, body: { error: 'text_refused', fields: [{ field: 'title' }, 7] } },
      { status: 401, body: { error: 'unauthenticated' } },
    ]);

    expect(await client.createTicket({ type: 'bug', title: 'x' })).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 422, code: 'text_refused' },
    });
    expect(await client.createTicket({ type: 'bug', title: 'x' })).toEqual({
      ok: false,
      error: { kind: 'unauthorized' },
    });
    expect(unauthorized()).toBe(1);
  });
});

function ticketBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project: { key: 'DESK', name: 'Default' },
    id: 't1',
    key: 'DESK-1',
    number: 1,
    title: 'auth.login: token refresh fails',
    status: STATUS,
    severity: 'S2',
    priority: null,
    assignee: null,
    summary: null,
    environments: ['prod'],
    evidence: null,
    suspectedRootCause: null,
    component: null,
    reproduction: null,
    suggestedFix: null,
    expectedResult: null,
    confidence: null,
    triageModel: null,
    fingerprintId: null,
    labels: [],
    regressedAt: null,
    githubIssueNumber: null,
    githubIssueUrl: null,
    source: 'error',
    githubRepo: null,
    githubLabels: [],
    closedAt: null,
    createdAt: '2026-11-13T08:00:00.000Z',
    createdBy: 'user:u1',
    updatedAt: '2026-11-13T08:00:00.000Z',
    updatedBy: 'user:u1',
    ...overrides,
  };
}

const PULL_BODY = {
  url: 'https://github.com/acme/shop/pull/12',
  repo: 'acme/shop',
  number: 12,
  state: 'open',
  headSha: 'a'.repeat(40),
  checks: { verdict: 'failure', passed: 3, failed: 1, pending: 0, fetchedAt: '2026-11-13T08:00:00.000Z' },
  reviews: { decision: 'unknown', approvals: 0, changesRequested: 0, fetchedAt: null },
  closingIssues: [{ repo: 'acme/shop', number: 41 }],
  error: 'reviews_http_403',
};

const ME = {
  id: 'u1',
  handle: 'alice',
  displayName: 'Alice Admin',
  email: null,
  role: 'admin',
  githubLogin: 'alice',
  avatarUrl: null,
  disabled: false,
  createdAt: '2026-11-13T08:00:00.000Z',
  via: 'session',
  expiresAt: '2026-11-20T08:00:00.000Z',
  errorSourceId: null,
};

describe('desk web api client', () => {
  test.concurrent('parses /api/me and sends only the same-origin cookie, never an Authorization header', async () => {
    const { client, calls } = harness([{ status: 200, body: ME }]);

    const result = await client.me();

    expect(result).toEqual({ ok: true, data: ME });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('/api/me');
    expect(calls[0]?.credentials).toBe('same-origin');
    expect(calls[0]?.headers.has('authorization')).toBe(false);
  });

  test.concurrent('/api/me keeps whether the viewer sees GitHub details', async () => {
    const { client } = harness([{ status: 200, body: { ...ME, githubVisible: true } }]);

    expect(await client.me()).toEqual({ ok: true, data: { ...ME, githubVisible: true } });
  });

  test.concurrent('a lifecycle with hidden fixes and no fix pull request number parses', async () => {
    const hidden = {
      configured: true,
      fixesHidden: true,
      fixMergedAt: '2026-11-25T08:00:00Z',
      fixes: [],
      environments: [
        {
          key: 'dev',
          name: 'Dev',
          position: 0,
          isClosing: false,
          enabled: true,
          runningVersion: '1.116.1',
          fixed: { version: '1.116.1', deployedAt: '2026-11-25T10:00:00Z', prNumber: null },
          lapsed: { version: '1.116.0', deployedAt: '2026-11-25T09:00:00Z', prNumber: null },
          lastSeenAt: null,
        },
      ],
    };
    const { client } = harness([{ status: 200, body: { lifecycle: hidden } }]);

    expect(await client.getTicketLifecycle('DESK-1')).toEqual({ ok: true, data: hidden });
  });

  test.concurrent('a 401 answers unauthorized and runs the logout path once', async () => {
    const { client, unauthorized } = harness([{ status: 401, body: { error: 'unauthenticated' } }]);

    const result = await client.listTickets(0);

    expect(result).toEqual({ ok: false, error: { kind: 'unauthorized' } });
    expect(unauthorized()).toBe(1);
  });

  test.concurrent('a response that does not match the schema is invalid_response, not data', async () => {
    const { client } = harness([
      { status: 200, body: { tickets: [{ key: 'DESK-1' }], total: 1, limit: 200, offset: 0 } },
    ]);

    const result = await client.listTickets(0);

    expect(result).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('lists tickets with the board query and keeps unknown fields out of the parsed data', async () => {
    const { client, calls } = harness([
      { status: 200, body: { tickets: [ticketBody({ futureField: 'x' })], total: 1, limit: 200, offset: 0 } },
    ]);

    const result = await client.listTickets(0);

    expect(calls[0]?.path).toBe(
      '/api/tickets?limit=200&sort=updated&direction=desc&boardVisibility=column&view=board&offset=0',
    );
    if (!result.ok) throw new Error('expected ok');
    expect(result.data.total).toBe(1);
    expect(result.data.tickets[0]?.key).toBe('DESK-1');
    expect(Object.keys(result.data.tickets[0] ?? {})).not.toContain('futureField');
  });

  test.concurrent('board tickets carry their source, repository, GitHub labels and project', async () => {
    const mirrored = ticketBody({
      id: 't2',
      key: 'DESK-2',
      source: 'github',
      githubRepo: 'acme/kiosk',
      githubIssueNumber: 88,
      githubIssueUrl: 'https://github.com/acme/kiosk/issues/88',
      githubLabels: ['bug', 'needs-info'],
      project: { key: 'kiosk', name: 'Kiosk app' },
    });
    const { client } = harness([
      { status: 200, body: { tickets: [ticketBody(), mirrored], total: 2, limit: 200, offset: 0 } },
    ]);

    const result = await client.listTickets(0);

    if (!result.ok) throw new Error('expected ok');
    expect(result.data.tickets.map((entry) => [entry.source, entry.githubRepo ?? null, entry.githubLabels])).toEqual([
      ['error', null, []],
      ['github', 'acme/kiosk', ['bug', 'needs-info']],
    ]);
    expect(result.data.tickets.map((entry) => entry.project)).toEqual([
      { key: 'DESK', name: 'Default' },
      { key: 'kiosk', name: 'Kiosk app' },
    ]);
  });

  test.concurrent('a ticket with no project, or a project with no name, is unreadable', async () => {
    const { client } = harness([
      { status: 200, body: { tickets: [ticketBody({ project: null })], total: 1, limit: 200, offset: 0 } },
      { status: 200, body: { tickets: [ticketBody({ project: { key: 'shop' } })], total: 1, limit: 200, offset: 0 } },
    ]);

    const without = await client.listTickets(0);
    const unnamed = await client.listTickets(0);

    expect([without, unnamed]).toEqual([
      { ok: false, error: { kind: 'invalid_response' } },
      { ok: false, error: { kind: 'invalid_response' } },
    ]);
  });

  test.concurrent('a ticket with an unknown source, or without one, is invalid_response', async () => {
    const withoutSource = ticketBody();
    delete withoutSource.source;
    const { client } = harness([
      { status: 200, body: { tickets: [ticketBody({ source: 'jira' })], total: 1, limit: 200, offset: 0 } },
      { status: 200, body: { tickets: [withoutSource], total: 1, limit: 200, offset: 0 } },
    ]);

    expect(await client.listTickets(0)).toEqual({ ok: false, error: { kind: 'invalid_response' } });
    expect(await client.listTickets(0)).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('a refused move carries from, to and the allowed targets', async () => {
    const { client, calls } = harness([
      {
        status: 409,
        body: { error: 'transition_not_allowed', from: 'backlog', to: 'in-progress', allowed: ['ready'] },
      },
    ]);

    const result = await client.moveTicket('DESK-3', { status: 'in-progress', force: false });

    expect(calls[0]?.path).toBe('/api/tickets/DESK-3/status');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(calls[0]?.body).toEqual({ status: 'in-progress', force: false });
    expect(result).toEqual({
      ok: false,
      error: { kind: 'transition_not_allowed', from: 'backlog', to: 'in-progress', allowed: ['ready'] },
    });
  });

  test.concurrent('a move says where the ticket came from, and what it turned release tracking on from', async () => {
    const { client } = harness([
      {
        status: 200,
        body: { ticket: ticketBody(), forced: false, unchanged: false, from: 'ready', trackingWas: 'untracked' },
      },
      { status: 200, body: { ticket: ticketBody(), forced: false, unchanged: false } },
    ]);

    const told = await client.moveTicket('DESK-1', { status: 'fix-merged', force: false });
    const untold = await client.moveTicket('DESK-1', { status: 'closed', force: false });

    expect(told.ok && [told.data.from, told.data.trackingWas]).toEqual(['ready', 'untracked']);
    expect(untold.ok && [untold.data.from, untold.data.trackingWas]).toEqual([null, null]);
  });

  test.concurrent('other error bodies keep their status and code', async () => {
    const { client, unauthorized } = harness([{ status: 403, body: { error: 'force_not_permitted' } }]);

    const result = await client.moveTicket('DESK-3', { status: 'closed', force: true });

    expect(result).toEqual({ ok: false, error: { kind: 'request_failed', status: 403, code: 'force_not_permitted' } });
    expect(unauthorized()).toBe(0);
  });

  test.concurrent('a thrown fetch is a network error', async () => {
    const { client } = harness(['network-error']);

    const result = await client.workflow();

    expect(result).toEqual({ ok: false, error: { kind: 'network' } });
  });

  test.concurrent('logout posts to /api/auth/logout and accepts the empty 204', async () => {
    const { client, calls } = harness([{ status: 204 }]);

    const result = await client.logout();

    expect(result).toEqual({ ok: true, data: null });
    expect(calls[0]).toMatchObject({ path: '/api/auth/logout', method: 'POST' });
  });

  test.concurrent('ticket keys are path-encoded and comments post their body', async () => {
    const comment = {
      id: 'c1',
      body: 'looking',
      kind: 'comment',
      author: { kind: 'user', userId: 'u1', handle: 'alice' },
      createdAt: '2026-11-13T08:00:00.000Z',
    };
    const { client, calls } = harness([{ status: 201, body: { comment } }]);

    const result = await client.addComment('DESK-1/../x', 'looking');

    expect(calls[0]?.path).toBe('/api/tickets/DESK-1%2F..%2Fx/comments');
    expect(calls[0]?.body).toEqual({ body: 'looking' });
    expect(result).toEqual({ ok: true, data: comment });
  });

  test.concurrent('a comment that answers a question posts its id and reads which one it answers', async () => {
    const comment = {
      id: 'c2',
      body: 'yes',
      kind: 'comment',
      answers: 'c1',
      author: { kind: 'user', userId: 'u1', handle: 'alice' },
      createdAt: '2026-12-14T08:00:00.000Z',
    };
    const { client, calls } = harness([{ status: 201, body: { comment, alreadyAnswered: true } }]);

    const result = await client.addComment('DESK-1', 'yes', 'c1');

    expect(calls[0]?.body).toEqual({ body: 'yes', answers: 'c1' });
    expect(result).toEqual({ ok: true, data: { ...comment, alreadyAnswered: true } });
  });

  test.concurrent('an edited comment is a PATCH to its path-encoded id and its editedAt is read', async () => {
    const comment = {
      id: 'c1/../x',
      body: 'new text',
      kind: 'comment',
      author: { kind: 'user', userId: 'u1', handle: 'alice' },
      createdAt: '2026-12-14T08:00:00.000Z',
      editedAt: '2026-12-14T08:05:00.000Z',
    };
    const { client, calls } = harness([{ status: 200, body: { comment } }]);

    const result = await client.editComment('DESK-1', 'c1/../x', 'new text');

    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      path: '/api/tickets/DESK-1/comments/c1%2F..%2Fx',
      body: { body: 'new text' },
    });
    expect(result).toEqual({ ok: true, data: comment });
  });

  test.concurrent('a comment without editedAt, or with a null one, parses as never edited', async () => {
    const base = {
      id: 'c1',
      body: 'looking',
      kind: 'comment',
      author: { kind: 'user', userId: 'u1', handle: 'alice' },
      createdAt: '2026-12-14T08:00:00.000Z',
    };
    const detail = (comments: unknown[]) => ({
      status: 200,
      body: { ticket: { ...ticketBody({}), comments, history: [], links: [] } },
    });
    const { client } = harness([detail([base, { ...base, id: 'c2', editedAt: null }])]);

    const result = await client.getTicket('DESK-1');

    expect(result.ok && result.data.comments.map((item) => item.editedAt ?? null)).toEqual([null, null]);
  });

  test.concurrent('the refusals of an edit keep their code and status', async () => {
    const { client } = harness([
      { status: 409, body: { error: 'comment_has_reply' } },
      { status: 403, body: { error: 'not_comment_author' } },
    ]);

    const hasReply = await client.editComment('DESK-1', 'c1', 'x');
    const notAuthor = await client.editComment('DESK-1', 'c1', 'x');

    expect(hasReply).toEqual({ ok: false, error: { kind: 'request_failed', status: 409, code: 'comment_has_reply' } });
    expect(notAuthor).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 403, code: 'not_comment_author' },
    });
  });

  test.concurrent(
    'a ticket carries its relations in both directions, or none from a desk that does not send them',
    async () => {
      const peer = (key: string, title: string, status = STATUS) => ({ key, title, status });
      const relations = {
        parent: peer('DESK-7', 'Epic'),
        subTickets: [peer('DESK-8', 'Child', { ...STATUS, key: 'closed', name: 'Closed', category: 'done' })],
        openSubTicketCount: 0,
        blockedBy: [peer('DESK-9', 'Blocker')],
        blocks: [],
      };
      const detail = (overrides: Record<string, unknown>) => ({
        status: 200,
        body: { ticket: { ...ticketBody({}), comments: [], history: [], links: [], ...overrides } },
      });
      const { client } = harness([
        detail({ relations }),
        detail({ relations: null }),
        detail({}),
        detail({ relations: { ...relations, parent: { key: 'DESK-7' } } }),
      ]);

      const sent = await client.getTicket('DESK-1');
      const none = await client.getTicket('DESK-1');
      const older = await client.getTicket('DESK-1');
      const broken = await client.getTicket('DESK-1');

      expect(sent.ok && sent.data.relations).toEqual(relations);
      expect(none.ok && none.data.relations).toBeNull();
      expect(older.ok && older.data.relations).toBeUndefined();
      expect(broken).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
    },
  );

  test.concurrent(
    'adding a relation is a PUT and removing one a DELETE, both on the path of the dependent ticket',
    async () => {
      const { client, calls } = harness([
        { status: 200, body: { changed: true } },
        { status: 200, body: { changed: false } },
      ]);

      const added = await client.addRelation('DESK-2', 'blocked_by', 'DESK-1');
      const removed = await client.removeRelation('DESK-3', 'parent', 'DESK-1/../x');

      expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
        ['PUT', '/api/tickets/DESK-2/relations/blocked_by/DESK-1', null],
        ['DELETE', '/api/tickets/DESK-3/relations/parent/DESK-1%2F..%2Fx', null],
      ]);
      expect(added).toEqual({ ok: true, data: { changed: true } });
      expect(removed).toEqual({ ok: true, data: { changed: false } });
    },
  );

  test.concurrent('a parent that takes the place of another is one PUT that says so', async () => {
    const { client, calls } = harness([{ status: 200, body: { changed: true } }]);

    await client.addRelation('DESK-2', 'parent', 'DESK-1', true);

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ['PUT', '/api/tickets/DESK-2/relations/parent/DESK-1', { replace: true }],
    ]);
  });

  test.concurrent('people are changed by who came and who went, on the same path as the whole list', async () => {
    const { client, calls } = harness([{ status: 200, body: { ticket: ticketBody({}), changed: true } }]);

    const changed = await client.changeAssignees('DESK-1', ['u-bob'], ['u-alice']);

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ['PUT', '/api/tickets/DESK-1/assignees', { add: ['id:u-bob'], remove: ['u-alice'] }],
    ]);
    expect(changed.ok && changed.data.changed).toBe(true);
  });

  test.concurrent('the tickets a link can lead to are asked for with the kind and the words', async () => {
    const found = {
      key: 'DESK-7',
      title: 'Epic',
      headline: 'Epic',
      severity: null,
      project: { key: 'DESK', name: 'Default' },
      status: { ...STATUS },
      errors: { count: 3, lastSeenAt: '2026-11-25T07:00:00Z' },
    };
    const { client, calls } = harness([{ status: 200, body: { candidates: [found] } }]);

    const asked = await client.linkCandidates('DESK-1', 'parent', 'an epic');

    expect(calls.map((call) => call.path)).toEqual(['/api/tickets/DESK-1/link-candidates?kind=parent&text=an+epic']);
    expect(asked).toEqual({ ok: true, data: [found] });
  });

  test.concurrent('the refusals of a relation keep their code and status', async () => {
    const { client } = harness([
      { status: 400, body: { error: 'relation_self' } },
      { status: 409, body: { error: 'relation_cycle' } },
      { status: 409, body: { error: 'parent_exists' } },
      { status: 404, body: { error: 'ticket_not_found' } },
    ]);

    const codes = [
      await client.addRelation('DESK-1', 'parent', 'DESK-1'),
      await client.addRelation('DESK-1', 'parent', 'DESK-2'),
      await client.addRelation('DESK-1', 'parent', 'DESK-3'),
      await client.removeRelation('DESK-1', 'parent', 'DESK-99'),
    ].map((result) => !result.ok && result.error.kind === 'request_failed' && [result.error.status, result.error.code]);

    expect(codes).toEqual([
      [400, 'relation_self'],
      [409, 'relation_cycle'],
      [409, 'parent_exists'],
      [404, 'ticket_not_found'],
    ]);
  });

  test.concurrent('a ticket carries its fingerprint reference, or none from a desk that does not send it', async () => {
    const detail = (overrides: Record<string, unknown>) => ({
      status: 200,
      body: { ticket: { ...ticketBody(overrides), comments: [], history: [], links: [] } },
    });
    const { client } = harness([
      detail({ fingerprintId: '01a26985-daa3-7000-8000-000000000001', fingerprintRef: 'ed-0123456789abcdef' }),
      detail({ fingerprintRef: null }),
      detail({}),
    ]);

    const sent = await client.getTicket('DESK-1');
    const none = await client.getTicket('DESK-1');
    const absent = await client.getTicket('DESK-1');

    expect(sent.ok && sent.data.fingerprintRef).toBe('ed-0123456789abcdef');
    expect(none.ok && none.data.fingerprintRef).toBeNull();
    expect(absent.ok && absent.data.fingerprintRef).toBeUndefined();
  });

  test.concurrent(
    'a ticket carries its type and acceptance criteria, or none from a desk that does not send them',
    async () => {
      const detail = (overrides: Record<string, unknown>) => ({
        status: 200,
        body: { ticket: { ...ticketBody(overrides), comments: [], history: [], links: [] } },
      });
      const { client } = harness([
        detail({ type: 'feature', acceptanceCriteria: '- The export has every row' }),
        detail({ type: null, acceptanceCriteria: null }),
        detail({}),
        detail({ type: 'epic' }),
      ]);

      const typed = await client.getTicket('DESK-1');
      const legacy = await client.getTicket('DESK-1');
      const absent = await client.getTicket('DESK-1');
      const unknown = await client.getTicket('DESK-1');

      expect(typed.ok && [typed.data.type, typed.data.acceptanceCriteria]).toEqual([
        'feature',
        '- The export has every row',
      ]);
      expect(legacy.ok && [legacy.data.type, legacy.data.acceptanceCriteria]).toEqual([null, null]);
      expect(absent.ok && [absent.data.type, absent.data.acceptanceCriteria]).toEqual([undefined, undefined]);
      expect(unknown).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
    },
  );

  test.concurrent('lists, invites and disables desk users', async () => {
    const outsider = {
      id: 'u-1',
      handle: 'outsider',
      displayName: null,
      role: 'member',
      githubLogin: 'outsider',
      disabled: false,
      invitedAt: '2026-12-01T10:00:00.000Z',
      createdAt: '2026-12-01T10:00:00.000Z',
    };
    const { client, calls } = harness([
      { status: 200, body: { users: [outsider] } },
      { status: 201, body: { user: outsider, created: true } },
      { status: 409, body: { error: 'already_invited', user: outsider } },
      { status: 200, body: { user: { ...outsider, disabled: true } } },
      { status: 200, body: { user: { ...outsider, internalTeam: true } } },
      { status: 200, body: { user: { ...outsider, role: 'admin' } } },
    ]);

    const listed = await client.listUsers();
    const invited = await client.inviteUser('outsider', 'member', true);
    const repeat = await client.inviteUser('outsider', 'admin', false);
    const disabled = await client.setUserDisabled('u-1', true);
    const marked = await client.setUserInternalTeam('u-1', true);
    const promoted = await client.setUserRole('u-1', 'admin');

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ['GET', '/api/users', null],
      ['POST', '/api/users', { githubLogin: 'outsider', role: 'member', internalTeam: true }],
      ['POST', '/api/users', { githubLogin: 'outsider', role: 'admin', internalTeam: false }],
      ['PATCH', '/api/users/u-1', { disabled: true }],
      ['PATCH', '/api/users/u-1', { internalTeam: true }],
      ['PATCH', '/api/users/u-1', { role: 'admin' }],
    ]);
    expect(marked).toEqual({ ok: true, data: { ...outsider, internalTeam: true } });
    expect(promoted).toEqual({ ok: true, data: { ...outsider, role: 'admin' } });
    expect(listed).toEqual({ ok: true, data: [outsider] });
    expect(invited).toEqual({ ok: true, data: outsider });
    expect(repeat).toMatchObject({
      ok: false,
      error: { kind: 'request_failed', status: 409, code: 'already_invited' },
    });
    expect(disabled).toEqual({ ok: true, data: { ...outsider, disabled: true } });
  });

  test.concurrent('an invitation of somebody who has been here says that they have', async () => {
    const known = {
      id: 'u-1',
      handle: 'bob',
      role: 'member',
      disabled: false,
      createdAt: '2026-12-01T10:00:00.000Z',
    };
    const { client } = harness([{ status: 200, body: { user: known, created: false, here: true } }]);

    const answer = await client.inviteUser('bob', 'member', true);

    expect(answer).toEqual({ ok: true, data: { ...known, here: true } });
  });

  test.concurrent('a body that fails mid-read is a network error, not a rejected promise', async () => {
    const { client } = harness(['broken-body']);

    const result = await client.workflow();

    expect(result).toEqual({ ok: false, error: { kind: 'network' } });
  });

  test.concurrent('timestamps must be ISO date-times', async () => {
    const { client } = harness([{ status: 200, body: { ...ME, createdAt: 'not-a-date' } }]);

    const result = await client.me();

    expect(result).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('the board loads every page of tickets, not only the first 200', async () => {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => ticketBody({ id: `t${from + index}`, key: `DESK-${from + index}` }));
    const workflow = { statuses: [], transitions: [], revision: 'rev-1' };
    const { client, calls } = harness([
      { status: 200, body: workflow },
      { status: 200, body: { tickets: page(1, 200), total: 230, limit: 200, offset: 0 } },
      { status: 200, body: { tickets: page(201, 30), total: 230, limit: 200, offset: 200 } },
    ]);

    const result = await loadBoard(client);

    if (!result.ok) throw new Error('expected ok');
    expect(result.data.tickets).toHaveLength(230);
    expect(result.data.tickets.at(-1)?.key).toBe('DESK-230');
    expect(calls.map((call) => call.path)).toEqual([
      '/api/workflow',
      '/api/tickets?limit=200&sort=updated&direction=desc&boardVisibility=column&view=board&offset=0',
      '/api/tickets?limit=200&sort=updated&direction=desc&boardVisibility=column&view=board&offset=200',
    ]);
  });

  const SERVER_ENVIRONMENT = {
    id: 'env-1',
    project: 'SHOP',
    key: 'staging',
    name: 'Staging',
    position: 1,
    versionUrl: 'https://staging.example.com/api/config',
    versionField: 'appVersion',
    repo: 'acme/shop',
    isClosing: false,
    statusKey: 'ready-on-staging',
    graceMs: 600_000,
    pollIntervalMs: 300_000,
    enabled: true,
    lastPolledAt: '2026-11-25T10:00:00Z',
    lastPollError: null,
    lastVersion: '1.116.0',
  };

  const ENVIRONMENT_INPUT = {
    key: 'staging',
    name: 'Staging',
    versionUrl: null,
    versionField: 'appVersion',
    repo: 'acme/shop',
    isClosing: false,
    statusKey: 'ready-on-staging',
    graceMs: 600_000,
    pollIntervalMs: 300_000,
    enabled: false,
  };

  test.concurrent('release environments are read from /api/release-environments with their poll health', async () => {
    const { client, calls } = harness([
      {
        status: 200,
        body: {
          environments: [SERVER_ENVIRONMENT, { ...SERVER_ENVIRONMENT, id: 'env-2', key: 'dev', versionUrl: null }],
        },
      },
    ]);

    const result = await client.getReleaseEnvironments();

    expect(calls[0]).toMatchObject({ path: '/api/release-environments', method: 'GET' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.data.map((entry) => [entry.key, entry.versionUrl ?? null, entry.lastVersion ?? null])).toEqual([
      ['staging', 'https://staging.example.com/api/config', '1.116.0'],
      ['dev', null, '1.116.0'],
    ]);
  });

  test.concurrent('a release environment with null health fields and a missing url still parses', async () => {
    const { client } = harness([
      {
        status: 200,
        body: {
          environments: [
            {
              ...SERVER_ENVIRONMENT,
              versionUrl: null,
              lastPolledAt: null,
              lastVersion: null,
              lastPollError: 'timeout',
            },
          ],
        },
      },
    ]);

    const result = await client.getReleaseEnvironments();

    if (!result.ok) throw new Error('expected ok');
    expect(result.data[0]).toMatchObject({ lastPolledAt: null, lastVersion: null, lastPollError: 'timeout' });
  });

  test.concurrent('a release environment answer that breaks the schema is invalid_response', async () => {
    const { client } = harness([{ status: 200, body: { environments: [{ ...SERVER_ENVIRONMENT, graceMs: 'ten' }] } }]);

    expect(await client.getReleaseEnvironments()).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('the environments of one project are read with the revision of the project', async () => {
    const { client, calls } = harness([{ status: 200, body: { revision: 4, environments: [SERVER_ENVIRONMENT] } }]);

    const result = await client.projectEnvironments('SHOP');

    expect(calls[0]).toMatchObject({ path: '/api/projects/SHOP/environments', method: 'GET' });
    expect(result).toEqual({ ok: true, data: { revision: 4, environments: [SERVER_ENVIRONMENT] } });
  });

  test.concurrent('reading one environment now POSTs to its read-now and answers it as read', async () => {
    const { client, calls } = harness([
      { status: 200, body: { environment: SERVER_ENVIRONMENT } },
      { status: 409, body: { error: 'read_in_progress' } },
    ]);

    const read = await client.readEnvironment('SHOP', 'staging');
    const busy = await client.readEnvironment('SHOP', 'staging');

    expect(calls[0]).toMatchObject({ path: '/api/projects/SHOP/environments/staging/read-now', method: 'POST' });
    expect(read).toEqual({ ok: true, data: SERVER_ENVIRONMENT });
    expect(busy).toMatchObject({ ok: false, error: { code: 'read_in_progress' } });
  });

  test.concurrent('the move preview is read page by page, with what happens to each ticket', async () => {
    const row = {
      key: 'SHOP-7',
      title: 'Total is cut off',
      from: 'SHOP',
      status: { key: 'fix-merged', name: 'Fix merged' },
      assignees: [{ id: 'u1', handle: 'dana', githubLogin: null }],
      outcome: 'closes',
      to: { key: 'closed', name: 'Closed' },
      cleaned: false,
      chosenBy: null,
    };
    const none = { count: 0, tickets: [] };
    const preview = {
      project: { key: 'KIOSK', name: 'Kiosk' },
      includeFinished: false,
      count: 1,
      from: [{ key: 'SHOP', name: 'Online shop', count: 1 }],
      tickets: [{ key: 'SHOP-7', title: 'Total is cut off', from: 'SHOP' }],
      statusChanges: none,
      closes: { count: 1, tickets: ['SHOP-7'] },
      finished: none,
      skipped: none,
      stricter: false,
      digest: 'digest',
      rows: { offset: 200, limit: 200, total: 201, tickets: [row] },
    };
    const { client, calls } = harness([
      { status: 200, body: { preview } },
      { status: 200, body: { preview } },
    ]);

    await client.movePreview('KIOSK', false);
    const page = await client.movePreview('KIOSK', true, { offset: 200, limit: 200 });

    expect(calls.map((call) => call.path)).toEqual([
      '/api/projects/KIOSK/move-matching?includeFinished=false',
      '/api/projects/KIOSK/move-matching?includeFinished=true&offset=200&limit=200',
    ]);
    expect(page).toEqual({ ok: true, data: preview });
  });

  test.concurrent('saving the environments of a project PUTs the revision and the whole ordered list', async () => {
    const { client, calls } = harness([{ status: 200, body: { revision: 5, environments: [SERVER_ENVIRONMENT] } }]);

    const result = await client.putProjectEnvironments('SHOP', { revision: 4, environments: [ENVIRONMENT_INPUT] });

    expect(calls[0]).toMatchObject({ path: '/api/projects/SHOP/environments', method: 'PUT' });
    expect(calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(calls[0]?.body).toEqual({ revision: 4, environments: [ENVIRONMENT_INPUT] });
    expect(result).toEqual({ ok: true, data: { revision: 5, environments: [SERVER_ENVIRONMENT] } });
  });

  test.concurrent('a status in use keeps the names of its environment and project', async () => {
    const uses = [
      {
        status: 'ready-on-dev',
        project: 'SHOP',
        environment: 'dev',
        projectName: 'Online shop',
        environmentName: 'Dev',
      },
    ];
    const { client } = harness([{ status: 409, body: { error: 'status_in_use', uses } }]);

    const refused = await client.deleteWorkflowStatus('ready-on-dev', { moveTo: null, revision: 'rev-1' });

    expect(refused.ok === false && refused.error.kind === 'request_failed' && refused.error.detail?.uses).toEqual(uses);
  });

  test.concurrent('a switched rule of the whole desk is answered without a project', async () => {
    const rule = {
      id: 'rule-desk',
      field: 'operation',
      pattern: 'GET /health*',
      reason: 'Checks of the load balancer',
      enabled: false,
      droppedCount: 3,
      lastDroppedAt: '2026-11-25T09:00:00Z',
    };
    const { client } = harness([{ status: 200, body: { rule } }]);

    const result = await client.setIgnoreRuleEnabled('SHOP', 'rule-desk', false);

    expect(result).toEqual({ ok: true, data: rule });
  });

  test.concurrent('a refused environment save keeps the server reason and the environments in use', async () => {
    const uses = [{ status: 'ready-on-dev', project: 'SHOP', environment: 'dev' }];
    const conflicts = [{ value: 'acme/shop', key: 'dev' }];
    const { client } = harness([
      { status: 400, body: { error: 'invalid_release_environments', reason: 'closing_count' } },
      { status: 409, body: { error: 'environment_in_use', keys: ['staging'] } },
      { status: 400, body: { error: 'repo_not_in_project', repos: ['acme/kiosk'] } },
      { status: 409, body: { error: 'status_in_use', uses } },
      { status: 409, body: { error: 'repo_in_use', conflicts } },
    ]);
    const save = () => client.putProjectEnvironments('SHOP', { revision: 1, environments: [ENVIRONMENT_INPUT] });

    const invalid = await save();
    const inUse = await save();
    const foreignRepo = await save();
    const statusInUse = await client.deleteWorkflowStatus('ready-on-dev', { moveTo: null, revision: 'rev-1' });
    const repoInUse = await client.updateProject('SHOP', { revision: 1, repos: [] });

    expect(foreignRepo).toMatchObject({ ok: false, error: { detail: { repos: ['acme/kiosk'] } } });
    expect(statusInUse).toMatchObject({ ok: false, error: { code: 'status_in_use', detail: { uses } } });
    expect(repoInUse).toMatchObject({
      ok: false,
      error: { code: 'repo_in_use', detail: { projectConflicts: conflicts } },
    });

    expect(invalid).toEqual({
      ok: false,
      error: {
        kind: 'request_failed',
        status: 400,
        code: 'invalid_release_environments',
        detail: { reason: 'closing_count' },
      },
    });
    expect(inUse).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 409, code: 'environment_in_use', detail: { keys: ['staging'] } },
    });
  });

  test.concurrent(
    'a body the schema rejected lists the failing fields; malformed details are dropped, not fatal',
    async () => {
      const { client } = harness([
        {
          status: 400,
          body: {
            error: 'invalid_request',
            issues: [
              { path: ['environments', '2', 'graceMs'], code: 'invalid_type' },
              { path: ['environments', '0', 'key'], code: 'too_big' },
            ],
          },
        },
        { status: 400, body: { error: 'invalid_workflow', reason: { nested: true }, keys: 'staging' } },
      ]);

      const rejected = await client.putProjectEnvironments('SHOP', { revision: 1, environments: [] });
      const odd = await client.putProjectEnvironments('SHOP', { revision: 1, environments: [] });

      expect(rejected).toEqual({
        ok: false,
        error: {
          kind: 'request_failed',
          status: 400,
          code: 'invalid_request',
          detail: {
            fields: ['environments.2.graceMs', 'environments.0.key'],
            codes: { 'environments.0.key': 'too_big', 'environments.2.graceMs': 'invalid_type' },
          },
        },
      });
      expect(odd).toEqual({ ok: false, error: { kind: 'request_failed', status: 400, code: 'invalid_workflow' } });
    },
  );

  const LIFECYCLE_BODY = {
    configured: true,
    fixes: [
      {
        repo: 'acme/shop',
        prNumber: 123,
        url: 'https://github.com/acme/shop/pull/123',
        source: 'close_commit',
        mergedAt: '2026-11-25T08:00:00Z',
        backportOfPrNumber: null,
        covers: [],
        required: true,
        excluded: null,
        supersededAt: null,
      },
      {
        repo: 'acme/shop',
        prNumber: 130,
        url: 'https://github.com/acme/shop/pull/130',
        source: 'backport',
        mergedAt: null,
        backportOfPrNumber: 123,
        covers: [123, 124],
        required: false,
        excluded: { at: '2026-11-25T11:30:00Z', reason: 'duplicate of #123', bySystem: false },
        supersededAt: '2026-11-25T11:00:00Z',
      },
    ],
    environments: [
      {
        key: 'staging',
        name: 'Staging',
        position: 1,
        isClosing: false,
        enabled: true,
        runningVersion: '1.116.1',
        fixed: { version: '1.116.1', deployedAt: '2026-11-25T10:00:00Z', prNumber: 123 },
        coverage: { covered: 2, total: 2 },
        lastSeenAt: null,
      },
      {
        key: 'production',
        name: 'Production',
        position: 2,
        isClosing: true,
        enabled: false,
        runningVersion: null,
        fixed: null,
        lapsed: { version: '1.117.0', deployedAt: '2026-11-25T08:30:00Z', prNumber: 123 },
        coverage: { covered: 1, total: 2 },
        lastSeenAt: '2026-11-25T09:00:00Z',
      },
    ],
  };

  test.concurrent('a ticket lifecycle is read from the ticket path with the key encoded', async () => {
    const { client, calls } = harness([{ status: 200, body: { lifecycle: LIFECYCLE_BODY } }]);

    const result = await client.getTicketLifecycle('DESK-1/../x');

    expect(calls[0]).toMatchObject({ path: '/api/tickets/DESK-1%2F..%2Fx/lifecycle', method: 'GET' });
    expect(result).toEqual({ ok: true, data: LIFECYCLE_BODY });
  });

  test.concurrent(
    'an answer from a server older than the fix sets still parses, and a linked pull request source is known',
    async () => {
      const older = {
        configured: true,
        fixes: [
          {
            repo: 'acme/shop',
            prNumber: 123,
            url: 'https://github.com/acme/shop/pull/123',
            source: 'pr_link',
            mergedAt: null,
            backportOfPrNumber: null,
            supersededAt: null,
          },
        ],
        environments: [
          {
            key: 'dev',
            name: 'Dev',
            position: 0,
            isClosing: false,
            enabled: true,
            runningVersion: null,
            fixed: null,
            lastSeenAt: null,
          },
        ],
      };
      const { client } = harness([{ status: 200, body: { lifecycle: older } }]);

      expect(await client.getTicketLifecycle('DESK-1')).toEqual({ ok: true, data: older });
    },
  );

  test.concurrent('an unconfigured lifecycle with nothing in it still parses', async () => {
    const { client } = harness([
      { status: 200, body: { lifecycle: { configured: false, fixes: [], environments: [] } } },
    ]);

    expect(await client.getTicketLifecycle('DESK-1')).toEqual({
      ok: true,
      data: { configured: false, fixes: [], environments: [] },
    });
  });

  test.concurrent('a lifecycle with a fix source this page does not know is invalid_response', async () => {
    const [first, second] = LIFECYCLE_BODY.fixes;
    const { client } = harness([
      { status: 200, body: { lifecycle: { ...LIFECYCLE_BODY, fixes: [{ ...first, source: 'telepathy' }, second] } } },
      { status: 200, body: { lifecycle: { ...LIFECYCLE_BODY, configured: 'yes' } } },
    ]);

    expect(await client.getTicketLifecycle('DESK-1')).toEqual({ ok: false, error: { kind: 'invalid_response' } });
    expect(await client.getTicketLifecycle('DESK-1')).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('an unknown ticket is a 404 request_failed and a 401 still signs out', async () => {
    const { client, unauthorized } = harness([
      { status: 404, body: { error: 'ticket_not_found' } },
      { status: 401, body: { error: 'unauthenticated' } },
    ]);

    expect(await client.getTicketLifecycle('DESK-404')).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 404, code: 'ticket_not_found' },
    });
    expect(await client.getTicketLifecycle('DESK-1')).toEqual({ ok: false, error: { kind: 'unauthorized' } });
    expect(unauthorized()).toBe(1);
  });

  test.concurrent('board tickets carry the per-environment summary, or null, or nothing at all', async () => {
    const summary = { environments: [{ key: 'dev', name: 'Dev', fixed: true }] };
    const { client } = harness([
      {
        status: 200,
        body: {
          tickets: [
            ticketBody({ id: 't1', key: 'DESK-1', lifecycle: summary }),
            ticketBody({ id: 't2', key: 'DESK-2', lifecycle: null }),
            ticketBody({ id: 't3', key: 'DESK-3' }),
          ],
          total: 3,
          limit: 200,
          offset: 0,
        },
      },
      {
        status: 200,
        body: {
          tickets: [ticketBody({ lifecycle: { environments: [{ key: 'dev', name: 'Dev', fixed: 'yes' }] } })],
          total: 1,
          limit: 200,
          offset: 0,
        },
      },
    ]);

    const result = await client.listTickets(0);
    const broken = await client.listTickets(0);

    if (!result.ok) throw new Error('expected ok');
    expect(result.data.tickets.map((entry) => entry.lifecycle ?? null)).toEqual([summary, null, null]);
    expect(broken).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('a move and a patch answer carry the per-environment summary, or null, or nothing', async () => {
    const summary = { environments: [{ key: 'dev', name: 'Dev', fixed: true }] };
    const { client } = harness([
      { status: 200, body: { ticket: ticketBody({ lifecycle: summary }), forced: false, unchanged: false } },
      { status: 200, body: { ticket: ticketBody({ lifecycle: null }), forced: true, unchanged: false } },
      { status: 200, body: { ticket: ticketBody(), changed: [] } },
      { status: 200, body: { ticket: ticketBody({ lifecycle: summary }), changed: ['title'] } },
      {
        status: 200,
        body: {
          ticket: ticketBody({ lifecycle: { environments: [{ key: 'dev', name: 'Dev', fixed: 'yes' }] } }),
          forced: false,
          unchanged: false,
        },
      },
    ]);

    const withSummary = await client.moveTicket('DESK-1', { status: 'fix-merged', force: false });
    const cleared = await client.moveTicket('DESK-1', { status: 'in-progress', force: true });
    const absent = await client.updateTicket('DESK-1', { title: 'Same' });
    const patched = await client.updateTicket('DESK-1', { title: 'New' });
    const broken = await client.moveTicket('DESK-1', { status: 'fix-merged', force: false });

    if (!withSummary.ok || !cleared.ok || !absent.ok || !patched.ok) throw new Error('expected ok');
    expect(withSummary.data.ticket.lifecycle).toEqual(summary);
    expect(cleared.data.ticket.lifecycle).toBeNull();
    expect(absent.data.lifecycle).toBeUndefined();
    expect(patched.data.lifecycle).toEqual(summary);
    expect(broken).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('history reads every page so the newest entries are never cut off', async () => {
    const entry = (index: number) => ({
      id: `h${index}`,
      field: 'title',
      from: null,
      to: `t${index}`,
      via: 'ui',
      forced: false,
      actor: { kind: 'user', userId: 'u1', handle: 'alice' },
      createdAt: '2026-11-13T08:00:00.000Z',
    });
    const { client, calls } = harness([
      { status: 200, body: { history: Array.from({ length: 500 }, (_, index) => entry(index)) } },
      { status: 200, body: { history: [entry(500), entry(501)] } },
    ]);

    const result = await client.history('DESK-1');

    if (!result.ok) throw new Error('expected ok');
    expect(result.data).toHaveLength(502);
    expect(result.data.at(-1)?.id).toBe('h501');
    expect(calls.map((call) => call.path)).toEqual([
      '/api/tickets/DESK-1/history?limit=500&offset=0',
      '/api/tickets/DESK-1/history?limit=500&offset=500',
    ]);
  });
});

describe('desk web api client: pull request evidence', () => {
  test.concurrent(
    'board tickets carry the evidence of their newest open pull request, or null, or nothing',
    async () => {
      const { client } = harness([
        {
          status: 200,
          body: {
            tickets: [
              ticketBody({ id: 't1', key: 'DESK-1', pullRequest: PULL_BODY }),
              ticketBody({ id: 't2', key: 'DESK-2', pullRequest: null }),
              ticketBody({ id: 't3', key: 'DESK-3' }),
            ],
            total: 3,
            limit: 200,
            offset: 0,
          },
        },
      ]);

      const result = await client.listTickets(0);

      if (!result.ok) throw new Error('expected ok');
      expect(result.data.tickets.map((entry) => entry.pullRequest)).toEqual([PULL_BODY, null, undefined]);
    },
  );

  test.concurrent(
    'a ticket detail carries the evidence on each pull request link and a null one elsewhere',
    async () => {
      const link = (id: string, kind: string, evidence?: unknown) => ({
        id,
        kind,
        url: 'https://github.com/acme/shop/pull/12',
        number: 12,
        state: 'open',
        createdAt: '2026-11-13T08:00:00.000Z',
        ...(evidence === undefined ? {} : { evidence }),
      });
      const { client } = harness([
        {
          status: 200,
          body: {
            ticket: {
              ...ticketBody(),
              comments: [],
              history: [],
              links: [link('l1', 'pr', PULL_BODY), link('l2', 'pr', null), link('l3', 'issue')],
            },
          },
        },
      ]);

      const result = await client.getTicket('DESK-1');

      if (!result.ok) throw new Error('expected ok');
      expect(result.data.links.map((entry) => entry.evidence)).toEqual([PULL_BODY, null, undefined]);
    },
  );

  test.concurrent(
    'a verdict, a decision or a state this page does not know is invalid_response, not data',
    async () => {
      const { client } = harness([
        {
          status: 200,
          body: {
            tickets: [ticketBody({ pullRequest: { ...PULL_BODY, checks: { ...PULL_BODY.checks, verdict: 'green' } } })],
            total: 1,
            limit: 200,
            offset: 0,
          },
        },
        {
          status: 200,
          body: {
            tickets: [
              ticketBody({ pullRequest: { ...PULL_BODY, reviews: { ...PULL_BODY.reviews, decision: 'lgtm' } } }),
            ],
            total: 1,
            limit: 200,
            offset: 0,
          },
        },
        {
          status: 200,
          body: {
            tickets: [ticketBody({ pullRequest: { ...PULL_BODY, state: 'merged' } })],
            total: 1,
            limit: 200,
            offset: 0,
          },
        },
        {
          status: 200,
          body: {
            tickets: [
              ticketBody({ pullRequest: { ...PULL_BODY, checks: { ...PULL_BODY.checks, fetchedAt: 'yesterday' } } }),
            ],
            total: 1,
            limit: 200,
            offset: 0,
          },
        },
      ]);

      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect(await client.listTickets(0)).toEqual({ ok: false, error: { kind: 'invalid_response' } });
      }
    },
  );
});

describe('desk web api client: what a refusal carries', () => {
  test.concurrent('a detail of the wrong shape is left out instead of breaking the refusal', async () => {
    const { client } = harness([{ status: 409, body: { error: 'invalid_assignees', keys: 'all', revision: 7 } }]);

    expect(await client.changeAssignees('DESK-1', ['u-1'], [])).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 409, code: 'invalid_assignees' },
    });
  });
});

describe('desk web api client: personal tokens', () => {
  const ROW = {
    id: 'tok-1',
    userId: 'u1',
    name: 'laptop',
    prefix: 'dsk_a1b2',
    scopes: ['member'],
    errorSourceId: null,
    expiresAt: '2027-03-13T12:00:00.000Z',
    lastUsedAt: null,
    revokedAt: null,
    createdAt: '2026-12-13T12:00:00.000Z',
    createdBy: 'u1',
  };
  const PLAINTEXT = `dsk_${'a'.repeat(43)}`;

  test.concurrent('lists the tokens the desk answers with and drops fields it does not know', async () => {
    const used = { ...ROW, id: 'tok-2', lastUsedAt: '2026-12-14T08:00:00.000Z' };
    const { client, calls } = harness([{ status: 200, body: { tokens: [ROW, { ...used, tokenHash: 'never-sent' }] } }]);

    const result = await client.listTokens();

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([['GET', '/api/tokens', null]]);
    expect(calls[0]?.credentials).toBe('same-origin');
    expect(result).toEqual({ ok: true, data: [ROW, used] });
  });

  test.concurrent('a token without an expiry, or with an unreadable date, is an unreadable answer', async () => {
    const { client } = harness([
      { status: 200, body: { tokens: [{ ...ROW, expiresAt: undefined }] } },
      { status: 200, body: { tokens: [{ ...ROW, createdAt: 'yesterday' }] } },
    ]);

    expect(await client.listTokens()).toEqual({ ok: false, error: { kind: 'invalid_response' } });
    expect(await client.listTokens()).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent(
    'creating posts the name and lifetime, and member-only adds the scope, then reads the plaintext once',
    async () => {
      const { client, calls } = harness([
        { status: 201, body: { plaintext: PLAINTEXT, token: ROW } },
        { status: 201, body: { plaintext: PLAINTEXT, token: { ...ROW, scopes: ['member'] } } },
      ]);

      const plain = await client.createToken({ name: 'laptop', ttlDays: 90 });
      const scoped = await client.createToken({ name: 'ci', ttlDays: 30, scopes: ['member'] });

      expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
        ['POST', '/api/tokens', { name: 'laptop', ttlDays: 90 }],
        ['POST', '/api/tokens', { name: 'ci', ttlDays: 30, scopes: ['member'] }],
      ]);
      expect(calls[0]?.headers.get('content-type')).toBe('application/json');
      expect(calls[0]?.headers.has('authorization')).toBe(false);
      expect(plain).toEqual({ ok: true, data: { plaintext: PLAINTEXT, token: ROW } });
      expect(scoped.ok).toBe(true);
    },
  );

  test.concurrent('an answer without the plaintext is unreadable, not a token nobody can copy', async () => {
    const { client } = harness([{ status: 201, body: { token: ROW } }]);

    expect(await client.createToken({ name: 'laptop', ttlDays: 90 })).toEqual({
      ok: false,
      error: { kind: 'invalid_response' },
    });
  });

  test.concurrent('a refused create keeps its code, and an ended session calls the unauthorized handler', async () => {
    const { client, unauthorized } = harness([
      { status: 403, body: { error: 'session_required' } },
      { status: 403, body: { error: 'scope_exceeds_role' } },
      { status: 400, body: { error: 'invalid_request', issues: [{ path: ['ttlDays'], code: 'too_big' }] } },
      { status: 401, body: { error: 'unauthenticated' } },
    ]);

    const results = [
      await client.createToken({ name: 'laptop', ttlDays: 90 }),
      await client.createToken({ name: 'laptop', ttlDays: 90 }),
      await client.createToken({ name: 'laptop', ttlDays: 400 }),
      await client.createToken({ name: 'laptop', ttlDays: 90 }),
    ];

    expect(results[0]).toMatchObject({
      ok: false,
      error: { kind: 'request_failed', status: 403, code: 'session_required' },
    });
    expect(results[1]).toMatchObject({ ok: false, error: { code: 'scope_exceeds_role' } });
    expect(results[2]).toMatchObject({
      ok: false,
      error: { code: 'invalid_request', detail: { fields: ['ttlDays'] } },
    });
    expect(results[3]).toEqual({ ok: false, error: { kind: 'unauthorized' } });
    expect(unauthorized()).toBe(1);
  });

  test.concurrent('revoking deletes by the path-encoded id and reads the revoked token', async () => {
    const revoked = { ...ROW, revokedAt: '2026-12-14T09:00:00.000Z' };
    const { client, calls } = harness([
      { status: 200, body: { token: revoked } },
      { status: 404, body: { error: 'token_not_found' } },
    ]);

    const done = await client.revokeToken('tok-1');
    const missing = await client.revokeToken('tok/2');

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ['DELETE', '/api/tokens/tok-1', null],
      ['DELETE', '/api/tokens/tok%2F2', null],
    ]);
    expect(done).toEqual({ ok: true, data: revoked });
    expect(missing).toMatchObject({ ok: false, error: { status: 404, code: 'token_not_found' } });
  });
});

describe('desk web api client: signing in from an MCP client', () => {
  const TOKEN = `oar_${'A'.repeat(43)}`;
  const AUTHORIZATION = {
    client: { id: 'client-1', name: 'Claude Code' },
    redirectUri: 'http://127.0.0.1:53682/callback',
    redirect: { kind: 'loopback', host: '127.0.0.1' },
    expiresAt: '2026-12-13T12:10:00.000Z',
    resource: 'https://desk.example.com/mcp',
    user: { handle: 'alice', role: 'admin' },
  };
  const SIGN_IN_ROW = {
    id: 'tok-oauth',
    userId: 'u1',
    name: 'Claude Code',
    prefix: 'dsk_c3d4',
    scopes: ['member'],
    errorSourceId: null,
    oauthClient: { id: 'client-1', name: 'Claude Code' },
    expiresAt: '2027-03-13T12:00:00.000Z',
    lastUsedAt: null,
    revokedAt: null,
    createdAt: '2026-12-13T12:00:00.000Z',
    createdBy: 'u1',
  };

  test.concurrent('a token row says which client signed in, and a client without a name is unreadable', async () => {
    const { client } = harness([
      { status: 200, body: { tokens: [SIGN_IN_ROW, { ...SIGN_IN_ROW, id: 'tok-plain', oauthClient: null }] } },
      { status: 200, body: { tokens: [{ ...SIGN_IN_ROW, oauthClient: { id: 'client-1' } }] } },
    ]);

    const listed = await client.listTokens();
    const unreadable = await client.listTokens();

    expect(listed).toEqual({
      ok: true,
      data: [SIGN_IN_ROW, { ...SIGN_IN_ROW, id: 'tok-plain', oauthClient: null }],
    });
    expect(unreadable).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('a token row says when the sign-in began, when it ends at the latest and who ended it', async () => {
    const row = {
      ...SIGN_IN_ROW,
      signIn: {
        since: '2026-12-01T12:00:00.000Z',
        latestExpiresAt: '2027-03-01T12:00:00.000Z',
        project: 'SHOP',
        readOnly: true,
      },
      endedBy: 'desk',
    };
    const { client } = harness([{ status: 200, body: { tokens: [row] } }]);

    expect(await client.listTokens()).toEqual({ ok: true, data: [row] });
  });

  test.concurrent(
    'reading a request GETs it by its path-encoded token and keeps who, where and until when',
    async () => {
      const { client, calls } = harness([
        { status: 200, body: AUTHORIZATION },
        { status: 200, body: { ...AUTHORIZATION, user: { handle: 'alice' } } },
      ]);

      const read = await client.getOAuthAuthorization(TOKEN);
      const unreadable = await client.getOAuthAuthorization(TOKEN);

      expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
        ['GET', `/api/oauth/authorizations/${TOKEN}`, null],
        ['GET', `/api/oauth/authorizations/${TOKEN}`, null],
      ]);
      expect(calls[0]?.credentials).toBe('same-origin');
      expect(read).toEqual({ ok: true, data: AUTHORIZATION });
      expect(unreadable).toEqual({ ok: false, error: { kind: 'invalid_response' } });
    },
  );

  test.concurrent('a decision POSTs only the choice and reads where to send the browser', async () => {
    const redirectTo = 'http://127.0.0.1:53682/callback?code=oac_x&state=s&iss=https%3A%2F%2Fdesk';
    const { client, calls } = harness([
      { status: 200, body: { redirectTo } },
      { status: 200, body: { redirectTo: 'http://127.0.0.1:53682/callback?error=access_denied' } },
    ]);

    const approved = await client.decideOAuthAuthorization(TOKEN, 'approve');
    const denied = await client.decideOAuthAuthorization(TOKEN, 'deny');

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ['POST', `/api/oauth/authorizations/${TOKEN}/decision`, { decision: 'approve' }],
      ['POST', `/api/oauth/authorizations/${TOKEN}/decision`, { decision: 'deny' }],
    ]);
    expect(calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(approved).toEqual({ ok: true, data: { redirectTo } });
    expect(denied).toMatchObject({ ok: true });
  });

  test.concurrent(
    'the three refusals keep their codes, and an ended session calls the unauthorized handler',
    async () => {
      const { client, unauthorized } = harness([
        { status: 404, body: { error: 'authorization_not_found' } },
        { status: 410, body: { error: 'authorization_expired' } },
        { status: 409, body: { error: 'authorization_decided' } },
        { status: 401, body: { error: 'unauthenticated' } },
      ]);

      const results = [
        await client.getOAuthAuthorization(TOKEN),
        await client.getOAuthAuthorization(TOKEN),
        await client.decideOAuthAuthorization(TOKEN, 'approve'),
        await client.decideOAuthAuthorization(TOKEN, 'approve'),
      ];

      expect(results[0]).toMatchObject({ ok: false, error: { status: 404, code: 'authorization_not_found' } });
      expect(results[1]).toMatchObject({ ok: false, error: { status: 410, code: 'authorization_expired' } });
      expect(results[2]).toMatchObject({ ok: false, error: { status: 409, code: 'authorization_decided' } });
      expect(results[3]).toEqual({ ok: false, error: { kind: 'unauthorized' } });
      expect(unauthorized()).toBe(1);
    },
  );
});

const WORKFLOW_STATUS = { color: '#000000', isInitial: false, isTerminal: false, category: 'active', position: 0 };

function workflowBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    statuses: [{ ...WORKFLOW_STATUS, id: 's1', key: 'backlog', name: 'Backlog', isInitial: true }],
    transitions: [],
    revision: 'rev-1',
    ...overrides,
  };
}

const TRACKING_RULE = {
  position: 1,
  outcome: 'untracked',
  labels: ['no-release'],
  sources: [],
  types: ['task'],
  repos: [],
  note: null,
  summary: 'label no-release, type task',
};

describe('desk web api client: workflow editor, release tracking and the Released backfill', () => {
  test.concurrent(
    'the workflow parser keeps role, board visibility and revision, and reads a status without them',
    async () => {
      const { client, warnings } = harness([
        {
          status: 200,
          body: workflowBody({
            statuses: [
              {
                ...WORKFLOW_STATUS,
                id: 's1',
                key: 'fix-merged',
                name: 'Fix merged',
                lifecycleRole: 'fix_merged',
                boardVisibility: 'column',
              },
              {
                ...WORKFLOW_STATUS,
                id: 's2',
                key: 'ready-on-dev',
                name: 'Ready on dev',
                lifecycleRole: 'deployed',
              },
              {
                ...WORKFLOW_STATUS,
                id: 's3',
                key: 'released',
                name: 'Released',
                category: 'done',
                lifecycleRole: 'released',
                boardVisibility: 'archive',
              },
              { ...WORKFLOW_STATUS, id: 's4', key: 'legacy', name: 'Legacy' },
            ],
            revision: 'rev-7',
          }),
        },
      ]);

      const result = await client.workflow();

      if (!result.ok) throw new Error('expected ok');
      expect(result.data.revision).toBe('rev-7');
      expect(
        result.data.statuses.map((entry) => [entry.key, entry.lifecycleRole ?? null, entry.boardVisibility ?? null]),
      ).toEqual([
        ['fix-merged', 'fix_merged', 'column'],
        ['ready-on-dev', 'deployed', null],
        ['released', 'released', 'archive'],
        ['legacy', null, null],
      ]);
      expect(warnings).toEqual([]);
    },
  );

  test.concurrent(
    'a lifecycle role this page does not know reads as no role, is reported once and does not fail the workflow',
    async () => {
      const { client, warnings } = harness([
        {
          status: 200,
          body: workflowBody({
            statuses: [
              { ...WORKFLOW_STATUS, id: 's1', key: 'a', name: 'A', lifecycleRole: 'quantum' },
              { ...WORKFLOW_STATUS, id: 's2', key: 'b', name: 'B', lifecycleRole: null },
              { ...WORKFLOW_STATUS, id: 's3', key: 'c', name: 'C' },
            ],
          }),
        },
      ]);

      const result = await client.workflow();

      if (!result.ok) throw new Error('expected ok');
      expect(result.data.statuses.map((entry) => entry.lifecycleRole ?? null)).toEqual([null, null, null]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"quantum"');
    },
  );

  test.concurrent('a workflow without a usable revision is not readable', async () => {
    const { revision: _dropped, ...withoutRevision } = workflowBody();
    const { client } = harness([
      { status: 200, body: withoutRevision },
      { status: 200, body: workflowBody({ revision: '' }) },
    ]);

    expect(await client.workflow()).toEqual({ ok: false, error: { kind: 'invalid_response' } });
    expect(await client.workflow()).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent(
    'saving the workflow PUTs the revision, the statuses and the moves and parses the answer',
    async () => {
      const request = {
        revision: 'rev-1',
        statuses: [
          {
            key: 'ready-on-dev',
            name: 'Ready on dev',
            category: 'active' as const,
            color: '#a855f7',
            isInitial: true,
            isTerminal: false,
            lifecycleRole: 'deployed' as const,
            boardVisibility: 'column' as const,
          },
        ],
        transitions: [{ from: 'ready-on-dev', to: 'closed', name: null }],
      };
      const { client, calls } = harness([
        {
          status: 200,
          body: workflowBody({
            revision: 'rev-2',
            statuses: [
              {
                ...WORKFLOW_STATUS,
                id: 's1',
                key: 'ready-on-dev',
                name: 'Ready on dev',
                lifecycleRole: 'deployed',
              },
            ],
            transitions: [{ id: 't1', from: 'ready-on-dev', to: 'closed', name: 'Close' }],
          }),
        },
      ]);

      const result = await client.putWorkflow(request);

      expect(calls[0]).toMatchObject({ path: '/api/workflow', method: 'PUT' });
      expect(calls[0]?.body).toEqual(request);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data.revision).toBe('rev-2');
      expect(result.data.statuses[0]).toMatchObject({ key: 'ready-on-dev', lifecycleRole: 'deployed' });
    },
  );

  test.concurrent(
    'a stale save keeps the current workflow of the 409, the other refusals keep reason and keys, a 401 signs out',
    async () => {
      const { client, unauthorized } = harness([
        { status: 409, body: { error: 'workflow_changed', workflow: workflowBody({ revision: 'rev-9' }) } },
        { status: 409, body: { error: 'workflow_changed', workflow: { nope: true } } },
        { status: 400, body: { error: 'invalid_workflow', reason: 'released_must_archive', keys: ['released'] } },
        { status: 409, body: { error: 'role_on_occupied_status', keys: ['ready'] } },
        { status: 401, body: { error: 'unauthenticated' } },
      ]);
      const save = { revision: 'rev-1', statuses: [], transitions: [] };

      const results = [
        await client.putWorkflow(save),
        await client.putWorkflow(save),
        await client.putWorkflow(save),
        await client.putWorkflow(save),
        await client.putWorkflow(save),
      ];

      const [stale, malformed, invalid, occupied, ended] = results.map((result) => (result.ok ? null : result.error));
      expect(stale).toMatchObject({ kind: 'request_failed', status: 409, code: 'workflow_changed' });
      expect(stale?.kind === 'request_failed' ? stale.detail?.workflow?.revision : null).toBe('rev-9');
      expect(malformed).toEqual({ kind: 'request_failed', status: 409, code: 'workflow_changed' });
      expect(invalid).toEqual({
        kind: 'request_failed',
        status: 400,
        code: 'invalid_workflow',
        detail: { reason: 'released_must_archive', keys: ['released'] },
      });
      expect(occupied).toEqual({
        kind: 'request_failed',
        status: 409,
        code: 'role_on_occupied_status',
        detail: { keys: ['ready'] },
      });
      expect(ended).toEqual({ kind: 'unauthorized' });
      expect(unauthorized()).toBe(1);
    },
  );

  test.concurrent(
    'deleting a status sends the revision and the target, and answers what moved and the workflow',
    async () => {
      const { client, calls } = harness([
        { status: 200, body: { deleted: 'qa', moved: 3, workflow: workflowBody({ revision: 'rev-3' }) } },
        { status: 200, body: { deleted: 'qb', moved: 0, workflow: workflowBody({ revision: 'rev-4' }) } },
        { status: 409, body: { error: 'move_target_required', ticketCount: 4 } },
      ]);

      const moved = await client.deleteWorkflowStatus('qa', { moveTo: 'working', revision: 'rev-2' });
      const empty = await client.deleteWorkflowStatus('qb', { moveTo: null, revision: 'rev-3' });
      const refused = await client.deleteWorkflowStatus('qc', { moveTo: null, revision: 'rev-4' });

      expect(calls.map((call) => [call.method, call.path])).toEqual([
        ['DELETE', '/api/workflow/statuses/qa?revision=rev-2&moveTo=working'],
        ['DELETE', '/api/workflow/statuses/qb?revision=rev-3'],
        ['DELETE', '/api/workflow/statuses/qc?revision=rev-4'],
      ]);
      if (!moved.ok || !empty.ok) throw new Error('expected ok');
      expect([moved.data.deleted, moved.data.moved, moved.data.workflow.revision]).toEqual(['qa', 3, 'rev-3']);
      expect([empty.data.deleted, empty.data.moved]).toEqual(['qb', 0]);
      expect(refused).toEqual({
        ok: false,
        error: { kind: 'request_failed', status: 409, code: 'move_target_required', detail: { ticketCount: 4 } },
      });
    },
  );

  test.concurrent('counting the tickets of a status reads the total of a one-ticket page', async () => {
    const { client, calls } = harness([
      { status: 200, body: { tickets: [ticketBody()], total: 7, limit: 1, offset: 0 } },
      { status: 404, body: { error: 'not_found' } },
    ]);

    const counted = await client.countTickets('on-dev');
    const refused = await client.countTickets('gone');

    expect(calls.map((call) => call.path)).toEqual([
      '/api/tickets?status=on-dev&limit=1',
      '/api/tickets?status=gone&limit=1',
    ]);
    expect(counted).toEqual({ ok: true, data: 7 });
    expect(refused).toEqual({ ok: false, error: { kind: 'request_failed', status: 404, code: 'not_found' } });
  });

  test.concurrent('the workflow names its deleted statuses, the untracked tickets come page by page', async () => {
    const { client, calls } = harness([
      { status: 200, body: workflowBody({ deleted: [{ key: 'qa', name: 'QA' }] }) },
      { status: 200, body: workflowBody() },
      { status: 200, body: { tickets: [ticketBody()], total: 201, limit: 200, offset: 200 } },
    ]);

    const named = await client.workflow();
    const unnamed = await client.workflow();
    const untracked = await client.listUntracked(200);

    if (!named.ok || !unnamed.ok || !untracked.ok) throw new Error('expected ok');
    expect(named.data.deleted).toEqual([{ key: 'qa', name: 'QA' }]);
    expect(unnamed.data.deleted).toBeUndefined();
    expect(untracked.data.total).toBe(201);
    expect(calls[2]?.path).toBe('/api/tickets?releaseTracked=false&limit=200&offset=200');
  });

  test.concurrent('counting the tickets of a project reads the total of a one-ticket page', async () => {
    const { client, calls } = harness([{ status: 200, body: { tickets: [], total: 0, limit: 1, offset: 0 } }]);

    const counted = await client.countProjectTickets('A&B');

    expect(calls.map((call) => call.path)).toEqual(['/api/tickets?project=A%26B&limit=1']);
    expect(counted).toEqual({ ok: true, data: 0 });
  });

  test.concurrent('the general work rules are read with where they come from', async () => {
    const rules = { source: 'General work rules of the desk', rules: ['Test first.'] };
    const { client, calls } = harness([{ status: 200, body: rules }]);

    const read = await client.workRules();

    expect(calls.map((call) => [call.method, call.path])).toEqual([['GET', '/api/projects/work-rules']]);
    expect(read).toEqual({ ok: true, data: rules });
  });

  test.concurrent('the overview of projects takes their environments, and stands without them', async () => {
    const project = {
      key: 'SHOP',
      name: 'Online shop',
      isDefault: true,
      agentEnabled: true,
      openTickets: 3,
      sources: [],
      repositories: 0,
      repoStates: [],
    };
    const environments = [
      {
        key: 'production',
        name: 'Production',
        closing: true,
        enabled: true,
        version: null,
        runningSince: null,
        pollError: 'network',
      },
    ];
    const { client } = harness([
      { status: 200, body: { githubApp: true, projects: [project] } },
      { status: 200, body: { githubApp: true, projects: [{ ...project, environments }] } },
    ]);

    const without = await client.projectOverview();
    const withThem = await client.projectOverview();

    expect(without).toEqual({ ok: true, data: { githubApp: true, projects: [project] } });
    expect(withThem).toEqual({ ok: true, data: { githubApp: true, projects: [{ ...project, environments }] } });
  });

  test.concurrent('the archive list asks for archive statuses with the filters and the page', async () => {
    const reply = { tickets: [ticketBody({ key: 'DESK-5' })], total: 120, limit: 50, offset: 50 };
    const { client, calls } = harness([
      { status: 200, body: reply },
      { status: 200, body: reply },
    ]);

    const plain = await client.listArchive({ text: null, source: null, project: null, limit: 50, offset: 50 });
    await client.listArchive({
      text: 'token refresh',
      source: 'github',
      project: 'kiosk',
      limit: 50,
      offset: 0,
    });

    expect(calls.map((call) => call.path)).toEqual([
      '/api/tickets?boardVisibility=archive&sort=updated&direction=desc&limit=50&offset=50',
      '/api/tickets?boardVisibility=archive&sort=updated&direction=desc&limit=50&offset=0&text=token+refresh&source=github&project=kiosk',
    ]);
    expect(plain.ok && plain.data.total).toBe(120);
  });

  test.concurrent('the closed tickets that stand on the board are asked for in one largest page', async () => {
    const reply = { tickets: [ticketBody({ key: 'DESK-5' })], total: 240, limit: 200, offset: 0 };
    const { client, calls } = harness([
      { status: 200, body: reply },
      { status: 200, body: reply },
    ]);

    const plain = await client.listClosedOnBoard({ source: null, project: null, limit: 200 });
    await client.listClosedOnBoard({ source: 'github', project: 'kiosk', limit: 200 });

    expect(calls.map((call) => call.path)).toEqual([
      '/api/tickets?closedOnBoard=true&sort=updated&direction=desc&limit=200',
      '/api/tickets?closedOnBoard=true&sort=updated&direction=desc&limit=200&source=github&project=kiosk',
    ]);
    expect(plain.ok && plain.data.total).toBe(240);
  });

  test.concurrent('the board search asks for the board view with the words, the filters and the page', async () => {
    const reply = { tickets: [ticketBody({ key: 'DESK-5' })], total: 201, limit: 200, offset: 200 };
    const { client, calls } = harness([
      { status: 200, body: reply },
      { status: 200, body: reply },
    ]);

    await client.searchBoard({
      text: 'nightly export',
      source: null,
      project: null,
      assignee: null,
      createdBy: null,
      label: null,
      severity: null,
      priority: null,
      environment: null,
      muted: false,
      offset: 0,
    });
    await client.searchBoard({
      text: 'token refresh',
      source: 'github',
      project: 'kiosk',
      assignee: 'me',
      createdBy: 'me',
      label: 'bug',
      severity: 'S2',
      priority: 'P1',
      environment: 'dev',
      muted: true,
      offset: 200,
    });

    expect(calls.map((call) => call.path)).toEqual([
      '/api/tickets?view=board&text=nightly+export&sort=updated&direction=desc&limit=200&offset=0',
      '/api/tickets?view=board&text=token+refresh&sort=updated&direction=desc&limit=200&offset=200&source=github&project=kiosk&assignee=me&createdBy=me&label=bug&severity=S2&priority=P1&environment=dev&muted=true',
    ]);
    expect(calls.map((call) => call.method)).toEqual(['GET', 'GET']);
  });

  test.concurrent('the board search reads how much of GitHub it covered; an older desk says nothing', async () => {
    const page = { tickets: [], total: 0, limit: 200, offset: 0 };
    const { client } = harness([
      { status: 200, body: { ...page, githubBodySearch: 'rate_limited' } },
      { status: 200, body: page },
      { status: 200, body: { ...page, githubBodySearch: 'everything' } },
      { status: 403, body: { error: 'forbidden' } },
    ]);
    const query = {
      text: 'nightly export',
      source: null,
      project: null,
      assignee: null,
      createdBy: null,
      label: null,
      severity: null,
      priority: null,
      environment: null,
      muted: false,
      offset: 0,
    };

    const limited = await client.searchBoard(query);
    const older = await client.searchBoard(query);
    const unknown = await client.searchBoard(query);
    const refused = await client.searchBoard(query);

    expect(limited.ok && limited.data.githubBodySearch).toBe('rate_limited');
    expect(older.ok && older.data.githubBodySearch).toBeUndefined();
    expect(unknown).toEqual({ ok: false, error: { kind: 'invalid_response' } });
    expect(refused).toEqual({ ok: false, error: { kind: 'request_failed', status: 403, code: 'forbidden' } });
  });

  test.concurrent(
    'a ticket carries its release tracking setting, verdict and author, and an older desk sends none',
    async () => {
      const tracked = ticketBody({
        key: 'DESK-1',
        releaseTracking: 'untracked',
        releaseTracked: { tracked: false, by: 'override', rulePosition: null, ruleSummary: null },
        releaseTrackingBy: { handle: 'alice', at: '2026-12-01T08:00:00.000Z' },
      });
      const byRule = ticketBody({
        key: 'DESK-2',
        releaseTracking: 'auto',
        releaseTracked: { tracked: false, by: 'rule', rulePosition: 1, ruleSummary: 'label no-release' },
        releaseTrackingBy: null,
      });
      const { client } = harness([
        {
          status: 200,
          body: { tickets: [tracked, byRule, ticketBody({ key: 'DESK-3' })], total: 3, limit: 200, offset: 0 },
        },
      ]);

      const result = await client.listTickets(0);

      if (!result.ok) throw new Error('expected ok');
      const [first, second, third] = result.data.tickets;
      expect(first).toMatchObject({
        releaseTracking: 'untracked',
        releaseTracked: { tracked: false, by: 'override' },
        releaseTrackingBy: { handle: 'alice' },
      });
      expect(second?.releaseTracked).toMatchObject({ by: 'rule', rulePosition: 1, ruleSummary: 'label no-release' });
      expect(third?.releaseTracking ?? null).toBeNull();
      expect(third?.releaseTracked ?? null).toBeNull();
    },
  );

  test.concurrent('a ticket setting this page does not know is not readable', async () => {
    const { client } = harness([
      {
        status: 200,
        body: { tickets: [ticketBody({ releaseTracking: 'sometimes' })], total: 1, limit: 200, offset: 0 },
      },
    ]);

    expect(await client.listTickets(0)).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('a ticket patch can set the release tracking and nothing else', async () => {
    const { client, calls } = harness([{ status: 200, body: { ticket: ticketBody({ releaseTracking: 'tracked' }) } }]);

    const result = await client.updateTicket('DESK-1', { releaseTracking: 'tracked' });

    expect(calls[0]).toMatchObject({ method: 'PATCH', path: '/api/tickets/DESK-1' });
    expect(calls[0]?.body).toEqual({ releaseTracking: 'tracked' });
    expect(result.ok && result.data.releaseTracking).toBe('tracked');
  });

  test.concurrent('a ticket patch can set the project by its key', async () => {
    const { client, calls } = harness([
      { status: 200, body: { ticket: ticketBody({ project: { key: 'kiosk', name: 'Kiosk app' } }) } },
      { status: 400, body: { error: 'unknown_project' } },
    ]);

    const result = await client.updateTicket('DESK-1', { project: 'kiosk' });
    const refused = await client.updateTicket('DESK-1', { project: 'gone' });

    expect(calls[0]).toMatchObject({ method: 'PATCH', path: '/api/tickets/DESK-1' });
    expect(calls[0]?.body).toEqual({ project: 'kiosk' });
    expect(result.ok && result.data.project).toEqual({ key: 'kiosk', name: 'Kiosk app' });
    expect(refused).toEqual({ ok: false, error: { kind: 'request_failed', status: 400, code: 'unknown_project' } });
  });

  test.concurrent('the release tracking rules are read with their revision and a summary', async () => {
    const { client, calls } = harness([
      { status: 200, body: { rules: [TRACKING_RULE], revision: 'r1' } },
      { status: 200, body: { rules: [{ ...TRACKING_RULE, outcome: 'maybe' }], revision: 'r1' } },
    ]);

    const read = await client.releaseTrackingRules();
    const unreadable = await client.releaseTrackingRules();

    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/release-tracking/rules' });
    expect(read.ok && [read.data.revision, read.data.rules[0]?.summary]).toEqual(['r1', 'label no-release, type task']);
    expect(unreadable).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent(
    'saving the rules PUTs the revision and the rules and reads what closed and what failed',
    async () => {
      const input = {
        outcome: 'untracked' as const,
        labels: ['no-release'],
        sources: ['github' as const],
        types: [],
        repos: [],
        note: null,
      };
      const { client, calls } = harness([
        {
          status: 200,
          body: {
            rules: [{ ...TRACKING_RULE, sources: ['github'], types: [] }],
            revision: 'r2',
            closed: [{ key: 'DESK-4', from: 'merged' }],
            failed: ['DESK-9'],
          },
        },
      ]);

      const result = await client.putReleaseTrackingRules({ revision: 'r1', rules: [input] });

      expect(calls[0]).toMatchObject({ method: 'PUT', path: '/api/release-tracking/rules' });
      expect(calls[0]?.body).toEqual({ revision: 'r1', rules: [input] });
      if (!result.ok) throw new Error('expected ok');
      expect([result.data.revision, result.data.closed, result.data.failed]).toEqual([
        'r2',
        [{ key: 'DESK-4', from: 'merged' }],
        ['DESK-9'],
      ]);
    },
  );

  test.concurrent(
    'a stale rules save keeps the current rules and revision of the 409, an invalid one keeps its reason',
    async () => {
      const { client, unauthorized } = harness([
        { status: 409, body: { error: 'rules_changed', rules: [TRACKING_RULE], revision: 'r5' } },
        { status: 400, body: { error: 'invalid_release_tracking_rules', reason: 'duplicate_rule' } },
        { status: 401, body: { error: 'unauthenticated' } },
      ]);
      const save = { revision: 'r1', rules: [] };

      const stale = await client.putReleaseTrackingRules(save);
      const invalid = await client.putReleaseTrackingRules(save);
      const ended = await client.putReleaseTrackingRules(save);

      expect(stale).toMatchObject({
        ok: false,
        error: { kind: 'request_failed', status: 409, code: 'rules_changed', detail: { revision: 'r5' } },
      });
      expect(!stale.ok && stale.error.kind === 'request_failed' ? stale.error.detail?.rules?.[0]?.position : null).toBe(
        1,
      );
      expect(invalid).toEqual({
        ok: false,
        error: {
          kind: 'request_failed',
          status: 400,
          code: 'invalid_release_tracking_rules',
          detail: { reason: 'duplicate_rule' },
        },
      });
      expect(ended).toEqual({ ok: false, error: { kind: 'unauthorized' } });
      expect(unauthorized()).toBe(1);
    },
  );

  test.concurrent('a preview of the rules asks what would close and saves nothing', async () => {
    const { client, calls } = harness([
      { status: 200, body: { count: 2, tickets: ['DESK-1', 'DESK-2'] } },
      { status: 409, body: { error: 'rules_changed', rules: [], revision: 'r9', changedBy: 'Farah Haddad' } },
    ]);

    const closing = await client.previewReleaseTrackingRules({ revision: 'r1', rules: [] });
    const stale = await client.previewReleaseTrackingRules({ revision: 'r1', rules: [] });

    expect(calls[0]).toMatchObject({ method: 'PUT', path: '/api/release-tracking/rules' });
    expect(calls[0]?.body).toEqual({ revision: 'r1', rules: [], preview: true });
    expect(closing).toEqual({ ok: true, data: { count: 2, tickets: ['DESK-1', 'DESK-2'] } });
    expect(stale).toMatchObject({ ok: false, error: { code: 'rules_changed', detail: { revision: 'r9' } } });
  });

  test.concurrent('a rules save that would close tickets sends the yes and reads what would close', async () => {
    const { client, calls } = harness([
      { status: 409, body: { error: 'closes_tickets', count: 12, tickets: ['DESK-1', 'DESK-2'] } },
      { status: 409, body: { error: 'closes_tickets', count: 1, tickets: ['DESK-3'] } },
    ]);

    const unasked = await client.putReleaseTrackingRules({ revision: 'r1', rules: [], closeTickets: false });
    await client.putReleaseTrackingRules({ revision: 'r1', rules: [], closeTickets: true });

    expect(calls.map((call) => call.body)).toEqual([
      { revision: 'r1', rules: [], closeTickets: false },
      { revision: 'r1', rules: [], closeTickets: true },
    ]);
    expect(unasked).toEqual({
      ok: false,
      error: {
        kind: 'request_failed',
        status: 409,
        code: 'closes_tickets',
        detail: { closing: { count: 12, tickets: ['DESK-1', 'DESK-2'] } },
      },
    });
  });
});

describe('desk web api client: attachments', () => {
  const ATTACHMENT = {
    id: 'a1',
    fileName: 'screenshot.png',
    contentType: 'image/png',
    sizeBytes: 68,
    uploadedBy: { userId: 'u1', handle: 'bob' },
    createdAt: '2026-12-14T10:00:00Z',
  };
  const LIMITS = { maxBytes: 10_485_760, perTicket: 20 };

  test.concurrent('lists the attachments of a ticket with the limits of the desk', async () => {
    const { client, calls } = harness([
      { status: 200, body: { attachments: [ATTACHMENT], limits: LIMITS, confirmationRequired: true } },
    ]);

    const result = await client.listAttachments('DESK-1');

    expect(calls.map((call) => [call.method, call.path])).toEqual([['GET', '/api/tickets/DESK-1/attachments']]);
    expect(result).toEqual({
      ok: true,
      data: { attachments: [ATTACHMENT], limits: LIMITS, confirmationRequired: true },
    });
  });

  test.concurrent(
    'uploads one file as multipart with the acknowledgement and leaves the boundary to the browser',
    async () => {
      const { client, calls } = harness([{ status: 201, body: { attachment: ATTACHMENT } }]);
      const file = new File([new Uint8Array([1, 2, 3])], 'screenshot.png', { type: 'image/png' });

      const result = await client.uploadAttachment('DESK-1', file, true);

      const [call] = calls;
      expect([call?.method, call?.path, call?.credentials]).toEqual([
        'POST',
        '/api/tickets/DESK-1/attachments',
        'same-origin',
      ]);
      expect(call?.headers.has('content-type')).toBe(false);
      expect([...(call?.form?.keys() ?? [])]).toEqual(['file', 'confirmNoPersonalData']);
      const sent = call?.form?.get('file');
      expect(sent instanceof File ? [sent.name, sent.size, sent.type] : null).toEqual([
        'screenshot.png',
        3,
        'image/png',
      ]);
      expect(call?.form?.get('confirmNoPersonalData')).toBe('true');
      expect(result).toEqual({ ok: true, data: ATTACHMENT });
    },
  );

  test.concurrent('an upload nobody was asked to confirm sends no acknowledgement', async () => {
    const { client, calls } = harness([{ status: 201, body: { attachment: ATTACHMENT } }]);
    const file = new File([new Uint8Array([1])], 'a.png', { type: 'image/png' });

    await client.uploadAttachment('DESK-1', file, false);

    expect([...(calls[0]?.form?.keys() ?? [])]).toEqual(['file']);
  });

  test.concurrent('removes an attachment and answers what was removed', async () => {
    const removed = { id: 'a1', contentType: 'image/png', sizeBytes: 68 };
    const { client, calls } = harness([{ status: 200, body: { removed } }]);

    const result = await client.removeAttachment('DESK-1', 'a1');

    expect(calls.map((call) => [call.method, call.path])).toEqual([['DELETE', '/api/tickets/DESK-1/attachments/a1']]);
    expect(result).toEqual({ ok: true, data: removed });
  });

  test.concurrent(
    'a refusal keeps its code, a switched off store is recognisable and an ended session signs out',
    async () => {
      const { client, unauthorized } = harness([
        { status: 413, body: { error: 'payload_too_large', maxBytes: 10_485_760 } },
        { status: 503, body: { error: 'attachments_disabled' } },
        { status: 401, body: { error: 'unauthenticated' } },
      ]);
      const file = new File([new Uint8Array([1])], 'a.png', { type: 'image/png' });

      const tooLarge = await client.uploadAttachment('DESK-1', file, true);
      const disabled = await client.listAttachments('DESK-1');
      const ended = await client.removeAttachment('DESK-1', 'a1');

      expect(tooLarge).toMatchObject({ ok: false, error: { status: 413, code: 'payload_too_large' } });
      expect(disabled).toMatchObject({ ok: false, error: { status: 503, code: 'attachments_disabled' } });
      expect(ended).toEqual({ ok: false, error: { kind: 'unauthorized' } });
      expect(unauthorized()).toBe(1);
    },
  );

  test.concurrent('a response without the limits is an invalid response, not a half list', async () => {
    const { client } = harness([{ status: 200, body: { attachments: [ATTACHMENT] } }]);

    expect(await client.listAttachments('DESK-1')).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('reads the bytes of a file for a preview and names a refusal by its code', async () => {
    const { client, calls, unauthorized } = harness([
      { status: 200, body: '# notes' },
      { status: 410, body: { error: 'attachment_missing' } },
      { status: 401 },
      'network-error',
    ]);

    const read = await client.readAttachment('DESK-1', 'a/1');
    const missing = await client.readAttachment('DESK-1', 'a1');
    const signedOut = await client.readAttachment('DESK-1', 'a1');
    const offline = await client.readAttachment('DESK-1', 'a1');

    expect(calls.map((call) => [call.method, call.path, call.credentials])).toEqual([
      ['GET', '/api/tickets/DESK-1/attachments/a%2F1', 'same-origin'],
      ['GET', '/api/tickets/DESK-1/attachments/a1', 'same-origin'],
      ['GET', '/api/tickets/DESK-1/attachments/a1', 'same-origin'],
      ['GET', '/api/tickets/DESK-1/attachments/a1', 'same-origin'],
    ]);
    expect(read).toEqual({ ok: true, data: new TextEncoder().encode('"# notes"') });
    expect(missing).toEqual({ ok: false, error: { kind: 'request_failed', status: 410, code: 'attachment_missing' } });
    expect(signedOut).toEqual({ ok: false, error: { kind: 'unauthorized' } });
    expect(unauthorized()).toBe(1);
    expect(offline).toEqual({ ok: false, error: { kind: 'network' } });
  });
});

describe('desk web api client: assignees', () => {
  const PEOPLE = [
    { id: 'u-alice', handle: 'alice', githubLogin: 'alice-gh' },
    { id: 'u-bob', handle: 'bob', githubLogin: null },
  ];

  const detail = (overrides: Record<string, unknown>) => ({
    status: 200,
    body: { ticket: { ...ticketBody(overrides), comments: [], history: [], links: [] } },
  });

  test.concurrent('a ticket carries its assignees, or none from a desk that sends none', async () => {
    const { client } = harness([detail({ assignees: PEOPLE }), detail({})]);

    const filled = await client.getTicket('DESK-1');
    const bare = await client.getTicket('DESK-1');

    expect(filled.ok && filled.data.assignees).toEqual([
      { id: 'u-alice', handle: 'alice', githubLogin: 'alice-gh' },
      { id: 'u-bob', handle: 'bob', githubLogin: null },
    ]);
    expect(bare.ok && bare.data.assignees).toEqual([]);
  });

  test.concurrent('a ticket from a desk that still sends the GitHub report reads without it', async () => {
    const report = {
      state: 'applied',
      issueNumber: 41,
      applied: ['u-alice'],
      refused: [],
      at: '2026-11-13T09:00:00.000Z',
    };
    const { client } = harness([detail({ assignees: PEOPLE, githubAssigneeReport: report })]);

    const read = await client.getTicket('DESK-1');

    expect(read.ok && Object.keys(read.data)).not.toContain('githubAssigneeReport');
  });

  test.concurrent('a refused change keeps the position and reason of each problem, never the entry', async () => {
    const problems = [{ reason: 'unknown', index: 1 }];
    const { client } = harness([{ status: 400, body: { error: 'assignee_invalid', problems } }]);

    expect(await client.changeAssignees('DESK-1', ['u-alice', 'u-gone'], [])).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 400, code: 'assignee_invalid', detail: { problems } },
    });
  });
});

describe('desk web api client: the author of a ticket', () => {
  const detail = (overrides: Record<string, unknown>) => ({
    status: 200,
    body: { ticket: { ...ticketBody(overrides), comments: [], history: [], links: [] } },
  });

  test.concurrent.each([
    [{ kind: 'user', userId: 'u-1', handle: 'alice', githubLogin: 'alice-gh' }],
    [{ kind: 'github', userId: null, handle: null, githubLogin: 'octocat' }],
    [{ kind: 'system', userId: null, handle: null, githubLogin: null }],
    [{ kind: 'agent', userId: null, handle: null, githubLogin: null }],
  ])('a ticket by %j is read with its author, on the page and in the list', async (author) => {
    const { client } = harness([
      detail({ author }),
      { status: 200, body: { tickets: [ticketBody({ author })], total: 1, limit: 50, offset: 0 } },
    ]);

    const read = await client.getTicket('DESK-1');
    const listed = await client.listTickets(0);

    expect(read.ok && read.data.author).toEqual(author);
    expect(listed.ok && listed.data.tickets[0]?.author).toEqual(author);
  });

  test.concurrent('a desk that sends no author, or only the kind, is still read', async () => {
    const { client } = harness([detail({}), detail({ author: { kind: 'github' } })]);

    const bare = await client.getTicket('DESK-1');
    const kindOnly = await client.getTicket('DESK-1');

    expect(bare.ok && bare.data.author).toBeUndefined();
    expect(kindOnly.ok && kindOnly.data.author).toEqual({ kind: 'github' });
  });

  test.concurrent('an author of a kind the web does not know is an unreadable answer', async () => {
    const { client } = harness([detail({ author: { kind: 'robot' } })]);

    expect(await client.getTicket('DESK-1')).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });
});

describe('desk web api client: projects', () => {
  const PROJECT: ProjectView = {
    key: 'KIOSK',
    name: 'Kiosk app',
    description: null,
    isDefault: true,
    repos: [{ repo: 'acme/kiosk', issues: 'all' }],
    areaLabels: ['printing'],
    issueLabels: [],
    workRules: null,
    privacy: 'healthcare-de',
    agentEnabled: true,
    agentDailyUsdCap: 1.5,
    revision: 3,
  };
  const CREATE: ProjectCreateRequest = {
    key: 'KIOSK',
    name: 'Kiosk app',
    description: null,
    isDefault: false,
    repos: ['acme/kiosk'],
    areaLabels: [],
    workRules: null,
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
  };

  test.concurrent('the projects are read, and an answer that is not a project list is unreadable', async () => {
    const { client, calls } = harness([
      { status: 200, body: { projects: [PROJECT] } },
      { status: 200, body: { projects: [{ ...PROJECT, key: '' }] } },
      { status: 200, body: { projects: [{ ...PROJECT, revision: undefined }] } },
    ]);

    const read = await client.projects();
    const emptyKey = await client.projects();
    const noRevision = await client.projects();

    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/projects' });
    expect(read.ok && read.data.projects).toEqual([PROJECT]);
    expect(emptyKey).toEqual({ ok: false, error: { kind: 'invalid_response' } });
    expect(noRevision).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });

  test.concurrent('create, change and remove are three requests, the last two with the revision', async () => {
    const { client, calls } = harness([
      { status: 201, body: { project: PROJECT } },
      { status: 200, body: { project: { ...PROJECT, name: 'Kiosk', revision: 4 } } },
      { status: 200, body: { removed: 'KIOSK' } },
    ]);

    const created = await client.createProject(CREATE);
    const changed = await client.updateProject('KIOSK', { revision: 3, name: 'Kiosk' });
    const removed = await client.removeProject('KIOSK', 4);

    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ['POST', '/api/projects', CREATE],
      ['PATCH', '/api/projects/KIOSK', { revision: 3, name: 'Kiosk' }],
      ['DELETE', '/api/projects/KIOSK?revision=4', null],
    ]);
    expect(created.ok && created.data).toEqual(PROJECT);
    expect(changed.ok && [changed.data.name, changed.data.revision]).toEqual(['Kiosk', 4]);
    expect(removed.ok && removed.data).toEqual({ removed: 'KIOSK' });
  });

  test.concurrent('the problems of an invalid project keep their field and code', async () => {
    const problems = [
      { field: 'name', code: 'invalid' },
      { field: 'key', code: 'invalid' },
    ];
    const { client } = harness([
      { status: 400, body: { error: 'invalid_project', problems } },
      { status: 400, body: { error: 'invalid_project', problems: [{ field: 3 }] } },
    ]);

    const invalid = await client.createProject(CREATE);
    const unreadable = await client.createProject(CREATE);

    expect(invalid).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 400, code: 'invalid_project', detail: { projectProblems: problems } },
    });
    expect(unreadable).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 400, code: 'invalid_project' },
    });
  });

  test.concurrent.for(['key_taken', 'name_taken', 'repo_issues_taken'])(
    '%s keeps what collides and the project that holds it',
    async (code, { expect }) => {
      const conflicts = [{ value: 'acme/shop', key: 'SHOP' }];
      const { client } = harness([
        { status: 409, body: { error: code, conflicts } },
        { status: 409, body: { error: code, conflicts: [{ value: 'acme/shop' }] } },
      ]);

      const held = await client.createProject(CREATE);
      const unreadable = await client.createProject(CREATE);

      expect(held).toEqual({
        ok: false,
        error: { kind: 'request_failed', status: 409, code, detail: { projectConflicts: conflicts } },
      });
      expect(unreadable).toEqual({ ok: false, error: { kind: 'request_failed', status: 409, code } });
    },
  );

  test.concurrent('a stale change keeps the current project, and a project in use the number of tickets', async () => {
    const { client } = harness([
      { status: 409, body: { error: 'project_changed', project: PROJECT } },
      { status: 409, body: { error: 'project_in_use', tickets: 12 } },
    ]);

    const stale = await client.updateProject('KIOSK', { revision: 2, name: 'Kiosk' });
    const inUse = await client.removeProject('KIOSK', 3);

    expect(stale).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 409, code: 'project_changed', detail: { currentProject: PROJECT } },
    });
    expect(inUse).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 409, code: 'project_in_use', detail: { projectTickets: 12 } },
    });
  });

  test.concurrent('an ended session on a save signs the person out, and a member is refused', async () => {
    const { client, unauthorized } = harness([
      { status: 401, body: { error: 'unauthenticated' } },
      { status: 403, body: { error: 'forbidden' } },
    ]);

    const ended = await client.createProject(CREATE);
    const refused = await client.createProject(CREATE);

    expect(ended).toEqual({ ok: false, error: { kind: 'unauthorized' } });
    expect(refused).toEqual({ ok: false, error: { kind: 'request_failed', status: 403, code: 'forbidden' } });
    expect(unauthorized()).toBe(1);
  });
});

describe('desk web api client: error sources', () => {
  const SOURCE = {
    key: 'shop-dev',
    project: 'SHOP',
    displayName: 'Shop dev',
    kind: 'victoria',
    environment: 'dev',
    services: ['shop-backend'],
    settings: { environmentTag: 'development', logsUrl: 'http://victoria.example.test' },
    enabled: true,
    revision: 1,
  } as const;
  const { key: _key, project: _project, revision: _revision, ...SETTINGS } = SOURCE;
  const settings = { ...SETTINGS, services: [...SETTINGS.services] };
  const KIND = {
    kind: 'victoria',
    label: 'VictoriaLogs and VictoriaTraces',
    pulls: true,
    heartbeat: false,
    sourceTokens: false,
    fields: [{ name: 'logsUrl', label: 'Logs address' }],
  };

  test.concurrent('list, create, change and test are four requests under the project', async () => {
    const report = {
      sources: [
        {
          source: 'logs',
          status: 'ok',
          read: 2,
          accepted: 2,
          ignored: 0,
          rejected: 0,
          failed: 0,
          truncated: false,
          error: null,
        },
      ],
    };
    const listed = { ...SOURCE, lastErrorAt: '2026-11-13T08:00:00Z', health: 'healthy' };
    const { client, calls } = harness([
      { status: 200, body: { errorSources: [listed], kinds: [KIND] } },
      { status: 201, body: { errorSource: SOURCE } },
      { status: 200, body: { errorSource: { ...SOURCE, enabled: false } } },
      { status: 200, body: { report } },
    ]);

    const read = await client.errorSources('SHOP');
    const created = await client.createErrorSource('SHOP', { key: 'shop-dev', ...settings });
    const changed = await client.updateErrorSource('SHOP', 'shop-dev', { ...settings, enabled: false, revision: 1 });
    const tested = await client.testErrorSource('SHOP', 'shop-dev');

    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ['GET', '/api/projects/SHOP/error-sources'],
      ['POST', '/api/projects/SHOP/error-sources'],
      ['PATCH', '/api/projects/SHOP/error-sources/shop-dev'],
      ['POST', '/api/projects/SHOP/error-sources/shop-dev/scan-now'],
    ]);
    expect(calls[1]?.body).toMatchObject({ key: 'shop-dev', environment: 'dev' });
    expect(calls[2]?.body).toMatchObject({ enabled: false, revision: 1 });
    expect(read).toEqual({ ok: true, data: { errorSources: [listed], kinds: [KIND] } });
    expect(created).toEqual({ ok: true, data: { errorSource: SOURCE } });
    expect(changed.ok && changed.data.enabled).toBe(false);
    expect(tested).toEqual({ ok: true, data: report });
  });

  test.concurrent('make and revoke a token of a source that takes one', async () => {
    const issued = {
      id: 'token-1',
      prefix: 'dsp_Ab12',
      createdAt: '2026-11-13T08:00:00Z',
      expiresAt: null,
      lastUsedAt: null,
      token: 'dsp_plaintext',
      curl: "curl -sS -X POST 'https://desk.example.test/api/ingest/errors'",
    };
    const { client, calls } = harness([
      { status: 201, body: { issued } },
      { status: 200, body: { revoked: true } },
    ]);

    const made = await client.createSourceToken('SHOP', 'shop-web', '2027-01-31T22:59:59Z');
    const revoked = await client.revokeSourceToken('SHOP', 'shop-web', 'token-1');

    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ['POST', '/api/projects/SHOP/error-sources/shop-web/tokens'],
      ['DELETE', '/api/projects/SHOP/error-sources/shop-web/tokens/token-1'],
    ]);
    expect(calls[0]?.body).toEqual({ expiresAt: '2027-01-31T22:59:59Z' });
    expect(made).toEqual({ ok: true, data: issued });
    expect(revoked).toEqual({ ok: true, data: { revoked: true } });
  });

  test.concurrent('a health the web does not know is unreadable, and a refused test keeps its code', async () => {
    const { client } = harness([
      { status: 200, body: { errorSources: [{ ...SOURCE, lastErrorAt: null, health: 'sleepy' }], kinds: [] } },
      { status: 409, body: { error: 'scan_in_progress' } },
    ]);

    expect(await client.errorSources('SHOP')).toEqual({ ok: false, error: { kind: 'invalid_response' } });
    expect(await client.testErrorSource('SHOP', 'shop-dev')).toEqual({
      ok: false,
      error: { kind: 'request_failed', status: 409, code: 'scan_in_progress' },
    });
  });

  test.concurrent('removing a project with error sources names them', async () => {
    const { client } = harness([
      { status: 409, body: { error: 'project_has_error_sources', errorSources: ['shop-dev', 'shop-live'] } },
    ]);

    expect(await client.removeProject('SHOP', 2)).toEqual({
      ok: false,
      error: {
        kind: 'request_failed',
        status: 409,
        code: 'project_has_error_sources',
        detail: { errorSources: ['shop-dev', 'shop-live'] },
      },
    });
  });
});

describe('desk web api client: saved board views', () => {
  const FILTERS = {
    text: 'timeout',
    submitted: true,
    origin: { source: 'error', project: 'kiosk' },
    assignee: { kind: 'user', id: 'u-alice', handle: 'alice' },
    label: 'regression',
    severity: 'S1',
    priority: 'P2',
    environment: 'production',
  } as const;

  test.concurrent('list, save and delete are the three requests of the own-views path, with the session', async () => {
    const { client, calls } = harness([
      { status: 200, body: { views: [{ id: 'v-1', name: 'Errors', filters: FILTERS }] } },
      { status: 201, body: { view: { id: 'v-2', name: 'Kiosk', filters: FILTERS } } },
      { status: 200, body: { deleted: 'v-2' } },
    ]);

    const listed = await client.listBoardViews();
    const saved = await client.createBoardView({ name: 'Kiosk', filters: FILTERS });
    const deleted = await client.deleteBoardView('v-2');

    expect(calls.map((call) => [call.method, call.path, call.body, call.credentials])).toEqual([
      ['GET', '/api/me/board-views', null, 'same-origin'],
      ['POST', '/api/me/board-views', { name: 'Kiosk', filters: FILTERS }, 'same-origin'],
      ['DELETE', '/api/me/board-views/v-2', null, 'same-origin'],
    ]);
    expect(listed).toEqual({ ok: true, data: [{ id: 'v-1', name: 'Errors', filters: FILTERS }] });
    expect(saved).toEqual({ ok: true, data: { id: 'v-2', name: 'Kiosk', filters: FILTERS } });
    expect(deleted).toEqual({ ok: true, data: { deleted: 'v-2' } });
  });

  test.concurrent.each([
    { createdBy: { kind: 'all' } as const },
    { createdBy: { kind: 'me' } as const },
    { createdBy: { kind: 'user', id: 'u-bob', handle: 'bob' } as const },
  ])('a view keeps who created the tickets: $createdBy.kind', async ({ createdBy }) => {
    const filters = { ...FILTERS, createdBy };
    const { client } = harness([{ status: 200, body: { views: [{ id: 'v-1', name: 'Filed', filters }] } }]);

    const listed = await client.listBoardViews();

    expect(listed).toEqual({ ok: true, data: [{ id: 'v-1', name: 'Filed', filters }] });
  });

  test.concurrent('a view from a desk that predates the search flag reads as a live text filter', async () => {
    const { submitted: _flag, ...older } = FILTERS;
    const { client } = harness([{ status: 200, body: { views: [{ id: 'v-1', name: 'Older', filters: older }] } }]);

    const listed = await client.listBoardViews();

    expect(listed).toEqual({ ok: true, data: [{ id: 'v-1', name: 'Older', filters: { ...older, submitted: false } }] });
  });

  test.concurrent('an id is encoded into the path, so it cannot reach another route', async () => {
    const { client, calls } = harness([{ status: 404, body: { error: 'view_not_found' } }]);

    await client.deleteBoardView('v-1/../x 2?y=1');

    expect(calls.map((call) => call.path)).toEqual(['/api/me/board-views/v-1%2F..%2Fx%202%3Fy%3D1']);
  });

  test.concurrent(
    'a view with a snapshot the page does not know is an invalid response, not a half board',
    async () => {
      const { client } = harness([
        { status: 200, body: { views: [{ id: 'v-1', name: 'Odd', filters: { ...FILTERS, severity: 'S9' } }] } },
        {
          status: 200,
          body: { views: [{ id: 'v-1', name: 'Odd', filters: { ...FILTERS, assignee: { kind: 'user' } } }] },
        },
        { status: 200, body: { view: { id: 'v-1' } } },
      ]);

      const results = [
        await client.listBoardViews(),
        await client.listBoardViews(),
        await client.createBoardView({ name: 'x', filters: FILTERS }),
      ];

      expect(results).toEqual(Array.from({ length: 3 }, () => ({ ok: false, error: { kind: 'invalid_response' } })));
    },
  );

  test.concurrent('the refusals keep their code, and a refused text names its fields and rules', async () => {
    const { client } = harness([
      { status: 400, body: { error: 'no_filters' } },
      { status: 409, body: { error: 'view_limit_reached', limit: 50 } },
      { status: 404, body: { error: 'view_not_found' } },
      { status: 422, body: { error: 'text_refused', fields: [{ field: 'name', rule: 'email' }] } },
      { status: 403, body: { error: 'session_required' } },
    ]);

    const results = [
      await client.createBoardView({ name: 'x', filters: FILTERS }),
      await client.createBoardView({ name: 'x', filters: FILTERS }),
      await client.deleteBoardView('v-1'),
      await client.createBoardView({ name: 'test@example.invalid', filters: FILTERS }),
      await client.listBoardViews(),
    ].map((result) => (result.ok ? null : result.error));

    expect(results).toEqual([
      { kind: 'request_failed', status: 400, code: 'no_filters' },
      { kind: 'request_failed', status: 409, code: 'view_limit_reached' },
      { kind: 'request_failed', status: 404, code: 'view_not_found' },
      {
        kind: 'request_failed',
        status: 422,
        code: 'text_refused',
        detail: { gate: [{ field: 'name', rule: 'email' }] },
      },
      { kind: 'request_failed', status: 403, code: 'session_required' },
    ]);
  });

  test.concurrent('an ended session while listing views signs the person out', async () => {
    const { client, unauthorized } = harness([{ status: 401, body: { error: 'unauthenticated' } }]);

    const ended = await client.listBoardViews();

    expect(ended).toEqual({ ok: false, error: { kind: 'unauthorized' } });
    expect(unauthorized()).toBe(1);
  });
});

describe('own notifications', () => {
  const ITEM = {
    id: 'n-1',
    kind: 'moved',
    ticketKey: 'DESK-12',
    ticketTitle: 'Export stops halfway',
    actorName: 'Cara',
    statusName: 'In review',
    createdAt: '2026-10-05T09:00:00Z',
  } as const;
  const PAGE = { notifications: [ITEM], unreadCount: 51, nextCursor: '2026-10-05T09:00:00Z_n-1' };
  const NONE = { notifications: [], unreadCount: 0, nextCursor: null };

  test.concurrent('list, older, read one and read all go to the own-notifications path', async () => {
    const { client, calls } = harness([
      { status: 200, body: PAGE },
      { status: 200, body: NONE },
      { status: 200, body: PAGE },
      { status: 200, body: NONE },
    ]);

    const listed = await client.listNotifications(null);
    await client.listNotifications(PAGE.nextCursor);
    await client.readNotification('n-1/../x');
    const cleared = await client.readAllNotifications();

    expect(calls.map((call) => [call.method, call.path, call.body, call.credentials])).toEqual([
      ['GET', '/api/me/notifications', null, 'same-origin'],
      ['GET', '/api/me/notifications?cursor=2026-10-05T09%3A00%3A00Z_n-1', null, 'same-origin'],
      ['POST', '/api/me/notifications/n-1%2F..%2Fx/read', null, 'same-origin'],
      ['POST', '/api/me/notifications/read-all', null, 'same-origin'],
    ]);
    expect(listed).toEqual({ ok: true, data: PAGE });
    expect(cleared).toEqual({ ok: true, data: NONE });
  });

  test.concurrent('lists the read ones, and reads a notice of the desk without an actor', async () => {
    const outcome = { ...ITEM, kind: 'released', actorName: null, byYou: false, environmentName: 'Production' };
    const { client, calls } = harness([{ status: 200, body: { ...PAGE, notifications: [outcome] } }]);

    const listed = await client.listNotifications(null, true);

    expect(calls[0]?.path).toBe('/api/me/notifications?read=true');
    expect(listed).toEqual({ ok: true, data: { ...PAGE, notifications: [outcome] } });
  });

  test.concurrent('an item of a kind the page does not know is an invalid response', async () => {
    const { client } = harness([{ status: 200, body: { ...PAGE, notifications: [{ ...ITEM, kind: 'mentioned' }] } }]);

    const listed = await client.listNotifications(null);

    expect(listed).toEqual({ ok: false, error: { kind: 'invalid_response' } });
  });
});

describe('what Today asks for', () => {
  const FEED = {
    since: '2026-12-24T17:00:00Z',
    until: '2026-12-25T09:00:00Z',
    totals: { changes: 1, throughClients: 1, tickets: 1 },
    tickets: [
      {
        key: 'SHOP-1',
        title: 'flow.cart: CART_FAILED',
        headline: 'The basket could not be read',
        project: { key: 'SHOP', name: 'Online shop' },
        severity: 'S1',
        status: { key: 'ready', name: 'To do', category: 'open', color: '#0ea5e9' },
        source: 'error',
        type: null,
        muted: false,
        lastAt: '2026-12-25T08:00:00Z',
        changes: [
          {
            id: 'h-1',
            at: '2026-12-25T08:00:00Z',
            field: 'suspectedRootCause',
            from: 'No index.',
            to: 'The index is not used.',
            via: 'mcp',
            forced: false,
            actor: { kind: 'user', userId: 'u-bob', name: 'Bob Miller' },
            correctsGuess: true,
          },
        ],
        omitted: 0,
      },
    ],
    nextCursor: null,
  };

  test.concurrent('the feed of changes is asked for a project, a span, somebody and the next page', async () => {
    const { client, calls } = harness([
      { status: 200, body: FEED },
      { status: 200, body: FEED },
    ]);

    const plain = await client.activity({});
    await client.activity({
      project: 'SHOP',
      since: '2026-12-24T23:00:00Z',
      by: 'clients',
      cursor: 'a_b',
      limit: 100,
    });

    expect(calls.map((call) => call.path)).toEqual([
      '/api/activity',
      '/api/activity?project=SHOP&since=2026-12-24T23%3A00%3A00Z&by=clients&cursor=a_b&limit=100',
    ]);
    expect(plain).toEqual({ ok: true, data: FEED });
  });

  test.concurrent('people are read with their names', async () => {
    const people = [{ id: 'u-bob', handle: 'bob', displayName: 'Bob Miller', role: 'member' }];
    const { client, calls } = harness([{ status: 200, body: { people, total: 1, limit: 200 } }]);

    const listed = await client.people();

    expect(calls.map((call) => call.path)).toEqual(['/api/people?limit=200']);
    expect(listed).toEqual({ ok: true, data: [{ id: 'u-bob', handle: 'bob', displayName: 'Bob Miller' }] });
  });

  test.concurrent('a request says when nobody touched the page', async () => {
    let away = false;
    const { client, calls } = harness(
      [
        { status: 200, body: FEED },
        { status: 200, body: FEED },
      ],
      () => away,
    );

    await client.activity({});
    away = true;
    await client.activity({});

    expect(calls.map((call) => call.headers.get('x-desk-away'))).toEqual([null, '1']);
  });

  test.concurrent('a preview is no write: nobody hears of it', async () => {
    const { client } = harness([{ status: 200, body: { count: 0, tickets: [] } }, { status: 401 }]);
    let writes = 0;
    client.onWrite(() => {
      writes += 1;
    });

    await client.previewReleaseTrackingRules({ revision: 'r1', rules: [] });
    const ended = await client.previewReleaseTrackingRules({ revision: 'r1', rules: [] });

    expect(writes).toBe(0);
    expect(ended).toEqual({ ok: false, error: { kind: 'unauthorized' } });
  });

  test.concurrent('a write that worked is told to who listens, a read and a refusal are not', async () => {
    const { client } = harness([
      { status: 200, body: FEED },
      { status: 409, body: { error: 'project_changed' } },
      { status: 200, body: { closed: true } },
      { status: 200, body: { closed: true } },
    ]);
    let writes = 0;
    const stop = client.onWrite(() => {
      writes += 1;
    });

    await client.activity({});
    await client.closeSetup();
    const afterRefusals = writes;
    await client.closeSetup();
    stop();
    await client.closeSetup();

    expect([afterRefusals, writes]).toEqual([0, 1]);
  });
});
