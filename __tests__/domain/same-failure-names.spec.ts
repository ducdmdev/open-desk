import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type IngestDeps, ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

const TEXT = 'Internal Server Error';
const ORDERS_AT_ONCE = 8;

type Spec = {
  label: string;
  kind: 'log' | 'span';
  trace: number;
  span: number;
  parent?: number;
  type?: string;
  code?: string;
  operation?: string;
  message?: string;
  stack?: string;
  covers?: number;
};

type Outcome = { names: string[]; count: number };
type Group = { codes: Set<string>; types: Set<string>; count: number };

async function withDesk(run: (deps: IngestDeps) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const deps: IngestDeps = {
      db: auth.db,
      clock: mutableClock(auth.clock, auth.clock.parseIso('2026-11-13T10:00:00Z')),
      ids: auth.ids,
      sourceKinds: auth.sourceKinds,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
      newTicketsPerHour: 1_000_000,
    };
    await insertErrorSource(deps, 'staging', {
      environmentTag: 'development',
      environment: 'staging',
      payload: 'redacted',
    });
    await run(deps);
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const hex = (value: number, width: number): string => value.toString(16).padStart(width, '0');

function eventOf(spec: Spec, run: number) {
  return {
    source: spec.kind === 'log' ? 'logs' : 'traces',
    kind: spec.kind,
    naturalKey: `${run}|${spec.label}`,
    rawDigest: 'c'.repeat(64),
    occurredAt: '2026-11-13T09:59:00Z',
    service: `shop-${run}`,
    serviceVersion: '2.4.1',
    environment: 'development',
    level: 'error',
    operation: spec.operation ?? null,
    errorCode: spec.code ?? null,
    exceptionType: spec.type ?? null,
    message: spec.message ?? TEXT,
    stacktrace: spec.stack ?? null,
    traceId: `${hex(run, 24)}${hex(spec.trace, 8)}`,
    spanId: hex(spec.span, 16),
    ancestorSpanIds: spec.parent === undefined ? [] : [hex(spec.parent, 16)],
    coveredSpanIds: spec.covers === undefined ? [] : [hex(spec.covers, 16)],
  };
}

async function ingest(deps: IngestDeps, events: readonly unknown[]): Promise<void> {
  const result = await ingestEvents(deps, { errorSourceKey: 'staging', events });
  if (result.status !== 'ok' || result.accepted !== events.length) throw new Error(JSON.stringify(result));
}

async function outcomes(deps: IngestDeps): Promise<Map<string, Outcome[]>> {
  const prints = await deps.db.select().from(fingerprints);
  const rows = await deps.db
    .select({ id: tickets.id, fingerprintId: tickets.fingerprintId, canonical: tickets.canonicalTicketId })
    .from(tickets);
  const events = await deps.db
    .select({
      fingerprintId: errorEvents.fingerprintId,
      type: errorEvents.exceptionType,
      code: errorEvents.errorCode,
    })
    .from(errorEvents);
  const roots = new Map(rows.map((row) => [row.fingerprintId, row.canonical ?? row.id]));
  const services = new Map<string, Map<string, Group>>();
  for (const print of prints) {
    const groups = services.get(print.keyParts.service) ?? new Map<string, Group>();
    services.set(print.keyParts.service, groups);
    const root = roots.get(print.id) ?? print.id;
    const group = groups.get(root) ?? { codes: new Set<string>(), types: new Set<string>(), count: 0 };
    for (const event of events.filter((item) => item.fingerprintId === print.id)) {
      if (event.code !== null) group.codes.add(event.code);
      if (event.type !== null) group.types.add(event.type);
    }
    group.count += print.count;
    groups.set(root, group);
  }
  return new Map(
    [...services].map(([service, groups]) => [
      service,
      [...groups.values()]
        .map((group) => ({ names: [...(group.codes.size > 0 ? group.codes : group.types)].sort(), count: group.count }))
        .sort((left, right) => left.names.join().localeCompare(right.names.join()) || left.count - right.count),
    ]),
  );
}

function orders<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) => orders(items.filter((_, at) => at !== index)).map((rest) => [item, ...rest]));
}

type Mode = 'one by one' | 'in one request';

type Takes = (index: number, mode: Mode) => boolean;

const EVERY_ORDER: Takes = () => true;
const EVERY_ORDER_IN_ONE_OF_THE_MODES: Takes = (index, mode) => index % 2 === (mode === 'one by one' ? 0 : 1);
const A_SPREAD_OF_ORDERS: Takes = (index) => index % 11 === 0;

type Choice = { first?: readonly Spec[]; takes?: Takes };

async function everyOrder(
  deps: IngestDeps,
  reports: readonly Spec[],
  modes: readonly Mode[],
  judge: (found: Outcome[]) => boolean,
  { first = [], takes = reports.length < 5 ? EVERY_ORDER : EVERY_ORDER_IN_ONE_OF_THE_MODES }: Choice = {},
): Promise<string[]> {
  const all = orders(reports);
  const runs = modes.flatMap((mode) =>
    all.filter((_, index) => takes(index, mode)).map((order) => ({ mode, order: [...first, ...order] })),
  );
  const queue = runs.entries();
  const deliver = async (): Promise<void> => {
    for (const [run, { mode, order }] of queue) {
      const events = order.map((spec) => eventOf(spec, run));
      if (mode === 'in one request') await ingest(deps, events);
      else for (const event of events) await ingest(deps, [event]);
    }
  };
  await Promise.all(Array.from({ length: ORDERS_AT_ONCE }, deliver));
  const found = await outcomes(deps);
  return runs.flatMap(({ mode, order }, run) => {
    const got = found.get(`shop-${run}`) ?? [];
    return judge(got) ? [] : [`${mode}: ${order.map((spec) => spec.label).join(', ')} -> ${JSON.stringify(got)}`];
  });
}

const same = (expected: Outcome[]) => (found: Outcome[]) => JSON.stringify(found) === JSON.stringify(expected);

const span = (label: string, trace: number, type: string, more: Partial<Spec> = {}): Spec => ({
  label,
  kind: 'span',
  trace,
  span: trace * 10 + 1,
  type,
  operation: `POST /${type}`,
  ...more,
});

const bare = (label: string, trace: number, more: Partial<Spec> = {}): Spec => ({
  label,
  kind: 'log',
  trace,
  span: trace * 10 + 1,
  ...more,
});

const PAY = span('span a', 1, 'PayError');
const STOCK = span('span b', 2, 'StockError');
const PAY_AGAIN = span('span c', 3, 'PayError');
const STOCK_CODE: Spec = { label: 'span b', kind: 'span', trace: 2, span: 21, code: 'E_STOCK', operation: 'stock' };

const BOTH: Mode[] = ['one by one', 'in one request'];

const EXACT: { name: string; reports: Spec[]; expected: Outcome[]; textTicket?: 'may stay empty' }[] = [
  {
    name: 'two failures, each with a log that names nothing',
    reports: [PAY, bare('log a', 1), STOCK, bare('log b', 2)],
    expected: [
      { names: ['PayError'], count: 1 },
      { names: ['StockError'], count: 1 },
    ],
  },
  {
    name: 'a third failure of the first name without a log',
    textTicket: 'may stay empty',
    reports: [PAY, bare('log a', 1), STOCK, bare('log b', 2), PAY_AGAIN],
    expected: [
      { names: ['PayError'], count: 2 },
      { names: ['StockError'], count: 1 },
    ],
  },
  {
    name: 'a code against an exception type',
    reports: [PAY, bare('log a', 1), STOCK_CODE, bare('log b', 2)],
    expected: [
      { names: ['E_STOCK'], count: 1 },
      { names: ['PayError'], count: 1 },
    ],
  },
  {
    name: 'one name at two places',
    reports: [PAY, bare('log a', 1), span('span b', 2, 'PayError', { operation: 'GET /stock' }), bare('log b', 2)],
    expected: [
      { names: ['PayError'], count: 1 },
      { names: ['PayError'], count: 1 },
    ],
  },
];

const EACH_MODE = EXACT.flatMap((spec) => BOTH.map((mode) => ({ ...spec, mode })));
const THREE_WITH_LOGS = [PAY, bare('log a', 1), STOCK, bare('log b', 2), PAY_AGAIN, bare('log c', 3)];

describe('a text that several failures share', () => {
  test.concurrent.for(EACH_MODE)(
    'leaves every failure in a ticket of its own, $mode: $name',
    { timeout: 120_000 },
    async ({ reports, expected, textTicket, mode }, { expect }) => {
      await withDesk(async (deps) => {
        const wrong = await everyOrder(deps, reports, [mode], (found) =>
          same(expected)(textTicket === undefined ? found : named(found)),
        );

        expect(wrong.slice(0, 5)).toEqual([]);
      });
    },
  );

  test.concurrent.for(THREE_WITH_LOGS)(
    'counts every one of three failures once when each has a log, in a spread of the orders starting with $label',
    { timeout: 120_000 },
    async (first, { expect }) => {
      await withDesk(async (deps) => {
        const rest = THREE_WITH_LOGS.filter((report) => report !== first);
        const expected = same([
          { names: ['PayError'], count: 2 },
          { names: ['StockError'], count: 1 },
        ]);

        const wrong = await everyOrder(deps, rest, ['in one request'], (found) => expected(named(found)), {
          first: [first],
          takes: A_SPREAD_OF_ORDERS,
        });

        expect(wrong.slice(0, 5)).toEqual([]);
      });
    },
  );

  test.concurrent.for(BOTH)(
    'mixes no names when a third trace only logged the text, %s',
    { timeout: 120_000 },
    async (mode, { expect }) => {
      await withDesk(async (deps) => {
        const reports = [PAY, bare('log a', 1), STOCK, bare('log b', 2), bare('log c', 3)];

        const wrong = await everyOrder(deps, reports, [mode], (found) => {
          const named = found.filter((ticket) => ticket.names.length > 0);
          const total = found.reduce((sum, ticket) => sum + ticket.count, 0);
          return (
            total === 3 &&
            JSON.stringify(named.map((ticket) => ticket.names)) === '[["PayError"],["StockError"]]' &&
            named.every((ticket) => ticket.count >= 1)
          );
        });

        expect(wrong.slice(0, 5)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'keeps both names apart when the failures share one trace, in every order',
    { timeout: 120_000 },
    async ({ expect }) => {
      await withDesk(async (deps) => {
        const reports = [
          PAY,
          bare('log a', 1),
          span('span b', 1, 'StockError', { span: 12 }),
          bare('log b', 1, { span: 12 }),
        ];

        const wrong = await everyOrder(deps, reports, BOTH, (found) => {
          const named = found.filter((ticket) => ticket.names.length > 0);
          return (
            JSON.stringify(named.map((ticket) => ticket.names)) === '[["PayError"],["StockError"]]' &&
            named.every((ticket) => ticket.count >= 1)
          );
        });

        expect(wrong.slice(0, 5)).toEqual([]);
      });
    },
  );
});

const APART: { name: string; reports: Spec[]; expected: Outcome[] }[] = [
  {
    name: 'a log that names one type does not group the tickets of two codes',
    reports: [
      span('span a', 1, 'PayError', { code: 'E_ONE', operation: 'card' }),
      span('span b', 1, 'PayError', { code: 'E_TWO', operation: 'bank', span: 12 }),
      bare('log', 1, { type: 'PayError', span: 13 }),
    ],
    expected: [
      { names: ['E_ONE'], count: 1 },
      { names: ['E_TWO'], count: 1 },
    ],
  },
  {
    name: 'a log with only a code stays out of the ticket of an exception type',
    reports: [PAY, bare('log', 1, { code: 'E_STOCK' })],
    expected: [
      { names: ['E_STOCK'], count: 1 },
      { names: ['PayError'], count: 1 },
    ],
  },
  {
    name: 'two failures reported for one span do not share its log',
    reports: [span('stock', 1, 'StockError'), bare('log', 1), span('pay', 1, 'PayError')],
    expected: [
      { names: ['PayError'], count: 1 },
      { names: ['StockError'], count: 1 },
    ],
  },
  {
    name: 'a log with an exception type stays apart from a span of another one and its log',
    reports: [span('span', 1, 'StockError'), bare('log', 1), bare('typed log', 1, { type: 'PayError' })],
    expected: [
      { names: ['PayError'], count: 1 },
      { names: ['StockError'], count: 1 },
    ],
  },
  {
    name: 'a failed span without a word is not taken for a failure logged in another span',
    reports: [
      bare('log', 1, { type: 'PayError' }),
      { label: 'silent', kind: 'span', trace: 1, span: 12, operation: 'GET /stock', message: '' },
    ],
    expected: [
      { names: [], count: 1 },
      { names: ['PayError'], count: 1 },
    ],
  },
  {
    name: 'a short text inside a longer one of another span is another failure',
    reports: [
      span('span', 1, 'PayError', { message: 'payment gateway: connection refused' }),
      bare('log', 1, { message: 'connection refused', span: 12 }),
    ],
    expected: [
      { names: [], count: 1 },
      { names: ['PayError'], count: 1 },
    ],
  },
];

describe('other ways one failure could take in another', () => {
  test.concurrent.for(APART)('$name, in every order', async ({ reports, expected }, { expect }) => {
    await withDesk(async (deps) => {
      const wrong = await everyOrder(deps, reports, BOTH, same(expected));

      expect(wrong.slice(0, 5)).toEqual([]);
    });
  });

  test.concurrent(
    'a log alone is not counted on one failure when another used its message without any log',
    async () => {
      await withDesk(async (deps) => {
        const before = orders([PAY, bare('log a', 1), STOCK]);

        for (const [run, order] of before.entries()) {
          for (const report of [...order, bare('log c', 3), bare('log d', 4)]) {
            await ingest(deps, [eventOf(report, run)]);
          }
        }

        const found = await outcomes(deps);
        for (const run of before.keys()) {
          expect(found.get(`shop-${run}`)).toEqual([
            { names: [], count: 2 },
            { names: ['PayError'], count: 1 },
            { names: ['StockError'], count: 1 },
          ]);
        }
      });
    },
  );

  test.concurrent('a text two failures wrap differently is not counted on either of them alone', async () => {
    await withDesk(async (deps) => {
      const short = 'connection refused';
      const before = orders([
        span('span a', 1, 'PayError', { message: `payment gateway: ${short}` }),
        bare('log a', 1, { message: short }),
        span('span b', 2, 'MailError', { message: `mail relay: ${short}` }),
        bare('log b', 2, { message: short }),
      ]);

      for (const [run, order] of before.entries()) {
        for (const report of [...order, bare('log c', 3, { message: short })]) {
          await ingest(deps, [eventOf(report, run)]);
        }
      }

      const found = await outcomes(deps);
      for (const run of before.keys()) {
        expect(named(found.get(`shop-${run}`) ?? [])).toEqual([
          { names: [], count: 1 },
          { names: ['MailError'], count: 1 },
          { names: ['PayError'], count: 1 },
        ]);
      }
    });
  });

  test.concurrent('an alias never takes a report into the ticket of another exception type', async () => {
    await withDesk(async (deps) => {
      const reports = [
        span('span', 1, 'PayError', { code: 'E_ONE', operation: 'pay' }),
        bare('log a', 1, { type: 'PayError', code: 'E_ONE' }),
        bare('log b', 2, { type: 'MailError', code: 'E_ONE' }),
      ];

      for (const report of reports) await ingest(deps, [eventOf(report, 0)]);

      const prints = await deps.db.select().from(fingerprints);
      expect(prints.map((print) => [print.exceptionType, print.count]).sort()).toEqual([
        ['MailError', 1],
        ['PayError', 1],
      ]);
    });
  });

  test.concurrent('a ticket a log opened for a failure that has one already is grouped under it', async () => {
    await withDesk(async (deps) => {
      for (const report of [PAY_AGAIN, bare('log a', 1), PAY]) await ingest(deps, [eventOf(report, 0)]);

      expect((await outcomes(deps)).get('shop-0')).toEqual([{ names: ['PayError'], count: 2 }]);
      const rows = await deps.db.select({ canonical: tickets.canonicalTicketId }).from(tickets);
      expect(rows.filter((row) => row.canonical === null)).toHaveLength(1);
      expect(rows).toHaveLength(2);
    });
  });

  test.concurrent('the ticket of a text that two failures share is never taken over by a third', async () => {
    await withDesk(async (deps) => {
      const third = span('span c', 3, 'DbError');
      const reports = [PAY, bare('log a', 1), STOCK, bare('log b', 2), bare('log c', 3), third, bare('log d', 4)];

      for (const report of reports) await ingest(deps, [eventOf(report, 0)]);

      expect((await outcomes(deps)).get('shop-0')).toEqual([
        { names: [], count: 1 },
        { names: ['DbError'], count: 1 },
        { names: ['PayError'], count: 1 },
        { names: ['StockError'], count: 1 },
      ]);
    });
  });

  test.concurrent.for([
    {
      name: 'at another place',
      operation: 'GET /elsewhere',
      expected: [
        { names: ['PayError'], count: 1 },
        { names: ['PayError'], count: 1 },
      ],
    },
    { name: 'at the same place', operation: 'POST /PayError', expected: [{ names: ['PayError'], count: 2 }] },
  ])(
    'a log lent to a failure elsewhere in the trace goes back to its own span, $name',
    async ({ operation, expected }, { expect }) => {
      await withDesk(async (deps) => {
        const reports = [PAY, bare('log', 1), span('span there', 1, 'PayError', { span: 12, operation })];

        const wrong = await everyOrder(deps, reports, BOTH, same(expected));

        expect(wrong.slice(0, 5)).toEqual([]);
      });
    },
  );

  test.concurrent('a failed span without a word joins the failure logged in it or below it', async () => {
    await withDesk(async (deps) => {
      const silent: Spec = { label: 'silent', kind: 'span', trace: 1, span: 11, operation: 'GET /pay', message: '' };
      const here = [bare('log', 1, { type: 'PayError' }), silent];
      const below = [bare('log', 1, { type: 'PayError', span: 13 }), { ...silent, covers: 13 }];

      for (const [run, reports] of [here, below].entries()) {
        for (const report of reports) await ingest(deps, [eventOf(report, run)]);
      }

      const found = await outcomes(deps);
      expect(found.get('shop-0')).toEqual([{ names: ['PayError'], count: 1 }]);
      expect(found.get('shop-1')).toEqual([{ names: ['PayError'], count: 1 }]);
    });
  });

  test.concurrent('a text that wraps the other, written in the same span, is still the same failure', async () => {
    await withDesk(async (deps) => {
      const reports = [
        span('span', 1, 'PayError', { message: 'payment gateway: connection refused' }),
        bare('log', 1, { message: 'connection refused' }),
      ];

      const wrong = await everyOrder(deps, reports, BOTH, same([{ names: ['PayError'], count: 1 }]));

      expect(wrong).toEqual([]);
    });
  });
});

function named(found: Outcome[]): Outcome[] {
  return found.filter((ticket) => ticket.names.length > 0 || ticket.count > 0);
}

describe('many traces with the same text', () => {
  test.concurrent('count every failure once on the ticket of its name when they arrive at once', async () => {
    await withDesk(async (deps) => {
      for (let run = 0; run < 8; run += 1) {
        const traces = Array.from({ length: 12 }, (_, index) => index + 1);
        const reports = traces.flatMap((trace) => [
          span(`span ${trace}`, trace, trace % 2 === 0 ? 'PayError' : 'StockError'),
          bare(`log ${trace}`, trace),
        ]);
        const sent = run % 2 === 0 ? reports : [...reports].reverse();

        await Promise.all(sent.map((report) => ingest(deps, [eventOf(report, run)])));

        expect(named((await outcomes(deps)).get(`shop-${run}`) ?? [])).toEqual([
          { names: ['PayError'], count: 6 },
          { names: ['StockError'], count: 6 },
        ]);
      }
    });
  });

  test.concurrent.for(['log first', 'span first', 'logs in the outer span'])(
    'a loop under one trace id counts each item on the ticket of its name: %s',
    async (shape, { expect }) => {
      await withDesk(async (deps) => {
        const items = Array.from({ length: 20 }, (_, index) => index);
        const reports = items.flatMap((item) => {
          const own = { span: 100 + item };
          const pair = [
            bare(`log ${item}`, 1, shape === 'logs in the outer span' ? { span: 1 } : own),
            span(`span ${item}`, 1, item % 3 === 0 ? 'StockError' : 'PayError', own),
          ];
          return shape === 'span first' ? pair.reverse() : pair;
        });

        await ingest(
          deps,
          reports.map((report) => eventOf(report, 0)),
        );

        const found = (await outcomes(deps)).get('shop-0') ?? [];
        const ofNames = found.filter((ticket) => ticket.names.length > 0);
        expect(ofNames).toEqual([
          { names: ['PayError'], count: 13 },
          { names: ['StockError'], count: 7 },
        ]);
        expect(found.reduce((sum, ticket) => sum + ticket.count, 0)).toBeLessThanOrEqual(21);
      });
    },
  );

  test.concurrent('a muted ticket of the text does not silence the failure that names itself later', async () => {
    await withDesk(async (deps) => {
      await ingest(deps, [eventOf(bare('log', 1), 0)]);
      await deps.db.update(fingerprints).set({ muted: true });

      await ingest(deps, [eventOf(PAY, 0)]);

      const prints = await deps.db.select().from(fingerprints).orderBy(fingerprints.createdAt, fingerprints.id);
      expect(prints.map((print) => [print.exceptionType, print.muted, print.count])).toEqual(
        expect.arrayContaining([
          [null, true, 0],
          ['PayError', false, 1],
        ]),
      );
      expect(await deps.db.select({ id: tickets.id }).from(tickets)).toHaveLength(2);
    });
  });
});
