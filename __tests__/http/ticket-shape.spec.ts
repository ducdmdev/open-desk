import { projects } from '@desk/database/schemas/projects.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { linkPull } from '@desk/domain/pr-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { addTicketRelation } from '@desk/domain/ticket-relations.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { type ApiClient, createApiClient } from '@web/api.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const REPO = 'acme/shop';

type Who = 'alice' | 'outsider';
type Ticket = Record<string, unknown>;

type World = {
  report(message: string): Promise<string>;
  blockedBy(key: string, blocker: string): Promise<void>;
  file(title: string): Promise<string>;
  pull(key: string): Promise<void>;
  send(method: string, path: string, body?: unknown, as?: Who): Promise<unknown>;
  row(key: string, as?: Who): Promise<Ticket>;
  tool(name: string, args: Record<string, unknown>): Promise<unknown>;
  web: ApiClient;
};

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    await auth.db
      .update(projects)
      .set({ repos: [REPO] })
      .where(eq(projects.key, 'DESK'));
    await insertErrorSource(auth, 'dev');
    const alice = await insertUser(auth, { login: 'alice', role: 'admin', internalTeam: true, verified: true });
    const outsider = await insertUser(auth, { login: 'olga', role: 'member' });
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      deskTickets: { redact },
      projectAccess: async () => SYSTEM_ACCESS,
    });
    const endpoint = createDeskMcpEndpoint({
      auth,
      tickets: { db: auth.db, clock: auth.clock, ids: auth.ids, events },
      version: 'test',
      redact,
      sourceKinds: auth.sourceKinds,
      log: silentLog,
      projectAccess: async () => SYSTEM_ACCESS,
    });
    const tokens = { alice: await mintTokenFor(auth, alice), outsider: await mintTokenFor(auth, outsider) };
    const send: World['send'] = async (method, path, body, as = 'alice') => {
      const response = await app.request(`${PUBLIC_URL}${path}`, {
        method,
        headers: { authorization: `Bearer ${tokens[as]}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status >= 300) throw new Error(`${method} ${path} answered ${response.status}`);
      return response.json();
    };
    let reports = 0;
    let call = 0;
    try {
      const web = createApiClient({
        fetch: async (path, init) =>
          app.request(`${PUBLIC_URL}${path}`, {
            ...init,
            headers: { ...init.headers, authorization: `Bearer ${tokens.alice}` },
          }),
        onUnauthorized: () => undefined,
      });
      await run({
        web,
        send,
        report: async (message) => {
          reports += 1;
          const hex = reports.toString(16).padStart(32, '0');
          const result = await ingestEvents(
            { ...deps, redact, fingerprint, sourceKinds: auth.sourceKinds },
            {
              errorSourceKey: 'dev',
              events: [
                erroredSpanEvent({
                  naturalKey: `report-${reports}`,
                  traceId: hex,
                  spanId: hex.slice(16),
                  environment: 'dev',
                  operation: `flow.step-${'abcdefgh'.charAt(reports - 1)}`,
                  occurredAt: auth.clock.nowIso(),
                  message,
                }),
              ],
            },
          );
          if (result.status !== 'ok' || result.failed > 0) throw new Error('ingest failed');
          return `DESK-${reports}`;
        },
        file: async (title) => {
          const made = await createTicket(deps, { source: 'desk', fields: { title }, actor: SYSTEM_JOB_ACTOR });
          if (made.status !== 'created') throw new Error(made.status);
          return made.ticket.key;
        },
        blockedBy: async (key, blocker) => {
          const added = await addTicketRelation(deps, {
            key,
            kind: 'blocked_by',
            relatedKey: blocker,
            actor: SYSTEM_JOB_ACTOR,
          });
          if (added.status !== 'added') throw new Error(added.status);
        },
        pull: async (key) => {
          await linkPull(deps, {
            repo: REPO,
            number: 7,
            url: `https://github.com/${REPO}/pull/7`,
            state: 'open',
            headSha: 'a'.repeat(40),
            targets: [],
            ticketRefs: [{ key, fixing: true }],
            merge: null,
            title: 'fix: the till',
            authorLogin: 'alice',
          });
        },
        row: async (key, as = 'alice') => {
          const listed = z
            .object({ tickets: z.array(z.record(z.string(), z.unknown())) })
            .parse(await send('GET', '/api/tickets?view=board&limit=200', undefined, as));
          const found = listed.tickets.find((ticket) => ticket.key === key);
          if (found === undefined) throw new Error(`${key} is not on the board`);
          return found;
        },
        tool: async (name, args) => {
          call += 1;
          const response = await endpoint.fetch(
            new Request(`${PUBLIC_URL}/mcp?toolsets=all`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${tokens.alice}`,
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: call,
                method: 'tools/call',
                params: { name, arguments: args },
              }),
            }),
          );
          const text = await response.text();
          const json = text.startsWith('event:') ? (/^data:(.*)$/m.exec(text)?.[1] ?? '') : text;
          const answer = z
            .object({ result: z.object({ content: z.array(z.object({ text: z.string() })) }) })
            .parse(JSON.parse(json));
          return JSON.parse(answer.result.content[0]?.text ?? '{}');
        },
      });
    } finally {
      await endpoint.close();
    }
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const Answer = z.object({ ticket: z.record(z.string(), z.unknown()) });

function carried(answer: unknown, row: Ticket): Ticket {
  const { ticket } = Answer.parse(answer);
  return Object.fromEntries(Object.keys(row).map((key) => [key, ticket[key]]));
}

const ROW_FIELDS = [
  'headline',
  'titleBy',
  'githubCreatedAt',
  'errorsDay',
  'statusSince',
  'blockedBy',
  'regressedIn',
  'pullRequest',
  'lifecycle',
  'question',
  'openQuestions',
];

describe('one shape for a list row and a ticket', () => {
  test.concurrent('the ticket and every answer that changes it carry what its list row carries', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.report('The till stops');
      const other = await world.report('The drawer sticks');
      const blocker = await world.file('New till');
      await world.blockedBy(key, blocker);
      await world.pull(key);
      await world.tool('ask_person', { key, question: 'May the till restart at night?' });
      const at = `/api/tickets/${key}`;
      const compare = async (answer: unknown) => {
        const row = await world.row(key);
        expect(carried(answer, row)).toEqual(row);
        return row;
      };

      const first = await compare(await world.send('GET', at));
      await compare(await world.send('PATCH', at, { severity: 'S1' }));
      await compare(await world.send('PATCH', at, { severity: 'S1' }));
      await compare(await world.send('PUT', `${at}/assignees`, { assignees: ['alice'] }));
      await compare(await world.send('POST', `${at}/status`, { status: 'ready', force: true }));
      await compare(await world.send('POST', `${at}/status`, { status: 'ready' }));
      await compare(await world.send('PUT', `${at}/mute`, { muted: true }));
      await compare(await world.send('PUT', `${at}/group`, { under: other }));
      await compare(await world.send('DELETE', `${at}/group`));
      const closed = await compare(await world.send('POST', `${at}/status`, { status: 'closed', force: true }));

      expect(Object.keys(first)).toEqual(expect.arrayContaining(ROW_FIELDS));
      expect(first).toMatchObject({
        headline: 'The till stops',
        titleBy: 'desk',
        errorsDay: { now: 1, before: 0 },
        blockedBy: [blocker],
        pullRequest: { number: 7, title: 'fix: the till' },
        openQuestions: 1,
        question: { text: 'May the till restart at night?', by: { handle: 'alice' }, for: { handle: 'alice' } },
      });
      expect(closed.closedBy).toMatchObject({ handle: 'alice' });
      expect(closed).toMatchObject({ question: null, openQuestions: 0 });
    });
  });

  test.concurrent('a new ticket is answered with them too', async ({ expect }) => {
    await withWorld(async (world) => {
      const made = await world.send('POST', '/api/tickets', {
        type: 'task',
        title: 'Order paper',
        summary: 'The till is out of paper.',
        acceptanceCriteria: 'A box stands under the till.',
      });
      const row = await world.row(z.object({ ticket: z.object({ key: z.string() }) }).parse(made).ticket.key);

      expect(carried(made, row)).toEqual(row);
      expect(row).toMatchObject({ headline: 'Order paper', titleBy: 'person', errorsDay: null, lifecycle: null });
    });
  });

  test.concurrent('a reader without GitHub rights gets no pull request in any of them', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.report('The till stops');
      await world.pull(key);
      const at = `/api/tickets/${key}`;
      const answers = [
        await world.send('GET', at, undefined, 'outsider'),
        await world.send('PATCH', at, { severity: 'S2' }, 'outsider'),
        await world.send('PUT', `${at}/mute`, { muted: true }, 'outsider'),
        await world.send('GET', '/api/tickets?view=board', undefined, 'outsider'),
      ];

      expect(JSON.stringify(answers)).not.toContain('fix: the till');
      expect(Answer.parse(answers[2]).ticket).toMatchObject({ pullRequest: null, githubCreatedAt: null });
    });
  });
});

describe('the web client', () => {
  test.concurrent('reads the facts of a ticket from the answers as the desk sends them', async ({ expect }) => {
    await withWorld(async ({ report, pull, tool, web }) => {
      const key = await report('The till stops');
      await pull(key);
      await tool('ask_person', { key, question: 'May the till restart at night?' });

      const detail = await web.getTicket(key);
      const overview = await web.projectOverview();
      const environments = await web.projectEnvironments('DESK');
      const muted = await web.muteTicket(key, true);

      expect([detail.ok, overview.ok, environments.ok, muted.ok]).toEqual([true, true, true, true]);
      if (!detail.ok || !overview.ok || !muted.ok) return;
      expect(detail.data).toMatchObject({
        headline: 'The till stops',
        titleBy: 'desk',
        errorsDay: { now: 1, before: 0 },
        pullRequest: { title: 'fix: the till', author: { login: 'alice' }, failing: [], staleSince: null },
        links: [{ title: 'fix: the till', author: { login: 'alice' } }],
        activity: { releases: [], hours: { counts: expect.any(Array) } },
        history: expect.arrayContaining([expect.objectContaining({ pull: expect.objectContaining({ number: 7 }) })]),
        openQuestions: 1,
        question: { text: 'May the till restart at night?', textCut: false },
        questions: { open: [{ text: 'May the till restart at night?' }], answered: [] },
        comments: expect.arrayContaining([expect.objectContaining({ kind: 'question' })]),
      });
      expect(overview.data.projects[0]?.environments).toHaveLength(3);
      expect(muted.data.ticket?.headline).toBe('The till stops');
    });
  });
});

const Loose = z.record(z.string(), z.unknown());

describe('what AI clients get', () => {
  test.concurrent(
    'grows only by the headline and by title, author and failed checks of an open pull request',
    async ({ expect }) => {
      await withWorld(async (world) => {
        const key = await world.report('The till stops');
        await world.pull(key);
        const Link = z.object({ kind: z.string(), evidence: Loose.nullable() }).loose();
        const full = z
          .object({
            ticket: z.object({ links: z.array(Link), activity: Loose }).loose(),
            lifecycle: z.object({ environments: z.array(Loose) }),
          })
          .parse(await world.tool('get_ticket', { key }));
        const brief = z
          .object({ ticket: Loose, links: z.object({ pr: z.array(Link) }) })
          .parse(await world.tool('get_implementation_brief', { key }));
        const changed = z
          .object({ ticket: Loose })
          .parse(await world.tool('update_ticket_fields', { key, patch: { severity: 'S2' } }));
        const found = z.object({ tickets: z.array(Loose) }).parse(await world.tool('search_tickets', {}));

        for (const link of [...full.ticket.links, ...brief.links.pr]) {
          expect(Object.keys(link).sort()).toEqual(['createdAt', 'evidence', 'id', 'kind', 'number', 'state', 'url']);
          expect(link.evidence).toMatchObject({ title: 'fix: the till', author: { login: 'alice' }, failing: [] });
          expect(Object.keys(link.evidence ?? {})).not.toEqual(expect.arrayContaining(['staleSince']));
          expect(Object.keys(link.evidence ?? {})).not.toEqual(expect.arrayContaining(['staleReason']));
        }
        expect(Object.keys(full.ticket.activity).sort()).toEqual(['days', 'versions']);
        for (const environment of full.lifecycle.environments) expect(environment).not.toHaveProperty('runningSince');
        for (const ticket of [full.ticket, brief.ticket, changed.ticket, ...found.tickets]) {
          expect(ticket.headline).toBe('The till stops');
          const rowOnly = ['titleBy', 'githubCreatedAt', 'errorsDay', 'statusSince', 'blockedBy', 'regressedIn'];
          for (const field of [...rowOnly, 'question', 'openQuestions']) {
            expect(ticket).not.toHaveProperty(field);
          }
        }
      });
    },
  );
});
