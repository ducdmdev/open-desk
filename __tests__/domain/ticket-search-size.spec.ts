import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { listTickets, type TicketListQuery } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { defaultProjectId } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, test } from 'vitest';

const TOTAL = 20_000;
const CHUNK = 1_000;
const ERRORS = 15_000;

const OPERATIONS = ['checkout', 'basket', 'voucher', 'login', 'export', 'payment', 'search', 'invoice', 'delivery'];
const FAULTS = ['TypeError', 'CartError', 'PaymentDeclined', 'TimeoutError', 'ValidationError', 'BackupFailed'];
const WORDS = ['slow', 'broken', 'empty', 'wrong', 'missing', 'late', 'twice', 'stuck', 'old', 'lost'];

const pick = <T>(list: readonly T[], index: number): T => {
  const found = list[index % list.length];
  if (found === undefined) throw new Error('nothing to pick');
  return found;
};

async function inChunks<T>(rows: readonly T[], insert: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let at = 0; at < rows.length; at += CHUNK) await insert(rows.slice(at, at + CHUNK));
}

async function seed(deps: TicketDeps, people: readonly string[]): Promise<void> {
  const projectId = await defaultProjectId(deps.db);
  const [initial] = await deps.db
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(eq(workflowStatuses.isInitial, true));
  if (initial === undefined) throw new Error('no initial status');
  const now = deps.clock.nowDate();
  const prints = Array.from({ length: ERRORS }, (_, index) => ({
    id: deps.ids.generate(),
    projectId,
    hash: `hash-${index}`,
    keyParts: {
      service: `shop-${pick(OPERATIONS, index)}-service`,
      kind: 'log' as const,
      codeOrType: pick(FAULTS, index),
      operation: `POST /${pick(OPERATIONS, index)}`,
      messageTemplate: 'could not finish <n>',
    },
    errorCode: null,
    exceptionType: pick(FAULTS, index),
    firstSeenAt: now,
    lastSeenAt: now,
    count: 1,
    createdAt: now,
    createdBy: 'system',
  }));
  await inChunks(prints, (chunk) => deps.db.insert(fingerprints).values(chunk));
  const rows = Array.from({ length: TOTAL }, (_, index) => {
    const error = index < ERRORS;
    const place = pick(OPERATIONS, index);
    return {
      id: deps.ids.generate(),
      number: index + 1,
      key: `DESK-${index + 1}`,
      title: error ? `POST /${place}: ${pick(FAULTS, index)}` : `The ${place} page is ${pick(WORDS, index)}`,
      summary: `Created by ingest from a log error in shop-${place}-service on production.`,
      statusId: initial.id,
      statusSince: now,
      source: error ? ('error' as const) : ('desk' as const),
      evidence: error
        ? {
            excerpt: [
              `Cannot read the ${pick(WORDS, index + 3)} total of order ${index} while the ${place} was open`,
              ...Array.from(
                { length: 6 },
                (__, frame) => `  at handle${frame} (src/${place}/handler.ts:${frame + 10})`,
              ),
            ].join('\n'),
            errorCode: null,
            exceptionType: pick(FAULTS, index),
            traceIds: [],
          }
        : null,
      fingerprintId: error ? (prints[index]?.id ?? null) : null,
      labels: index % 7 === 0 ? ['customer-seen'] : [],
      projectId,
      createdAt: new Date(now.getTime() - index * 60_000),
      createdBy: index % 4 === 0 ? pick(people, Math.floor(index / 7)) : 'system',
    };
  });
  await inChunks(rows, (chunk) => deps.db.insert(tickets).values(chunk));
  await inChunks(
    rows.filter((_, index) => index % 2 === 0),
    (chunk) =>
      deps.db.insert(ticketAssignees).values(
        chunk.map((row) => ({
          id: deps.ids.generate(),
          ticketId: row.id,
          userId: pick(people, Math.floor(row.number / 4)),
          createdAt: now,
          createdBy: 'system',
        })),
      ),
  );
  await inChunks(
    rows.filter((_, index) => index % 5 === 0),
    (chunk) =>
      deps.db.insert(ticketLinks).values(
        chunk.map((row) => ({
          id: deps.ids.generate(),
          ticketId: row.id,
          kind: 'pr' as const,
          url: `https://github.com/acme/shop/pull/${row.number}`,
          number: row.number,
          createdAt: now,
          createdBy: 'system',
        })),
      ),
  );
  await deps.db.execute(sql`analyze`);
}

const QUERIES: readonly string[] = [
  'checkout total',
  'voucher stern',
  'timeouterror invoice',
  'crème missing',
  'payment 1500',
  'zzz nothing',
  'e a',
  'desk-199',
];

describe('a search over 20,000 tickets', () => {
  test.concurrent(
    'finds what a slow way of counting finds, and says how long it took',
    { timeout: 180_000 },
    async ({ expect }) => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        const events = createTicketEvents({ onListenerError: () => undefined });
        const deps: TicketDeps = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
        const people = [
          await insertUser(auth, { login: 'alice', role: 'admin' }),
          await insertUser(auth, { login: 'bstern', role: 'member' }),
          await insertUser(auth, { login: 'zoe', role: 'member' }),
        ];
        await deps.db
          .update(users)
          .set({ displayName: 'Bob Stern' })
          .where(eq(users.id, people[1] ?? ''));
        await seed(deps, people);
        const query: TicketListQuery = {
          sort: 'relevance',
          direction: 'desc',
          limit: 200,
          offset: 0,
          githubVisible: true,
        };
        const slowly = async (words: string[]) => {
          const [row] = await deps.db.execute<{ n: number }>(
            sql`select count(*)::int as n from tickets t
            left join fingerprints f on f.id = t.fingerprint_id
            where ${sql.join(
              words.map((word) => {
                const like = `%${word}%`;
                const number = /^\d+$/.test(word) ? Number(word) : -1;
                return sql`(
                  lower(t.key) like ${like} or lower(t.title) like ${like} or lower(t.summary) like ${like}
                  or lower(split_part(t.evidence ->> 'excerpt', E'\\n  at ', 1)) like ${like}
                  or lower(f.key_parts ->> 'service') like ${like} or lower(f.key_parts ->> 'operation') like ${like}
                  or lower(f.exception_type) like ${like} or lower(array_to_string(t.labels, ' ')) like ${like}
                  or exists (select 1 from ticket_assignees a join users u on u.id = a.user_id
                    where a.ticket_id = t.id and lower(u.handle || ' ' || coalesce(u.display_name, '')) like ${like})
                  or exists (select 1 from users u where u.id = t.created_by
                    and lower(u.handle || ' ' || coalesce(u.display_name, '')) like ${like})
                  or exists (select 1 from ticket_links l where l.ticket_id = t.id and l.number = ${number})
                )`;
              }),
              sql` and `,
            )}`,
          );
          return row?.n ?? 0;
        };
        const expected: Record<string, string[]> = {
          'checkout total': ['checkout', 'total'],
          'voucher stern': ['voucher', 'stern'],
          'timeouterror invoice': ['timeouterror', 'invoice'],
          'crème missing': ['creme', 'missing'],
          'payment 1500': ['payment', '1500'],
          'zzz nothing': ['zzz', 'nothing'],
          'e a': ['e', 'a'],
          'desk-199': ['desk-199'],
        };

        const times: string[] = [];
        for (const text of QUERIES) {
          const started = performance.now();
          const found = await listTickets(deps, { ...query, text });
          times.push(`${text}: ${Math.round(performance.now() - started)} ms, ${found.total} found`);
          expect(found.total, text).toBe(await slowly(expected[text] ?? []));
        }
        console.log(`search over ${TOTAL} tickets: ${times.join('; ')}`);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});
