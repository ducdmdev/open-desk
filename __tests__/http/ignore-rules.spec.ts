import { createHash } from 'node:crypto';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { listDeskIgnoreRules, listIgnoreRules } from '@desk/domain/ignore-rules.ts';
import { createIgnoreTally, type IgnoreTally } from '@desk/domain/ignore-tally.ts';
import { type IngestDeps, ingestEvents } from '@desk/domain/ingest.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { createScope } from '@pumped-fn/lite';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { insertErrorSource } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const RULES = '/api/projects/SHOP/ignore-rules';
const SECRET = `ghs_${'a1B2c3D4'.repeat(5)}`;

const Rule = z.object({
  id: z.string().nonempty(),
  project: z.string(),
  field: z.string(),
  pattern: z.string(),
  reason: z.string(),
  enabled: z.boolean(),
  droppedCount: z.number(),
  lastDroppedAt: z.string().nullable(),
});
const Rules = z.object({ rules: z.array(Rule) });
const Created = z.object({ rule: Rule });

type Sent = { operation: string; message: string; at?: string; key: string };

type Shop = DeskPair & {
  deps: IngestDeps;
  tally: IgnoreTally;
  ingest(source: string, events: readonly Sent[]): Promise<{ accepted: number; ignored: number }>;
  rules(): Promise<z.infer<typeof Rule>[]>;
};

function send(desk: DeskPair, method: string, path: string, body?: unknown, bearer: string = desk.adminToken) {
  return desk.json(path, { method, bearer, ...(body === undefined ? {} : { body }) });
}

async function withShop(run: (shop: Shop) => Promise<void>): Promise<void> {
  await withDeskPair(async (desk) => {
    const scope = createScope();
    try {
      for (const [key, name] of [
        ['SHOP', 'shop'],
        ['KIOSK', 'kiosk'],
      ] as const) {
        expect((await send(desk, 'POST', '/api/projects', { key, name })).status).toBe(201);
      }
      await insertErrorSource(desk.h.auth, 'shop-errors', { project: 'SHOP' });
      await insertErrorSource(desk.h.auth, 'kiosk-errors', { project: 'KIOSK' });
      const tally = createIgnoreTally(5_000);
      const deps: IngestDeps = {
        ...desk.h.ticketDeps,
        sourceKinds: desk.h.auth.sourceKinds,
        redact: desk.h.redact,
        fingerprint: await scope.resolve(fingerprintUtility),
        ignoreTally: tally,
      };
      await run({
        ...desk,
        deps,
        tally,
        ingest: async (source, events) => {
          const result = await ingestEvents(deps, {
            errorSourceKey: source,
            events: events.map((event) =>
              erroredSpanEvent({
                naturalKey: event.key,
                rawDigest: createHash('sha256').update(event.key).digest('hex'),
                occurredAt: event.at ?? desk.h.clock.now().toString(),
                operation: event.operation,
                errorCode: `${event.operation.replace('.', '_').toUpperCase()}_FAILED`,
                message: event.message,
                traceId: null,
                spanId: null,
              }),
            ),
          });
          if (result.status !== 'ok') throw new Error(`ingest answered ${result.status}`);
          return { accepted: result.accepted, ignored: result.ignored };
        },
        rules: async () => Rules.parse((await send(desk, 'GET', RULES)).body).rules,
      });
    } finally {
      await scope.dispose();
    }
  });
}

const CART: Sent = { operation: 'flow.cart', message: 'Cart total wrong', key: 'cart-1' };

async function deskRule(shop: Shop): Promise<string> {
  const id = shop.h.auth.ids.generate();
  await shop.h.db.insert(ignoreRules).values({
    id,
    field: 'operation',
    pattern: 'flow.cart',
    reason: 'noise',
    createdAt: shop.h.clock.nowDate(),
    createdBy: 'test',
  });
  return id;
}

describe('ignore rules over REST and MCP', () => {
  test.concurrent('the preview counts what the rule would have dropped, in this project and 14 days only', async () => {
    await withShop(async (shop) => {
      const old = shop.h.clock
        .now()
        .subtract({ hours: 15 * 24 })
        .toString();
      await shop.ingest('shop-errors', [
        CART,
        { ...CART, key: 'cart-2' },
        { operation: 'flow.pay', message: 'cart payment failed', key: 'pay-1' },
        { operation: 'flow.search', message: 'search timed out', key: 'search-1' },
        { ...CART, key: 'cart-old', at: old },
      ]);
      await shop.ingest('kiosk-errors', [{ ...CART, key: 'kiosk-1' }]);
      const before = await shop.h.db.select().from(tickets);
      const none = { errors: 0, tickets: 0, closed: 0, days: 14, total: 4, examples: [] };

      const preview = await send(shop, 'POST', `${RULES}/preview`, { field: 'message', pattern: 'CART*' });
      const whole = await send(shop, 'POST', `${RULES}/preview`, { field: 'message', pattern: 'cart' });
      const literal = await send(shop, 'POST', `${RULES}/preview`, { field: 'message', pattern: '%art*' });
      const nothing = await send(shop, 'POST', `${RULES}/preview`, { field: 'service', pattern: 'shop_backend' });

      expect(preview).toEqual({
        status: 200,
        body: {
          errors: 3,
          tickets: 2,
          closed: 0,
          days: 14,
          total: 4,
          examples: [
            { key: 'SHOP-1', headline: 'Cart total wrong', errors: 2 },
            { key: 'SHOP-2', headline: 'cart payment failed', errors: 1 },
          ],
        },
      });
      expect(whole.body).toEqual(none);
      expect(literal.body).toEqual(none);
      expect(nothing.body).toEqual(none);

      const created = await send(shop, 'POST', RULES, { field: 'message', pattern: ' CART* ', reason: ' load test ' });
      expect(created.status).toBe(201);
      expect(Created.parse(created.body).rule).toMatchObject({
        project: 'SHOP',
        pattern: 'CART*',
        reason: 'load test',
        enabled: true,
        droppedCount: 0,
        lastDroppedAt: null,
      });
      expect(await shop.h.db.select().from(tickets)).toEqual(before);
      expect(await shop.ingest('shop-errors', [{ ...CART, key: 'cart-3' }])).toEqual({ accepted: 0, ignored: 1 });
      expect(await shop.ingest('kiosk-errors', [{ ...CART, key: 'kiosk-2' }])).toEqual({ accepted: 1, ignored: 0 });
    });
  });

  test.concurrent('the preview counts the reached tickets that are closed already', async () => {
    await withShop(async (shop) => {
      await shop.ingest('shop-errors', [CART, { operation: 'flow.pay', message: 'cart payment failed', key: 'pay-1' }]);
      const Closed = z.object({ tickets: z.number(), closed: z.number() });
      const preview = async () =>
        Closed.parse((await send(shop, 'POST', `${RULES}/preview`, { field: 'message', pattern: '*cart*' })).body);

      const open = await preview();
      expect((await send(shop, 'POST', '/api/tickets/SHOP-2/status', { status: 'closed', force: true })).status).toBe(
        200,
      );

      expect([open, await preview()]).toEqual([
        { tickets: 2, closed: 0 },
        { tickets: 2, closed: 1 },
      ]);
    });
  });

  test.concurrent('the preview names each ticket as the lists of the desk do', async () => {
    await withShop(async (shop) => {
      await shop.ingest('shop-errors', [
        CART,
        { operation: 'flow.pay', message: 'Payment service timed out', key: 'pay-1' },
      ]);
      expect((await send(shop, 'PATCH', '/api/tickets/SHOP-2', { title: 'Guests cannot pay' })).status).toBe(200);
      const Headlines = z.object({ tickets: z.array(z.object({ key: z.string(), headline: z.string() })) });
      const Named = z.object({ examples: z.array(z.object({ key: z.string(), headline: z.string() })) });
      const byKey = (rows: readonly { key: string; headline: string }[]) =>
        Object.fromEntries(rows.map((row) => [row.key, row.headline]));

      const listed = Headlines.parse((await send(shop, 'GET', '/api/tickets?project=SHOP')).body);
      const preview = await send(shop, 'POST', `${RULES}/preview`, { field: 'service', pattern: '*backend' });

      expect(byKey(Named.parse(preview.body).examples)).toEqual({
        'SHOP-1': 'Cart total wrong',
        'SHOP-2': 'Guests cannot pay',
      });
      expect(byKey(Named.parse(preview.body).examples)).toEqual(byKey(listed.tickets));
    });
  });

  test.concurrent('the preview names 10 tickets, those that lose most first, and counts past them', async () => {
    await withShop(async (shop) => {
      const counts = [1, 4, 2, 1, 6, 1, 3, 1, 5, 1, 7, 1];
      const events = counts.flatMap((count, index) =>
        Array.from({ length: count }, (_, nth) => ({
          operation: `flow.step${index + 1}`,
          message: `step ${index + 1} failed`,
          key: `step-${index + 1}-${nth}`,
        })),
      );
      const firsts = events.filter((event) => event.key.endsWith('-0'));
      await shop.ingest('shop-errors', firsts);
      await shop.ingest(
        'shop-errors',
        events.filter((event) => !event.key.endsWith('-0')),
      );
      await shop.ingest('shop-errors', [{ operation: 'job.mail', message: 'mail failed', key: 'mail' }]);
      const preview = async (pattern: string) =>
        (await send(shop, 'POST', `${RULES}/preview`, { field: 'operation', pattern })).body;
      const Preview = z.object({
        errors: z.number(),
        tickets: z.number(),
        total: z.number(),
        examples: z.array(z.object({ key: z.string(), errors: z.number() })),
      });
      const stored = await shop.h.db.select().from(errorEvents);
      const total = counts.reduce((sum, count) => sum + count, 1);
      const expected = counts
        .map((errors, index) => ({ key: `SHOP-${index + 1}`, errors, number: index + 1 }))
        .sort((a, b) => b.errors - a.errors || a.number - b.number)
        .map(({ key, errors }) => ({ key, errors }));

      const steps = Preview.parse(await preview('flow.*'));
      expect(steps).toEqual({
        errors: stored.filter((event) => event.operation?.startsWith('flow.')).length,
        tickets: counts.length,
        total: stored.length,
        examples: expected.slice(0, 10),
      });
      expect([steps.errors, steps.total]).toEqual([total - 1, total]);
      expect(expected.slice(6, 10).map((row) => row.key)).toEqual(['SHOP-1', 'SHOP-4', 'SHOP-6', 'SHOP-8']);

      expect(Preview.parse(await preview('*.*'))).toMatchObject({ errors: total, tickets: counts.length + 1, total });

      await shop.h.db.update(tickets).set({ deletedAt: shop.h.clock.nowDate() }).where(eq(tickets.key, 'SHOP-11'));
      const without = Preview.parse(await preview('flow.*'));
      expect(without).toEqual({
        errors: total - 1,
        tickets: counts.length - 1,
        total,
        examples: expected.filter((row) => row.key !== 'SHOP-11').slice(0, 10),
      });
    });
  });

  test.concurrent(
    'the preview refuses what the desk hides, a secret and only stars, and counts past rules',
    async () => {
      await withShop(async (shop) => {
        await shop.ingest('shop-errors', [{ ...CART, message: 'Order of jane@example.test failed', key: 'a' }]);
        const preview = (pattern: string) => send(shop, 'POST', `${RULES}/preview`, { field: 'message', pattern });

        expect(await preview('*jane@example.test*')).toMatchObject({
          status: 422,
          body: { error: 'text_refused', fields: [{ field: 'pattern', rule: 'not_clean' }] },
        });
        expect(await preview(`*${SECRET}*`)).toMatchObject({
          status: 422,
          body: { error: 'text_refused', fields: [{ field: 'pattern', rule: 'secret' }] },
        });
        expect(await preview(' ** ')).toMatchObject({
          status: 400,
          body: { error: 'invalid_request', issues: [{ path: ['pattern'] }] },
        });
        expect((await preview('Order of*')).body).toMatchObject({
          errors: 1,
          total: 1,
          examples: [{ key: 'SHOP-1', errors: 1 }],
        });
        expect(await shop.rules()).toEqual([]);

        await send(shop, 'POST', RULES, { field: 'operation', pattern: 'flow.cart', reason: 'noise' });
        expect(await shop.ingest('shop-errors', [{ ...CART, key: 'b' }])).toEqual({ accepted: 0, ignored: 1 });
        await shop.ingest('shop-errors', [{ operation: 'flow.pay', message: 'Order lost', key: 'c' }]);
        expect((await preview('Order*')).body).toMatchObject({ errors: 2, tickets: 2, total: 2 });
        expect((await preview('Cart*')).body).toMatchObject({ errors: 0, total: 2, examples: [] });
      });
    },
  );

  test.concurrent('counts what a rule dropped and when, without a write for each event', async () => {
    await withShop(async (shop) => {
      const created = await send(shop, 'POST', RULES, { field: 'operation', pattern: 'flow.*', reason: 'noise' });
      const { id } = Created.parse(created.body).rule;
      const stored = async () => {
        const [row] = await shop.h.db.select().from(ignoreRules).where(eq(ignoreRules.id, id));
        return { count: row?.droppedCount, at: row?.lastDroppedAt?.toISOString() ?? null };
      };
      const first = shop.h.clock.now().toString({ fractionalSecondDigits: 3 });

      await shop.ingest('shop-errors', [{ ...CART, key: 'a' }]);
      expect(await stored()).toEqual({ count: 1, at: first });

      shop.h.clock.advance(1_000);
      await shop.ingest('shop-errors', [{ ...CART, key: 'b' }]);
      await shop.ingest('shop-errors', [{ ...CART, key: 'c' }]);
      expect(await stored()).toEqual({ count: 1, at: first });
      expect(await shop.h.db.select().from(errorEvents)).toEqual([]);

      const listed = await listIgnoreRules({ ...shop.h.ticketDeps, ignoreTally: shop.tally }, 'SHOP');
      expect(listed).toMatchObject({ status: 'ok', rules: [{ droppedCount: 3 }] });

      shop.h.clock.advance(10_000);
      const later = shop.h.clock.now().toString({ fractionalSecondDigits: 3 });
      await shop.ingest('shop-errors', [
        { ...CART, key: 'd' },
        { ...CART, key: 'e' },
      ]);
      expect(await stored()).toEqual({ count: 5, at: later });
    });
  });

  test.concurrent('a rule that is switched off or deleted drops nothing', async () => {
    await withShop(async (shop) => {
      const created = await send(shop, 'POST', RULES, { field: 'service', pattern: '*backend', reason: 'noise' });
      const { id } = Created.parse(created.body).rule;

      const off = await send(shop, 'PATCH', `${RULES}/${id}`, { enabled: false });
      expect(Created.parse(off.body).rule.enabled).toBe(false);
      expect(await shop.ingest('shop-errors', [{ ...CART, key: 'a' }])).toEqual({ accepted: 1, ignored: 0 });

      await send(shop, 'PATCH', `${RULES}/${id}`, { enabled: true });
      expect(await shop.ingest('shop-errors', [{ ...CART, key: 'b' }])).toEqual({ accepted: 0, ignored: 1 });

      expect(await send(shop, 'DELETE', `${RULES}/${id}`)).toEqual({ status: 200, body: { deleted: id } });
      expect(await shop.ingest('shop-errors', [{ ...CART, key: 'c' }])).toEqual({ accepted: 1, ignored: 0 });
      expect(await shop.rules()).toEqual([]);
      expect((await send(shop, 'DELETE', `${RULES}/${id}`)).status).toBe(404);
    });
  });

  test.concurrent('refuses a pattern for everything, a secret and a text that is too long', async () => {
    await withShop(async (shop) => {
      const refused = async (body: Record<string, unknown>) =>
        send(shop, 'POST', RULES, { field: 'message', pattern: 'a*', reason: 'noise', ...body });

      for (const pattern of ['*', ' ** ', '', 'x'.repeat(501)]) {
        expect(await refused({ pattern }), pattern).toMatchObject({
          status: 400,
          body: { error: 'invalid_request', issues: [{ path: ['pattern'] }] },
        });
      }
      expect(await refused({ reason: ' ' })).toMatchObject({ status: 400 });
      expect(await refused({ pattern: `*${SECRET}*` })).toMatchObject({
        status: 422,
        body: { error: 'text_refused', fields: [{ field: 'pattern', rule: 'secret' }] },
      });
      expect(await refused({ reason: `the key is ${SECRET}` })).toMatchObject({
        status: 422,
        body: { fields: [{ field: 'reason', rule: 'secret' }] },
      });
      expect(await refused({ pattern: '*jane@example.test*' })).toMatchObject({
        status: 422,
        body: { fields: [{ field: 'pattern', rule: 'not_clean' }] },
      });
      const everything = await shop.tool(shop.adminToken, 'create_ignore_rule', {
        project: 'SHOP',
        field: 'message',
        pattern: '*',
        reason: 'noise',
      });
      expect(everything.isError || everything.rpcError !== null).toBe(true);
      expect(await shop.rules()).toEqual([]);
    });
  });

  test.concurrent('only an admin reads or changes rules; an agent of an admin does it over MCP', async () => {
    await withShop(async (shop) => {
      await shop.ingest('shop-errors', [CART]);
      const [ticket] = await shop.h.db.select().from(tickets);
      const made = await shop.tool(shop.adminToken, 'create_ignore_rule', {
        project: 'shop',
        field: 'operation',
        pattern: 'flow.health',
        reason: 'health checks',
      });
      const { id } = Created.parse(made.data).rule;
      const body = { field: 'service', pattern: 'x*', reason: 'noise' };
      const calls: [string, string, unknown][] = [
        ['GET', RULES, undefined],
        ['POST', RULES, body],
        ['POST', `${RULES}/preview`, { field: 'service', pattern: 'x*' }],
        ['PATCH', `${RULES}/${id}`, { enabled: false }],
        ['DELETE', `${RULES}/${id}`, undefined],
        ['GET', `/api/tickets/${ticket?.key}/ignore-suggestion`, undefined],
      ];

      for (const [method, path, sent] of calls) {
        expect((await send(shop, method, path, sent, shop.memberToken)).status, `${method} ${path}`).toBe(403);
      }
      const memberTools = await shop.toolNames(shop.memberToken);
      for (const name of ['list_ignore_rules', 'create_ignore_rule', 'delete_ignore_rule']) {
        expect(memberTools).not.toContain(name);
        expect((await shop.tool(shop.memberToken, name, { id })).rpcError).toBe(-32602);
      }

      const listed = await shop.tool(shop.adminToken, 'list_ignore_rules', {});
      expect(Rules.parse(listed.data).rules).toMatchObject([{ id, project: 'SHOP', pattern: 'flow.health' }]);
      const other = await send(shop, 'PATCH', `/api/projects/KIOSK/ignore-rules/${id}`, { enabled: false });
      expect(other).toEqual({ status: 404, body: { error: 'ignore_rule_not_found' } });
      expect((await shop.tool(shop.adminToken, 'delete_ignore_rule', { id })).data).toEqual({ deleted: id });
      expect(await shop.rules()).toEqual([]);
    });
  });

  test.concurrent('lists the rules of the whole desk beside those of each project', async () => {
    await withShop(async (shop) => {
      const wide = shop.h.auth.ids.generate();
      await shop.h.db.insert(ignoreRules).values({
        id: wide,
        field: 'environment',
        pattern: 'preview-*',
        reason: 'Previews break',
        createdAt: shop.h.clock.nowDate(),
        createdBy: 'test',
      });
      const own = await send(shop, 'POST', RULES, { field: 'operation', pattern: 'flow.health', reason: 'noise' });
      const listedRule = {
        id: wide,
        field: 'environment',
        pattern: 'preview-*',
        reason: 'Previews break',
        enabled: true,
        droppedCount: 0,
        lastDroppedAt: null,
      };

      const shopList = await send(shop, 'GET', RULES);
      const kioskList = await send(shop, 'GET', '/api/projects/KIOSK/ignore-rules');

      expect(shopList.body).toEqual({ rules: [Created.parse(own.body).rule], deskRules: [listedRule] });
      expect(kioskList.body).toEqual({ rules: [], deskRules: [listedRule] });
      expect((await send(shop, 'GET', '/api/projects/NOPE/ignore-rules')).status).toBe(404);
    });
  });

  test.concurrent('switches a rule of the whole desk off and on and removes it, from any project', async () => {
    await withShop(async (shop) => {
      const wide = await deskRule(shop);
      const path = `/api/projects/KIOSK/ignore-rules/${wide}`;

      const off = await send(shop, 'PATCH', path, { enabled: false });
      expect(off).toEqual({
        status: 200,
        body: {
          rule: {
            id: wide,
            field: 'operation',
            pattern: 'flow.cart',
            reason: 'noise',
            enabled: false,
            droppedCount: 0,
            lastDroppedAt: null,
          },
        },
      });
      expect(await shop.ingest('shop-errors', [{ ...CART, key: 'a' }])).toEqual({ accepted: 1, ignored: 0 });

      await send(shop, 'PATCH', `${RULES}/${wide}`, { enabled: true });
      expect(await shop.ingest('kiosk-errors', [{ ...CART, key: 'b' }])).toEqual({ accepted: 0, ignored: 1 });
      expect((await send(shop, 'PATCH', `${RULES}/${wide}`, { reason: 'other' })).status).toBe(400);
      expect((await send(shop, 'PATCH', `/api/projects/NOPE/ignore-rules/${wide}`, { enabled: false })).status).toBe(
        404,
      );
      expect((await send(shop, 'DELETE', `/api/projects/NOPE/ignore-rules/${wide}`)).status).toBe(404);

      expect(await send(shop, 'DELETE', path)).toEqual({ status: 200, body: { deleted: wide } });
      expect(await shop.ingest('shop-errors', [{ ...CART, key: 'c' }])).toEqual({ accepted: 1, ignored: 0 });
      expect((await send(shop, 'GET', RULES)).body).toEqual({ rules: [], deskRules: [] });
      expect((await send(shop, 'DELETE', path)).status).toBe(404);
    });
  });

  test.concurrent('lists the rules of the whole desk over MCP in a field of their own, and removes one', async () => {
    await withShop(async (shop) => {
      const wide = await deskRule(shop);

      const all = await shop.tool(shop.adminToken, 'list_ignore_rules', {});
      const ofKiosk = await shop.tool(shop.adminToken, 'list_ignore_rules', { project: 'KIOSK' });

      expect(all.data).toMatchObject({ rules: [], deskRules: [{ id: wide, pattern: 'flow.cart', droppedCount: 0 }] });
      expect(ofKiosk.data).toEqual(all.data);
      expect((await shop.tool(shop.adminToken, 'delete_ignore_rule', { id: wide })).data).toEqual({ deleted: wide });
      expect((await shop.tool(shop.adminToken, 'list_ignore_rules', {})).data).toEqual({ rules: [], deskRules: [] });
    });
  });

  test.concurrent('gives the counts of a desk-wide rule only to somebody who sees every project', async () => {
    await withShop(async (shop) => {
      await shop.h.db.insert(ignoreRules).values({
        id: shop.h.auth.ids.generate(),
        field: 'operation',
        pattern: 'flow.*',
        reason: 'noise',
        createdAt: shop.h.clock.nowDate(),
        createdBy: 'test',
      });
      await shop.ingest('kiosk-errors', [{ ...CART, key: 'kiosk-1' }]);
      const [own] = await shop.h.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'SHOP'));
      const deps = { ...shop.h.ticketDeps, ignoreTally: shop.tally };

      const everything = await listDeskIgnoreRules(deps);
      const onlyShop = await listDeskIgnoreRules({
        ...deps,
        access: { kind: 'projects', projectIds: new Set([own?.id ?? '']) },
      });

      expect(everything).toMatchObject([{ droppedCount: 1, lastDroppedAt: expect.any(String) }]);
      expect(onlyShop).toMatchObject([{ pattern: 'flow.*', droppedCount: null, lastDroppedAt: null }]);
    });
  });

  test.concurrent('fills a rule from the latest error of a ticket', async () => {
    await withShop(async (shop) => {
      await shop.ingest('shop-errors', [CART]);
      const [ticket] = await shop.h.db.select().from(tickets);
      const work = await send(shop, 'POST', '/api/tickets', {
        type: 'task',
        title: 'Plain work',
        summary: 'No error behind it',
        acceptanceCriteria: 'done',
        project: 'SHOP',
      });
      const plain = z.object({ ticket: z.object({ key: z.string() }) }).parse(work.body).ticket.key;

      expect(await send(shop, 'GET', `/api/tickets/${ticket?.key}/ignore-suggestion`)).toEqual({
        status: 200,
        body: {
          project: 'SHOP',
          values: {
            service: 'shop-backend',
            operation: 'flow.cart',
            message: 'Cart total wrong',
            environment: 'development',
          },
        },
      });
      expect(await send(shop, 'GET', `/api/tickets/${plain}/ignore-suggestion`)).toEqual({
        status: 404,
        body: { error: 'no_reported_error' },
      });
    });
  });
});
