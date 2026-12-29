import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { detachTicket } from '@desk/domain/canonical-tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { type OtlpDesk, type OtlpTicket, withOtlpDesk } from '@tests/fixtures/otlp-desk.ts';
import {
  jsonLog,
  jsonSpan,
  logsDocument,
  SHOP,
  type SpanSpec,
  stackOf,
  tracesDocument,
} from '@tests/fixtures/otlp-documents.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const failure = {
  type: 'OrderLookupError',
  message: 'relation "orders" does not exist',
  stack: stackOf('queryOrders', 'loadOrder', 'showOrder'),
};

type Level = 'route' | 'service' | 'db';

type Batch = readonly Level[] | 'log';

function levels(trace: number, nanos: bigint): Record<Level, SpanSpec> {
  const base = { trace, exception: failure, status: failure.message, nanos };
  return {
    route: { ...base, span: trace * 10 + 1, name: 'GET /orders/:id' },
    service: { ...base, span: trace * 10 + 2, parent: trace * 10 + 1, name: 'OrderService.load' },
    db: { ...base, span: trace * 10 + 3, parent: trace * 10 + 2, name: 'SELECT orders' },
  };
}

function orderLog(trace: number, nanos: bigint) {
  return { trace, span: trace * 10 + 1, body: 'Order could not be loaded', exception: failure, nanos };
}

function now(desk: OtlpDesk): bigint {
  return desk.h.clock.now().epochNanoseconds;
}

async function sendBatches(desk: OtlpDesk, token: string, trace: number, batches: readonly Batch[]): Promise<void> {
  const spans = levels(trace, now(desk));
  for (const batch of batches) {
    const answer =
      batch === 'log'
        ? await desk.json(token, 'logs', logsDocument([jsonLog(orderLog(trace, now(desk)))]))
        : await desk.json(token, 'traces', tracesDocument(batch.map((level) => jsonSpan(spans[level]))));
    if (answer.status !== 200 || answer.text !== '{}') throw new Error(`${answer.status} ${answer.text}`);
  }
}

const shown = (all: OtlpTicket[]) => all.filter((ticket) => ticket.canonical === null);

const ORDERS: { name: string; batches: Batch[] }[] = [
  { name: 'all spans, then the log', batches: [['db', 'service', 'route'], 'log'] },
  { name: 'the log, then all spans', batches: ['log', ['db', 'service', 'route']] },
  { name: 'each span alone, then the log', batches: [['db'], ['service'], ['route'], 'log'] },
  { name: 'the log, then two spans, then the route', batches: ['log', ['db', 'service'], ['route']] },
  { name: 'the query alone, then the log, then the rest', batches: [['db'], 'log', ['service', 'route']] },
];

describe('one failure that reports several times', () => {
  test.concurrent.for(ORDERS)('is one ticket with count 1: $name', async ({ batches }, { expect }) => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');

      await sendBatches(desk, token, 1, batches);

      const all = await desk.tickets();
      expect(shown(all).map((ticket) => [ticket.count, ticket.exceptionType])).toEqual([[1, 'OrderLookupError']]);
      expect(shown(all)[0]?.excerpt).toContain('at queryOrders (src/orders.ts:10)');
    });
  });

  test.concurrent('counts 30 failures as 30 on one ticket, whatever way their reports are split', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');

      for (let trace = 1; trace <= 30; trace += 1) {
        const order = ORDERS[(trace * 7) % ORDERS.length];
        await sendBatches(desk, token, trace, order?.batches ?? []);
      }

      const all = await desk.tickets();
      expect(shown(all).map((ticket) => ticket.count)).toEqual([30]);
      expect(all.filter((ticket) => ticket.canonical !== null).length).toBeLessThanOrEqual(1);
    });
  });

  test.concurrent(
    'groups two tickets once the span between them arrives, and not again after they were ungrouped',
    async () => {
      await withOtlpDesk(async (desk) => {
        const { token } = await desk.create('shop-otlp');
        const split: Batch[] = [['db'], ['route'], ['service']];
        await sendBatches(desk, token, 1, split);
        const grouped = (await desk.h.db.query.tickets.findMany()).filter(
          (ticket) => ticket.canonicalTicketId !== null,
        );
        expect(grouped).toHaveLength(1);
        await detachTicket(
          { db: desk.h.db, clock: desk.h.clock, ids: desk.h.auth.ids, access: SYSTEM_ACCESS },
          {
            ticketId: grouped[0]?.id ?? '',
            reason: 'two problems',
            actor: SYSTEM_JOB_ACTOR,
          },
        );

        await sendBatches(desk, token, 2, split);

        expect((await desk.tickets()).map((ticket) => ticket.canonical)).toEqual([null, null]);
      });
    },
  );

  test.concurrent('links two batches through a span between them that succeeded', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const spans = levels(1, now(desk));
      const { exception: _exception, status: _status, ...ran } = spans.service;
      const passing = { ...ran, failed: false };

      await desk.json(token, 'traces', tracesDocument([jsonSpan(spans.db)]));
      await desk.json(token, 'traces', tracesDocument([jsonSpan(passing), jsonSpan(spans.route)]));

      expect((await desk.tickets()).map((ticket) => ticket.count)).toEqual([1]);
    });
  });

  test.concurrent('joins a silent HTTP 500 of the server span to the failure below it', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const spans = levels(1, now(desk));
      const server = {
        trace: 1,
        span: 11,
        name: 'GET',
        attributes: { 'error.type': '500', 'http.route': '/orders/:id' },
        nanos: now(desk),
      };
      const later = levels(2, now(desk));

      await desk.json(token, 'traces', tracesDocument([jsonSpan(spans.db), jsonSpan(spans.service)]));
      await desk.json(token, 'traces', tracesDocument([jsonSpan(server)]));
      await desk.json(
        token,
        'traces',
        tracesDocument([
          jsonSpan(later.db),
          jsonSpan(later.service),
          jsonSpan({ ...server, trace: 2, span: 21, nanos: now(desk) + 1n }),
        ]),
      );

      expect((await desk.tickets()).map((ticket) => [ticket.count, ticket.title])).toEqual([
        [2, expect.stringContaining('OrderLookupError')],
      ]);
    });
  });

  test.concurrent.for([
    { name: 'joins it when the log was written in a span below', below: true, titles: 1 },
    { name: 'keeps it apart when nothing links the two', below: false, titles: 2 },
  ])('a silent HTTP 500 after a logged failure: $name', async ({ below, titles }, { expect }) => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const server = {
        trace: 1,
        span: 11,
        name: 'GET',
        attributes: { 'error.type': '500', 'http.route': '/orders/:id' },
        nanos: now(desk),
      };
      const handler = { trace: 1, span: 12, parent: 11, name: 'handler', failed: false, nanos: now(desk) };

      await desk.json(token, 'logs', logsDocument([jsonLog({ ...orderLog(1, now(desk)), span: 12 })]));
      await desk.json(token, 'traces', tracesDocument((below ? [server, handler] : [server]).map(jsonSpan)));

      expect(await desk.tickets()).toHaveLength(titles);
    });
  });

  test.concurrent('keeps a silent HTTP 500 that stands alone', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const server = {
        trace: 1,
        span: 11,
        name: 'GET',
        attributes: { 'error.type': '500', 'http.route': '/orders/:id' },
        nanos: now(desk),
      };

      await desk.json(token, 'traces', tracesDocument([jsonSpan(server)]));

      expect((await desk.tickets()).map((ticket) => ticket.title)).toEqual(['GET /orders/:id: error']);
    });
  });

  test.concurrent('counts each failed item of one trace, though they look alike', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const items = Array.from({ length: 5 }, (_, index) => index);
      const parts = (index: number): SpanSpec[] => {
        const base = { trace: 1, exception: failure, nanos: now(desk) + BigInt(index) };
        return [
          { ...base, span: 100 + index * 2, parent: 2 + index * 2, name: 'SELECT orders' },
          { ...base, span: 2 + index * 2, parent: 1, name: 'import item' },
        ];
      };

      for (const index of items) {
        const [query, item] = parts(index);
        if (query === undefined || item === undefined) throw new Error('two spans per item');
        await desk.json(token, 'traces', tracesDocument([jsonSpan(query)]));
        await desk.json(token, 'traces', tracesDocument([jsonSpan(item)]));
      }

      expect((await desk.tickets()).map((ticket) => ticket.count)).toEqual([5]);
    });
  });

  test.concurrent(
    'counts failed items once though their messages differ and the logs come after all spans',
    async () => {
      await withOtlpDesk(async (desk) => {
        const { token } = await desk.create('shop-otlp');
        const items = Array.from({ length: 8 }, (_, index) => index);
        const lost = (index: number) => ({ type: 'ItemError', message: `item ${index} of the import was lost` });
        const spans = items.map((index) =>
          jsonSpan({
            trace: 1,
            span: index + 2,
            parent: 1,
            name: 'import item',
            exception: lost(index),
            nanos: now(desk) + BigInt(index),
          }),
        );
        const logs = items.map((index) =>
          jsonLog({
            trace: 1,
            span: index + 2,
            body: 'lost',
            exception: lost(index),
            nanos: now(desk) + BigInt(index),
          }),
        );

        await desk.json(token, 'traces', tracesDocument(spans));
        await desk.json(token, 'logs', logsDocument(logs));

        expect((await desk.tickets()).map((ticket) => ticket.count)).toEqual([8]);
      });
    },
  );

  test.concurrent('keeps two different exceptions of one trace apart', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const spans = levels(1, now(desk));
      const other = { type: 'CacheTimeout', message: 'cache did not answer in 50 ms', stack: stackOf('readCache') };

      await desk.json(
        token,
        'traces',
        tracesDocument([jsonSpan({ ...spans.db, exception: other, status: other.message }), jsonSpan(spans.route)]),
      );

      expect((await desk.tickets()).map((ticket) => ticket.exceptionType).sort()).toEqual([
        'CacheTimeout',
        'OrderLookupError',
      ]);
    });
  });

  test.concurrent('a repeated export counts nothing again', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const spans = levels(1, now(desk));
      const traces = tracesDocument(Object.values(spans).map(jsonSpan));
      const logs = logsDocument([jsonLog(orderLog(1, now(desk)))]);

      for (let round = 0; round < 3; round += 1) {
        expect((await desk.json(token, 'traces', traces)).status).toBe(200);
        expect((await desk.json(token, 'logs', logs)).status).toBe(200);
      }

      expect(await desk.h.db.select({ id: errorEvents.id }).from(errorEvents)).toHaveLength(2);
      expect((await desk.tickets()).map((ticket) => ticket.count)).toEqual([1]);
    });
  });

  test.concurrent('counts two equal lines of one export twice, and not again when it is sent again', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const line = jsonLog({ body: 'payment provider refused the call', nanos: now(desk) });
      const logs = logsDocument([line, line]);

      await desk.json(token, 'logs', logs);
      await desk.json(token, 'logs', logs);

      expect((await desk.tickets()).map((ticket) => ticket.count)).toEqual([2]);
    });
  });
});

const TEXT = 'Internal Server Error';

type Part = 'span a' | 'log a' | 'span b' | 'log b';

const FAILURES = {
  a: { trace: 1, name: 'POST /pay', type: 'PayError' },
  b: { trace: 2, name: 'GET /stock', type: 'StockError' },
};

function partOf(part: Part, run: number, nanos: bigint) {
  const failure = part.endsWith('a') ? FAILURES.a : FAILURES.b;
  const trace = run * 10 + failure.trace;
  const base = { trace, span: trace, nanos };
  return part.startsWith('log')
    ? { log: jsonLog({ ...base, body: TEXT }) }
    : {
        span: jsonSpan({
          ...base,
          name: failure.name,
          status: TEXT,
          exception: { type: failure.type, message: TEXT },
        }),
      };
}

function orders<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) => orders(items.filter((_, at) => at !== index)).map((rest) => [item, ...rest]));
}

async function sendParts(desk: OtlpDesk, token: string, run: number, requests: readonly Part[][]): Promise<void> {
  const resource = { ...SHOP, 'service.name': `shop-${run}` };
  for (const request of requests) {
    const parts = request.map((part) => partOf(part, run, now(desk)));
    const logs = parts.flatMap((part) => part.log ?? []);
    const spans = parts.flatMap((part) => part.span ?? []);
    const answer =
      logs.length > 0
        ? await desk.json(token, 'logs', logsDocument(logs, resource))
        : await desk.json(token, 'traces', tracesDocument(spans, resource));
    if (answer.status !== 200 || answer.text !== '{}') throw new Error(`${answer.status} ${answer.text}`);
  }
}

const ONE_BY_ONE = orders<Part>(['span a', 'log a', 'span b', 'log b']).map((order) => order.map((part) => [part]));
const BATCHED: Part[][][] = [
  [
    ['span a', 'span b'],
    ['log a', 'log b'],
  ],
  [
    ['log a', 'log b'],
    ['span a', 'span b'],
  ],
  [['log b', 'log a'], ['span b'], ['span a']],
  [['span b'], ['log a', 'log b'], ['span a']],
];

describe('two failures with one text', () => {
  test.concurrent(
    'are two tickets with one occurrence each, whatever order their reports arrive in',
    { timeout: 120_000 },
    async ({ expect }) => {
      await withOtlpDesk(
        async (desk) => {
          const { token } = await desk.create('shop-otlp');
          const runs = [...ONE_BY_ONE, ...BATCHED];

          for (const [run, requests] of runs.entries()) await sendParts(desk, token, run + 1, requests);

          const rows = await desk.h.db
            .select({ title: tickets.title, count: fingerprints.count, keyParts: fingerprints.keyParts })
            .from(tickets)
            .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId));
          const wrong = runs.flatMap((requests, run) => {
            const found = rows
              .filter((row) => row.keyParts.service === `shop-${run + 1}`)
              .map((row) => `${row.title} x${row.count}`)
              .sort();
            const right = found.join() === 'GET /stock: StockError x1,POST /pay: PayError x1';
            return right ? [] : [`${JSON.stringify(requests)} -> ${found.join(', ')}`];
          });
          expect(wrong).toEqual([]);
        },
        { newTicketsPerHour: 100_000 },
      );
    },
  );
});
