import { users } from '@desk/database/schemas/users.ts';
import { getUser } from '@desk/domain/auth.ts';
import type { ProjectAccess, ProjectAccessPort } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { PRIVACY_PROFILES, type PrivacyProfile, redactUtility } from '@desk/utilities/redact.ts';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createScope, preset } from '@pumped-fn/lite';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';

type Who = 'alice' | 'bob' | 'cara' | 'erin';

const Person = z.object({ userId: z.string().nonempty(), handle: z.string(), name: z.string() });
const Question = z.object({
  id: z.string().nonempty(),
  text: z.string(),
  by: Person,
  for: Person.nullable(),
  at: z.string(),
});
const Answer = z.object({
  id: z.string().nonempty(),
  text: z.string(),
  by: Person,
  via: z.string().nullable(),
  at: z.string(),
});
const Questions = z.object({
  open: z.array(Question),
  answered: z.array(Question.extend({ answers: z.array(Answer) })),
});
const Comment = z.object({
  id: z.string().nonempty(),
  body: z.string(),
  kind: z.string(),
  answers: z.string().nullish(),
});
const Asked = z.object({
  id: z.string().nonempty(),
  key: z.string(),
  for: Person,
  url: z.string(),
  answerIn: z.string(),
});
const Queued = z.object({ key: z.string(), url: z.string(), project: z.object({ key: z.string() }) });
const Queue = z.object({
  assigned: z.object({ tickets: z.array(Queued) }),
  questions: z.object({
    forYou: z.object({ total: z.number(), questions: z.array(Queued.extend(Question.shape)) }),
    answered: z.object({
      total: z.number(),
      questions: z.array(Queued.extend(Question.shape).extend({ answers: z.array(Answer) })),
    }),
  }),
});
const Detail = z.object({
  ticket: z.object({ url: z.string(), questions: Questions, comments: z.array(Comment) }),
});
const Brief = z.object({
  ticket: z.object({ url: z.string() }),
  questions: Questions,
  repositories: z.array(z.string()),
});
const Row = z.object({ question: Question.extend({ textCut: z.boolean() }).nullable(), openQuestions: z.number() });
const WebTicket = z.object({ ticket: Row.extend({ questions: Questions }) });
const Notices = z.object({
  notifications: z.array(
    z.object({ kind: z.string(), actorName: z.string().nullable(), byYou: z.boolean(), via: z.string().nullable() }),
  ),
});
const Commented = z.object({ comment: Comment, alreadyAnswered: z.boolean().nullish() });

type Outcome = { isError: boolean; data: Record<string, unknown>; text: string };

type Desk = {
  id: Record<Who, string>;
  web(who: Who, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  client(who: Who, path?: string): Promise<Client>;
  call(who: Who, name: string, args?: Record<string, unknown>): Promise<Outcome>;
  file(title: string, options?: { assignee?: Who; project?: string }): Promise<string>;
  lock(who: Who): Promise<void>;
  only(who: Who, project: string): Promise<void>;
};

async function withDesk(run: (desk: Desk) => Promise<void>, privacy?: PrivacyProfile): Promise<void> {
  const database = await createTestDatabase('seeded', privacy);
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  const clients: Client[] = [];
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const tickets = { db: auth.db, clock: auth.clock, ids: auth.ids, events };
    const deps: TicketDeps = { ...tickets, access: { kind: 'all' } };
    await insertProjects(auth, [{ key: 'KIOSK', name: 'Kiosk', isDefault: false, repos: ['acme/kiosk'] }]);
    const id = {
      alice: await insertUser(auth, { login: 'alice', role: 'admin', internalTeam: true }),
      bob: await insertUser(auth, { login: 'bob', role: 'member', internalTeam: true }),
      cara: await insertUser(auth, { login: 'cara', role: 'member', internalTeam: true }),
      erin: await insertUser(auth, { login: 'erin', role: 'member', internalTeam: true }),
    };
    await auth.db.update(users).set({ displayName: 'Bob Meyer', githubLogin: 'bob-gh' }).where(eq(users.id, id.bob));
    const limited = new Map<string, ProjectAccess>();
    const projectAccess: ProjectAccessPort = async (principal) => limited.get(principal.userId) ?? { kind: 'all' };
    const resolveSession: SessionResolver = async (cookie) => {
      const user = await getUser(auth, cookie);
      if (user === null || user.disabled) return null;
      return {
        via: 'session',
        sessionId: cookie,
        userId: user.id,
        handle: user.handle,
        role: user.role,
        expiresAt: auth.clock.now().add({ hours: 1 }),
      };
    };
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession,
      ticketEvents: events,
      deskTickets: { redact },
      projectAccess,
    });
    const endpoint = createDeskMcpEndpoint({
      auth,
      tickets,
      version: 'test',
      publicUrl: PUBLIC_URL,
      redact,
      sourceKinds: auth.sourceKinds,
      log: silentLog,
      projectAccess,
    });
    const tokens = new Map<Who, string>();
    const client: Desk['client'] = async (who, path = '/mcp?toolsets=all') => {
      const token = tokens.get(who) ?? (await mintTokenFor(auth, id[who]));
      tokens.set(who, token);
      const connected = new Client({ name: `${who}-client`, version: '1' });
      await connected.connect(
        new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}${path}`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
          fetch: (url, init) => endpoint.fetch(new Request(url.toString(), init)),
        }),
      );
      clients.push(connected);
      return connected;
    };
    const held = new Map<Who, Client>();
    try {
      await run({
        id,
        client,
        web: async (who, method, path, body) => {
          const headers = new Headers({ cookie: `desk_session=${id[who]}`, origin: PUBLIC_URL });
          if (body !== undefined) headers.set('content-type', 'application/json');
          const response = await app.request(`${PUBLIC_URL}${path}`, {
            method,
            headers,
            body: body === undefined ? null : JSON.stringify(body),
          });
          return { status: response.status, body: await response.json() };
        },
        call: async (who, name, args = {}) => {
          const used = held.get(who) ?? (await client(who));
          held.set(who, used);
          const result = await used.callTool({ name, arguments: args });
          const content = z.array(z.looseObject({ text: z.string().nullish() })).parse(result.content ?? []);
          return {
            isError: result.isError ?? false,
            data: z.record(z.string(), z.unknown()).parse(result.structuredContent ?? {}),
            text: content.map((block) => block.text ?? '').join('\n'),
          };
        },
        file: async (title, options = {}) => {
          const made = await createTicket(deps, {
            source: 'desk',
            actor: SYSTEM_JOB_ACTOR,
            fields: { title },
            ...(options.assignee === undefined ? {} : { assigneeUserIds: [id[options.assignee]] }),
            ...(options.project === undefined ? {} : { project: { key: options.project } }),
          });
          if (made.status !== 'created') throw new Error(made.status);
          return made.ticket.key;
        },
        lock: async (who) => {
          await auth.db.update(users).set({ disabled: true }).where(eq(users.id, id[who]));
        },
        only: async (who, project) => {
          const [row] = await auth.db.query.projects.findMany({
            columns: { id: true },
            where: (table, { eq: equals }) => equals(table.key, project),
          });
          if (row === undefined) throw new Error(`no project ${project}`);
          limited.set(id[who], { kind: 'projects', projectIds: new Set([row.id]) });
        },
      });
    } finally {
      for (const used of clients) await used.close();
      await endpoint.close();
    }
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const ASK = 'The mail server refuses a plus sign. Should I change the server? Without an answer I leave it.';

async function ask(desk: Desk, who: Who, args: Record<string, unknown>) {
  const answer = await desk.call(who, 'ask_person', args);
  if (answer.isError) throw new Error(`ask_person: ${answer.text}`);
  return Asked.parse(answer.data);
}

async function questionsOf(desk: Desk, key: string, who: Who = 'alice') {
  return Detail.parse((await desk.call(who, 'get_ticket', { key, compact: true })).data).ticket.questions;
}

async function queueOf(desk: Desk, who: Who, args: Record<string, unknown> = {}) {
  return Queue.parse((await desk.call(who, 'my_queue', args)).data).questions;
}

async function rowOf(desk: Desk, key: string, who: Who = 'alice') {
  const listed = await desk.web(who, 'GET', '/api/tickets?limit=200');
  const found = z
    .object({ tickets: z.array(z.looseObject({ key: z.string() })) })
    .parse(listed.body)
    .tickets.find((ticket) => ticket.key === key);
  if (found === undefined) throw new Error(`${key} is not listed`);
  return Row.parse(found);
}

async function noticesOf(desk: Desk, who: Who) {
  return Notices.parse((await desk.web(who, 'GET', '/api/me/notifications')).body).notifications;
}

describe('a question of an AI client and its answer', () => {
  test.concurrent('is asked over MCP, answered in the web and read again over MCP', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('Order mail is not sent', { assignee: 'alice' });

      const asked = await ask(desk, 'alice', { key, question: ASK });

      expect(asked).toMatchObject({
        key,
        for: { userId: desk.id.alice, handle: 'alice', name: 'alice' },
        url: `${PUBLIC_URL}/tickets/${key}`,
        answerIn: `questions of get_ticket ${key}, and my_queue`,
      });
      expect(await noticesOf(desk, 'alice')).toEqual([{ kind: 'asked', actorName: 'alice', byYou: true, via: 'mcp' }]);
      const waiting = WebTicket.parse((await desk.web('alice', 'GET', `/api/tickets/${key}`)).body).ticket;
      expect(waiting).toMatchObject({ openQuestions: 1, question: { id: asked.id, text: ASK, textCut: false } });
      expect(waiting.questions.open).toMatchObject([
        { id: asked.id, by: { handle: 'alice' }, for: { handle: 'alice' } },
      ]);
      expect((await queueOf(desk, 'alice')).forYou).toMatchObject({
        total: 1,
        questions: [{ id: asked.id, key, text: ASK, project: { key: 'DESK' }, url: asked.url }],
      });

      const answered = await desk.web('alice', 'POST', `/api/tickets/${key}/comments`, {
        body: 'Change the mail server. Customers use plus signs.',
        answers: asked.id,
      });

      expect(answered.status).toBe(201);
      expect(Commented.parse(answered.body)).toEqual({ comment: expect.objectContaining({ answers: asked.id }) });
      const queue = await queueOf(desk, 'alice');
      expect(queue.forYou).toEqual({ total: 0, questions: [] });
      expect(queue.answered).toMatchObject({
        total: 1,
        questions: [
          {
            id: asked.id,
            key,
            url: asked.url,
            answers: [
              { text: 'Change the mail server. Customers use plus signs.', via: 'ui', by: { handle: 'alice' } },
            ],
          },
        ],
      });
      const detail = Detail.parse((await desk.call('alice', 'get_ticket', { key })).data).ticket;
      expect(detail.url).toBe(asked.url);
      expect(detail.questions.open).toEqual([]);
      expect(detail.questions.answered).toMatchObject([
        { id: asked.id, text: ASK, answers: [{ text: 'Change the mail server. Customers use plus signs.' }] },
      ]);
      expect(detail.comments.map((comment) => [comment.kind, comment.answers ?? null])).toEqual([
        ['question', null],
        ['comment', asked.id],
      ]);
      const brief = Brief.parse((await desk.call('alice', 'get_implementation_brief', { key })).data);
      expect(brief.ticket.url).toBe(asked.url);
      expect(brief.repositories).toEqual([]);
      expect(brief.questions.answered).toEqual(detail.questions.answered);
      expect(await rowOf(desk, key)).toEqual({ question: null, openQuestions: 0 });
      const activity = z
        .object({
          tickets: z.array(z.object({ changes: z.array(z.looseObject({ field: z.string() })) })),
        })
        .parse((await desk.call('alice', 'list_activity', {})).data);
      expect(activity.tickets[0]?.changes.slice(-2)).toMatchObject([
        { field: 'question', via: 'mcp', text: ASK, questionId: asked.id },
        { field: 'comment', via: 'ui', answers: asked.id },
      ]);
    });
  });

  test.concurrent('somebody else is asked and answers through their own client', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('Receipt is blank', { assignee: 'alice' });
      await desk.web('alice', 'PATCH', '/api/projects/DESK', { revision: 1, repos: ['acme/shop'] });

      const asked = await ask(desk, 'alice', { key, question: ASK, person: 'BOB-GH' });

      expect(asked.for).toEqual({ userId: desk.id.bob, handle: 'bob', name: 'Bob Meyer' });
      expect(await noticesOf(desk, 'bob')).toMatchObject([{ kind: 'asked', actorName: 'alice', byYou: false }]);
      expect((await queueOf(desk, 'bob')).forYou.questions).toMatchObject([{ id: asked.id, by: { handle: 'alice' } }]);
      expect((await queueOf(desk, 'alice')).forYou.questions).toEqual([]);

      const added = await desk.call('bob', 'add_comment', { key, body: 'Change the server.', answers: asked.id });

      expect(Commented.parse(added.data)).toEqual({ comment: expect.objectContaining({ answers: asked.id }) });
      expect(await noticesOf(desk, 'alice')).toMatchObject([
        { kind: 'answered', actorName: 'Bob Meyer', byYou: false, via: 'mcp' },
      ]);
      expect((await queueOf(desk, 'alice')).answered.questions).toMatchObject([
        { id: asked.id, for: { handle: 'bob' }, answers: [{ by: { name: 'Bob Meyer' }, via: 'mcp' }] },
      ]);
      expect((await queueOf(desk, 'bob')).answered.questions).toEqual([]);
      const brief = Brief.parse((await desk.call('alice', 'get_implementation_brief', { key })).data);
      expect(brief.repositories).toEqual(['acme/shop']);

      const late = await desk.call('cara', 'add_comment', { key, body: 'Too late, but agreed.', answers: asked.id });

      expect(Commented.parse(late.data).alreadyAnswered).toBe(true);
      expect((await questionsOf(desk, key)).answered.map((question) => question.answers.map((a) => a.text))).toEqual([
        ['Change the server.', 'Too late, but agreed.'],
      ]);
      expect((await noticesOf(desk, 'alice')).map((notice) => notice.kind)).toEqual(['commented', 'answered']);
    });
  });

  test.concurrent('with 2 questions, 1 answer closes its own and leaves the other', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('Two decisions', { assignee: 'alice' });
      const first = await ask(desk, 'alice', { key, question: 'First: may the old field go?' });
      const second = await ask(desk, 'alice', { key, question: 'Second: may the new one be required?' });

      await desk.call('alice', 'add_comment', { key, body: 'Yes, drop it.', answers: first.id });

      const questions = await questionsOf(desk, key);
      expect(questions.open.map((question) => question.id)).toEqual([second.id]);
      expect(questions.answered.map((question) => question.id)).toEqual([first.id]);
      expect(await rowOf(desk, key)).toMatchObject({ openQuestions: 1, question: { id: second.id } });
    });
  });

  test.concurrent('a ticket holds 5 open questions, and the 6th is refused with them', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('Many doubts');
      const asked: string[] = [];
      for (const number of [1, 2, 3, 4, 5]) {
        asked.push((await ask(desk, 'alice', { key, question: `Question ${number}: may I?` })).id);
      }

      const refused = await desk.call('alice', 'ask_person', { key, question: 'Question 6: may I?' });

      expect(refused.isError).toBe(true);
      expect(refused.data).toMatchObject({ error: 'too_many_questions', limit: 5 });
      expect(
        z
          .object({ open: z.array(Question) })
          .parse(refused.data)
          .open.map((question) => question.id),
      ).toEqual(asked);
      await desk.call('alice', 'add_comment', { key, body: 'Yes.', answers: asked[0] });
      expect((await desk.call('alice', 'ask_person', { key, question: 'Question 6: may I?' })).isError).toBe(false);
    });
  });

  test.concurrent('a finished ticket hides its open question until it is opened again', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('Closed for now', { assignee: 'alice' });
      const asked = await ask(desk, 'alice', { key, question: ASK });

      await desk.web('alice', 'POST', `/api/tickets/${key}/status`, { status: 'closed', force: true });

      expect(await questionsOf(desk, key)).toEqual({ open: [], answered: [] });
      expect(await rowOf(desk, key)).toEqual({ question: null, openQuestions: 0 });
      expect((await queueOf(desk, 'alice')).forYou.questions).toEqual([]);
      const late = await desk.call('alice', 'ask_person', { key, question: 'May it stay closed?' });
      expect(late.data).toMatchObject({
        note: `${key} is finished: the question is open only once it is opened again.`,
      });

      await desk.web('alice', 'POST', `/api/tickets/${key}/status`, { status: 'backlog', force: true });

      expect((await questionsOf(desk, key)).open.map((question) => question.id)).toContain(asked.id);
      expect((await rowOf(desk, key)).openQuestions).toBe(2);
      expect((await queueOf(desk, 'alice')).forYou.total).toBe(2);
    });
  });
});

describe('the address of a ticket', () => {
  test.concurrent('comes with a new ticket, so that a client can hand it on', async ({ expect }) => {
    await withDesk(async (desk) => {
      const made = await desk.call('alice', 'create_ticket', {
        type: 'task',
        title: 'Order paper',
        summary: 'The till is out of paper.',
        acceptanceCriteria: 'A box stands under the till.',
        project: 'DESK',
      });

      const { ticket } = z.object({ ticket: z.object({ key: z.string(), url: z.string() }) }).parse(made.data);
      expect(ticket.url).toBe(`${PUBLIC_URL}/tickets/${ticket.key}`);
    });
  });
});

describe('whom a question asks', () => {
  test.concurrent('a handle, an id and a GitHub login name a person in any case', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('Who decides');
      const named = ['Bob', desk.id.bob, `id:${desk.id.bob}`, 'BOB-gh'];

      for (const person of named) {
        expect((await ask(desk, 'alice', { key, question: 'May I?', person })).for.userId).toBe(desk.id.bob);
      }
    });
  });

  test.concurrent(
    'somebody unknown, locked out or without sight of the ticket is refused in the same words',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const key = await desk.file('Who decides');
        await desk.lock('cara');
        await desk.only('erin', 'KIOSK');

        const answers = [];
        for (const person of ['nobody', 'cara', desk.id.cara, 'erin', `id:${desk.id.erin}`]) {
          const answer = await desk.call('alice', 'ask_person', { key, question: 'May I?', person });
          answers.push(answer.data);
        }

        const [unknown] = answers;
        expect(unknown).toEqual({
          error: 'person_unknown',
          reason: 'unknown',
          hint: 'Name somebody who sees this ticket, by id, handle or GitHub login, or name nobody.',
        });
        expect(answers).toEqual(answers.map(() => unknown));
        expect(await questionsOf(desk, key)).toEqual({ open: [], answered: [] });
      });
    },
  );

  test.concurrent(
    'somebody locked out later leaves it to whose client asked, and then to nobody',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const key = await desk.file('Who decides');
        const asked = await ask(desk, 'bob', { key, question: 'May I?', person: 'cara' });

        await desk.lock('cara');

        expect((await questionsOf(desk, key)).open).toMatchObject([{ id: asked.id, for: { handle: 'bob' } }]);
        expect((await queueOf(desk, 'bob')).forYou.questions).toMatchObject([{ id: asked.id }]);
        expect(await rowOf(desk, key, 'bob')).toMatchObject({ question: { for: { handle: 'bob' } } });

        await desk.lock('bob');

        expect((await questionsOf(desk, key)).open).toMatchObject([{ id: asked.id, by: { handle: 'bob' }, for: null }]);
        expect((await queueOf(desk, 'alice')).forYou.questions).toEqual([]);
        expect(await rowOf(desk, key)).toMatchObject({ openQuestions: 1, question: { id: asked.id, for: null } });
      });
    },
  );
});

describe('a question whose asked and asking people are both locked out', () => {
  test.concurrent('is in my_queue of who has the ticket, as Today shows it', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('Who decides', { assignee: 'erin' });
      await desk.file('Somebody else has this', { assignee: 'alice' });
      const asked = await ask(desk, 'bob', { key, question: 'May I?', person: 'cara' });

      await desk.lock('cara');
      expect((await queueOf(desk, 'erin')).forYou).toEqual({ total: 0, questions: [] });
      await desk.lock('bob');

      expect((await queueOf(desk, 'erin')).forYou).toMatchObject({
        total: 1,
        questions: [{ id: asked.id, key, for: null }],
      });
      expect((await queueOf(desk, 'alice')).forYou.questions).toEqual([]);
      expect(await rowOf(desk, key, 'erin')).toMatchObject({ question: { id: asked.id, for: null } });

      const answered = await desk.call('erin', 'add_comment', { key, body: 'Yes', answers: asked.id });
      expect(answered.isError).toBe(false);
      expect((await queueOf(desk, 'erin')).forYou.questions).toEqual([]);
    });
  });
});

describe('what a question and its answer may not do', () => {
  test.concurrent('an answer to anything but a question of the ticket is refused', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('One');
      const other = await desk.file('Two');
      const asked = await ask(desk, 'alice', { key, question: 'May I?' });
      const comment = Commented.parse((await desk.call('alice', 'add_comment', { key: other, body: 'A note.' })).data);

      for (const answers of [asked.id, comment.comment.id, 'no-such-comment']) {
        const refused = await desk.call('alice', 'add_comment', { key: other, body: 'Yes.', answers });
        expect(refused.data).toMatchObject({ error: 'question_not_found' });
        const web = await desk.web('alice', 'POST', `/api/tickets/${other}/comments`, { body: 'Yes.', answers });
        expect([web.status, web.body]).toEqual([404, { error: 'question_not_found' }]);
      }
      const added = Detail.parse((await desk.call('alice', 'get_ticket', { key: other })).data).ticket.comments;
      expect(added.map((entry) => entry.body)).toEqual(['A note.']);
    });
  });

  test.concurrent('a question is not edited, and comments are never questions', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('One');
      const asked = await ask(desk, 'alice', { key, question: 'May I?' });

      const edited = await desk.call('alice', 'edit_comment', { key, commentId: asked.id, body: 'May I now?' });
      const web = await desk.web('alice', 'PATCH', `/api/tickets/${key}/comments/${asked.id}`, { body: 'Now?' });
      const posted = await desk.web('alice', 'POST', `/api/tickets/${key}/comments`, {
        body: 'May I?',
        kind: 'question',
      });
      const written = await desk.call('alice', 'add_comment', { key, body: 'May I?', kind: 'question' });

      expect(edited.data).toMatchObject({ error: 'question_not_editable' });
      expect([web.status, web.body]).toEqual([409, { error: 'question_not_editable' }]);
      expect([posted.status, written.isError]).toEqual([400, true]);
      expect((await questionsOf(desk, key)).open.map((question) => question.text)).toEqual(['May I?']);
    });
  });

  test.concurrent('a question longer than 2,000 characters is refused', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await desk.file('One');

      const long = await desk.call('alice', 'ask_person', { key, question: 'why '.repeat(501) });
      const fits = await desk.call('alice', 'ask_person', { key, question: 'why '.repeat(500) });

      expect([long.isError, fits.isError]).toEqual([true, false]);
      expect(long.text).toContain('Input validation error');
      const row = await rowOf(desk, key);
      expect([row.question?.text.length, row.question?.textCut]).toEqual([300, true]);
    });
  });

  const REFUSED: Record<PrivacyProfile, { text: string; rule: string | null }> = {
    off: { text: 'password=hunter2-hunter2-hunter2 in the config, may I?', rule: 'secret' },
    standard: { text: 'May I refund to DE89370400440532013000?', rule: 'iban' },
    'healthcare-de': { text: 'May I call the customer about the claim of 12.04.2026?', rule: 'date' },
  };

  test.concurrent.for(PRIVACY_PROFILES)(
    '%s refuses its text in a question and in an answer',
    async (privacy, { expect }) => {
      await withDesk(async (desk) => {
        const key = await desk.file('One');
        const { text, rule } = REFUSED[privacy];
        const asked = await ask(desk, 'alice', { key, question: 'May the job be retried?' });

        const question = await desk.call('alice', 'ask_person', { key, question: text });
        const answer = await desk.call('alice', 'add_comment', { key, body: text, answers: asked.id });
        const web = await desk.web('alice', 'POST', `/api/tickets/${key}/comments`, { body: text, answers: asked.id });

        expect(question.data).toMatchObject({ error: 'text_refused', fields: [{ field: 'question', rule }] });
        expect(answer.data).toMatchObject({ error: 'text_refused', fields: [{ field: 'body', rule }] });
        expect(web.status).toBe(422);
        expect((await questionsOf(desk, key)).open.map((open) => open.id)).toEqual([asked.id]);
      }, privacy);
    },
  );

  test.concurrent(
    'a limited connection asks only about its project, a read-only one not at all',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const inside = await desk.file('Till stops', { project: 'KIOSK' });
        const outside = await desk.file('Elsewhere');
        const limited = await desk.client('alice', '/mcp?project=KIOSK');
        const reader = await desk.client('alice', '/mcp?read_only=true');
        const errorsOnly = await desk.client('alice', '/mcp?toolsets=errors');

        const refused = await limited.callTool({ name: 'ask_person', arguments: { key: outside, question: 'May I?' } });
        const asked = await limited.callTool({ name: 'ask_person', arguments: { key: inside, question: 'May I?' } });

        expect(refused.structuredContent).toEqual({ error: 'ticket_not_found' });
        expect(asked.isError ?? false).toBe(false);
        await ask(desk, 'alice', { key: outside, question: 'Elsewhere too?' });
        const inLimit = await limited.callTool({ name: 'my_queue', arguments: {} });
        const forKiosk = await queueOf(desk, 'alice', { project: 'KIOSK' });
        expect(Queue.parse(inLimit.structuredContent).questions.forYou.questions).toMatchObject([{ key: inside }]);
        expect(forKiosk.forYou.questions).toMatchObject([{ key: inside }]);
        expect((await queueOf(desk, 'alice')).forYou.total).toBe(2);
        const [everywhere, readOnly] = [
          (await (await desk.client('alice', '/mcp')).listTools()).tools.map((tool) => tool.name),
          (await reader.listTools()).tools.map((tool) => tool.name),
        ];
        expect(everywhere).toContain('ask_person');
        expect(readOnly).not.toContain('ask_person');
        expect(limited.getInstructions()).toContain('Ask a person with ask_person only when');
        expect(reader.getInstructions()).not.toContain('ask_person');
        expect(errorsOnly.getInstructions()).not.toContain('ask_person');
      });
    },
  );
});
