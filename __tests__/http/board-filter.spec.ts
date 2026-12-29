import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { defaultProjectId } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps, type TestDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { z } from 'zod';

type Person = 'alice' | 'bob';

type Seeded = {
  count: number;
  old?: true;
  status?: 'backlog' | 'closed' | 'archived';
  severity?: 'S1' | 'S2' | 'S3';
  source?: 'desk' | 'error' | 'github';
  type?: 'bug' | 'task';
  assignee?: Person;
  by?: Person;
  labels?: string[];
  environments?: string[];
  muted?: true;
  grouped?: true;
  title?: string;
};

const RECENT: Seeded = { count: 2_000, severity: 'S3', source: 'desk', type: 'task', assignee: 'alice' };

const OLD: readonly Seeded[] = [
  { count: 5, old: true, severity: 'S1', source: 'error', environments: ['prod'] },
  { count: 2, old: true, severity: 'S1', status: 'closed', source: 'error', environments: ['production'] },
  { count: 3, old: true, severity: 'S3', source: 'github', assignee: 'bob', labels: ['Customer Seen'] },
  { count: 4, old: true, severity: 'S3', source: 'desk', type: 'bug', by: 'bob', title: 'Voucher total is wrong' },
  { count: 2, old: true, severity: 'S3', source: 'error', muted: true, environments: ['prod', 'production'] },
  { count: 1, old: true, severity: 'S2', source: 'desk', grouped: true, labels: ['Customer Seen'] },
  { count: 1, old: true, severity: 'S2', source: 'desk', status: 'archived', environments: ['prod'] },
];

const SEEDS: readonly Seeded[] = [RECENT, ...OLD];

const onBoard = (seed: Seeded) => seed.grouped !== true && seed.status !== 'archived';

const counted = (wanted: (seed: Seeded) => boolean) =>
  SEEDS.filter((seed) => onBoard(seed) && wanted(seed)).reduce((sum, seed) => sum + seed.count, 0);

const Choices = z.object({
  severity: z.record(z.string(), z.number()),
  priority: z.record(z.string(), z.number()),
  kind: z.object({ error: z.number(), bug: z.number(), issue: z.number(), filed: z.number() }),
  who: z.object({ nobody: z.number(), people: z.record(z.string(), z.number()) }),
  by: z.record(z.string(), z.number()),
  label: z.array(z.object({ name: z.string(), count: z.number() })),
  environment: z.array(z.object({ project: z.string(), values: z.array(z.string()), count: z.number() })),
  muted: z.number(),
});

const Listed = z.object({
  total: z.number(),
  statusTotals: z.record(z.string(), z.number()).nullish(),
  tickets: z.array(z.object({ key: z.string(), status: z.object({ key: z.string() }) })),
});

async function seed(deps: TestDeps, people: Readonly<Record<Person, string>>): Promise<void> {
  const projectId = await defaultProjectId(deps.db);
  const statuses = new Map(
    (await deps.db.select({ id: workflowStatuses.id, key: workflowStatuses.key }).from(workflowStatuses)).map(
      (status) => [status.key, status.id],
    ),
  );
  const now = deps.clock.nowDate();
  const monthAgo = new Date(now.getTime() - 30 * 86_400_000);
  const prints: (typeof fingerprints.$inferInsert)[] = [];
  const rows: (typeof tickets.$inferInsert)[] = [];
  const held: (typeof ticketAssignees.$inferInsert)[] = [];
  const grouped: { id: string; under: string }[] = [];
  let number = 0;
  for (const found of SEEDS) {
    for (let at = 0; at < found.count; at += 1) {
      number += 1;
      const id = deps.ids.generate();
      const fingerprintId = found.muted === true ? deps.ids.generate() : null;
      if (fingerprintId !== null) {
        prints.push({
          id: fingerprintId,
          projectId,
          hash: `muted-${number}`,
          keyParts: { service: 'shop', kind: 'log', codeOrType: 'TypeError', operation: null, messageTemplate: 'x' },
          muted: true,
          firstSeenAt: now,
          lastSeenAt: now,
          createdAt: now,
          createdBy: 'system',
        });
      }
      const statusId = statuses.get(found.status ?? 'backlog');
      if (statusId === undefined) throw new Error(`no status ${found.status}`);
      const changed = found.old === true ? monthAgo : now;
      rows.push({
        id,
        number,
        key: `DESK-${number}`,
        title: found.title ?? `Ticket ${number}`,
        statusId,
        statusSince: changed,
        severity: found.severity ?? null,
        source: found.source ?? 'desk',
        type: found.type ?? null,
        labels: found.labels ?? [],
        environments: found.environments ?? [],
        fingerprintId,
        projectId,
        createdAt: changed,
        createdBy: found.by === undefined ? 'system' : people[found.by],
        updatedAt: changed,
      });
      if (found.assignee !== undefined) {
        held.push({
          id: deps.ids.generate(),
          ticketId: id,
          userId: people[found.assignee],
          createdAt: now,
          createdBy: 'system',
        });
      }
      if (found.grouped === true) grouped.push({ id, under: rows[0]?.id ?? id });
    }
  }
  if (prints.length > 0) await deps.db.insert(fingerprints).values(prints);
  for (let at = 0; at < rows.length; at += 500) await deps.db.insert(tickets).values(rows.slice(at, at + 500));
  for (let at = 0; at < held.length; at += 500) await deps.db.insert(ticketAssignees).values(held.slice(at, at + 500));
  for (const entry of grouped) {
    await deps.db.update(tickets).set({ canonicalTicketId: entry.under }).where(eq(tickets.id, entry.id));
  }
}

type Api = { people: Readonly<Record<Person, string>>; get(path: string): Promise<{ status: number; body: unknown }> };

async function openBoard(): Promise<Api & { close(): Promise<void> }> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  const close = async () => {
    await scope.dispose();
    await database.dispose();
  };
  try {
    const deps = await resolveAuthDeps(scope);
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents: createTicketEvents({ onListenerError: () => undefined }),
      projectAccess: everyProject,
    });
    const alice = await insertUser(deps, { login: 'alice', role: 'admin' });
    const people = { alice, bob: await insertUser(deps, { login: 'bob', role: 'member' }) };
    await seed(deps, people);
    const headers = { authorization: `Bearer ${await mintTokenFor(deps, alice)}` };
    return {
      people,
      close,
      get: async (path) => {
        const response = await app.request(path, { headers });
        return { status: response.status, body: await response.json() };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

let board: Awaited<ReturnType<typeof openBoard>>;

beforeAll(async () => {
  board = await openBoard();
});

afterAll(async () => {
  await board.close();
});

const choicesOf = async (api: Api, query = '') =>
  Choices.parse((await api.get(`/api/tickets/choices?view=board${query}`)).body);

const listedBy = async (api: Api, query: string) =>
  Listed.parse((await api.get(`/api/tickets?view=board&sort=updated&direction=desc&limit=200${query}`)).body);

describe('the choices of a board filter on a desk with more than 2,000 tickets', () => {
  test.concurrent('count every ticket of the board, not only the 2,000 changed last', async ({ expect }) => {
    const found = await choicesOf(board);

    expect(found.severity).toEqual({
      S1: counted((seed) => seed.severity === 'S1'),
      S3: counted((seed) => seed.severity === 'S3'),
    });
    expect(found.kind).toEqual({
      error: counted((seed) => seed.source === 'error'),
      bug: counted((seed) => seed.source === 'desk' && seed.type === 'bug'),
      issue: counted((seed) => seed.source === 'github'),
      filed: counted((seed) => seed.source === 'desk'),
    });
    expect(found.who).toEqual({
      nobody: counted((seed) => seed.assignee === undefined && seed.status !== 'closed'),
      people: { [board.people.alice]: RECENT.count, [board.people.bob]: 3 },
    });
    expect(found.by).toEqual({ [board.people.bob]: 4 });
    expect(found.label).toEqual([{ name: 'Customer Seen', count: 3 }]);
    expect([...found.environment].sort((left, right) => left.values.join().localeCompare(right.values.join()))).toEqual(
      [
        { project: 'DESK', values: ['prod'], count: 5 },
        { project: 'DESK', values: ['prod', 'production'], count: 2 },
        { project: 'DESK', values: ['production'], count: 2 },
      ],
    );
    expect(found.muted).toBe(2);
  });

  test.concurrent('count each choice under every other part of the filter, not under its own', async ({ expect }) => {
    const urgent = await choicesOf(board, '&severity=S1');
    const unheld = await choicesOf(board, '&assignee=nobody&source=error');

    expect(urgent.severity).toEqual({ S1: 7, S3: counted((seed) => seed.severity === 'S3') });
    expect(urgent.who).toEqual({ nobody: 5, people: {} });
    expect(urgent.kind).toEqual({ error: 7, bug: 0, issue: 0, filed: 0 });
    expect(unheld.who).toEqual({ nobody: 7, people: {} });
    expect(unheld.kind).toEqual({ error: 7, bug: 4, issue: 0, filed: 4 });
    expect(unheld.severity).toEqual({ S1: 5, S3: 2 });
  });

  test.concurrent('count what the words find', async ({ expect }) => {
    const found = await choicesOf(board, '&text=voucher');

    expect(found.severity).toEqual({ S3: 4 });
    expect(found.kind).toEqual({ error: 0, bug: 4, issue: 0, filed: 4 });
    expect(found.by).toEqual({ [board.people.bob]: 4 });
  });
});

describe('a filtered board list on a desk with more than 2,000 tickets', () => {
  test.concurrent('takes the open tickets nobody has, and only bugs', async ({ expect }) => {
    const unheld = await listedBy(board, '&severity=S1&assignee=nobody');
    const all = await listedBy(board, '&severity=S1&assignee=none');
    const bugs = await listedBy(board, '&source=desk&type=bug');

    expect([unheld.total, unheld.statusTotals]).toEqual([5, { backlog: 5 }]);
    expect([all.total, all.statusTotals]).toEqual([7, { backlog: 5, closed: 2 }]);
    expect(bugs.total).toBe(4);
  });

  test.concurrent('takes an environment by every name a project gives it', async ({ expect }) => {
    const byName = await listedBy(board, '&environment=production');
    const byEvery = await listedBy(board, '&environment=production&place=DESK:prod');
    const elsewhere = await listedBy(board, '&environment=production&place=OTHER:prod');
    const choices = await choicesOf(board, '&environment=production&place=DESK:prod&severity=S1');

    expect(byName.total).toBe(4);
    expect(byEvery.total).toBe(9);
    expect(elsewhere.total).toBe(4);
    expect(choices.severity).toEqual({ S1: 7, S3: 2 });
  });

  test.concurrent('refuses a place without a project', async ({ expect }) => {
    const list = await board.get('/api/tickets?view=board&environment=production&place=prod');
    const choices = await board.get('/api/tickets/choices?view=board&place=:prod');

    expect([list.status, choices.status]).toEqual([400, 400]);
  });
});
