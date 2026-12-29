import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { type McpCall, withMcpClients } from '@tests/fixtures/mcp-client.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { insertUser } from '@tests/foundation.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { describe, test } from 'vitest';
import { z } from 'zod';

type Report = { operation: string; message: string } & Record<string, unknown>;

type Desk = {
  h: WatcherHarness;
  call: McpCall;
  report(fields: Report): Promise<string>;
  found(args: Record<string, unknown>): Promise<string[]>;
  close(key: string): Promise<void>;
};

const Rows = z.object({ errors: z.array(z.object({ key: z.string(), fingerprintRef: z.string() })) });

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  await withWatcher(async (h) => {
    await withMcpClients(h, async (connect) => {
      const call = await connect(await insertUser(h.auth, { login: 'alice', role: 'admin', internalTeam: true }));
      let reports = 0;
      await run({
        h,
        call,
        report: async (fields) => {
          reports += 1;
          const hex = reports.toString(16).padStart(32, '0');
          const [key] = await h.ingest([
            erroredSpanEvent({
              naturalKey: `report-${reports}`,
              rawDigest: hex.padStart(64, 'd'),
              traceId: hex,
              spanId: hex.slice(16),
              occurredAt: `2026-11-13T09:${String(reports).padStart(2, '0')}:00.000Z`,
              errorCode: null,
              exceptionType: 'Error',
              ...fields,
            }),
          ]);
          if (key === undefined) throw new Error('ingest created no ticket');
          return key;
        },
        found: async (args) => Rows.parse(await call('search_errors', args)).errors.map((row) => row.key),
        close: async (key) => {
          await call('update_ticket_status', { key, status: 'closed', force: true });
        },
      });
    });
  });
}

const CONFIRMATION = { operation: 'mail.confirmation', message: 'Order confirmation mail could not be sent' };
const PAYMENT = {
  operation: 'POST /checkout',
  errorCode: 'PAY_TIMEOUT',
  message: 'Payment gateway did not answer',
  service: 'shop-payments',
};

describe('searching errors by words over MCP', () => {
  test.concurrent('finds an error by the words of its message, each of them anywhere in it', async ({ expect }) => {
    await withDesk(async ({ report, found }) => {
      const mail = await report(CONFIRMATION);
      const payment = await report(PAYMENT);

      for (const text of ['confirmation mail', 'mail sent order', 'could not be sent', '"confirmation mail"']) {
        expect([text, await found({ text })]).toEqual([text, [mail]]);
      }
      expect(await found({ text: 'confirmation gateway' })).toEqual([]);
      expect(await found({ text: '"mail confirmation"' })).toEqual([]);
      expect(await found({ text: 'payments pay_timeout answer' })).toEqual([payment]);
    });
  });

  test.concurrent('finds a ref, a part of an operation and a ticket key', async ({ expect }) => {
    await withDesk(async ({ report, found, call }) => {
      const mail = await report(CONFIRMATION);
      const payment = await report(PAYMENT);
      const [row] = Rows.parse(await call('search_errors', { text: 'mail' })).errors;
      const ref = row?.fingerprintRef ?? '';

      expect(ref).toMatch(/^ed-[0-9a-f]{16}$/);
      for (const text of [ref, ref.toUpperCase(), ref.slice(0, 9), `${ref} mail`, 'DESK-1', 'desk-1']) {
        expect([text, await found({ text })]).toEqual([text, [mail]]);
      }
      for (const text of ['/checkout', 'checkout', 'POST /checkout', 'shop-payments', 'gateway']) {
        expect([text, await found({ text })]).toEqual([text, [payment]]);
      }
    });
  });

  test.concurrent('lists the best match first with text, and the newest first without it', async ({ expect }) => {
    await withDesk(async ({ report, found }) => {
      const inMessage = await report({ operation: 'jobs.sweep', message: 'The gateway refused the sweep' });
      const inService = await report({
        operation: 'jobs.ping',
        service: 'gateway-proxy',
        message: 'No pong arrived in time',
      });

      expect(await found({ text: 'gateway' })).toEqual([inMessage, inService]);
      expect(await found({})).toEqual([inService, inMessage]);
    });
  });

  test.concurrent(
    'says how many closed ones match when no open one does and no state was asked',
    async ({ expect }) => {
      await withDesk(async ({ report, found, close, call }) => {
        const first = await report({ operation: 'voucher.apply', message: 'Voucher service is down' });
        const second = await report({ operation: 'voucher.check', message: 'Voucher was used twice' });
        await close(first);
        await close(second);

        const asked = await call('search_errors', { text: 'voucher' });

        expect(asked).toEqual({ errors: [], count: 0, closedMatches: 2, hint: 'Call again with state: all.' });
        expect(await call('search_errors')).toMatchObject({ count: 0, closedMatches: 2 });
        expect(await call('search_errors', { text: 'voucher', service: 'nobody' })).toEqual({ errors: [], count: 0 });
        expect(await call('search_errors', { text: 'nothing like it' })).toEqual({ errors: [], count: 0 });
        expect(await call('search_errors', { text: 'voucher', state: 'open' })).toEqual({ errors: [], count: 0 });
        expect(await call('search_errors', { text: 'voucher', state: 'closed' })).not.toHaveProperty('closedMatches');
        expect(await found({ text: 'voucher', state: 'all' })).toEqual([second, first]);
      });
    },
  );

  test.concurrent('counts no closed one of a project the connection does not see', async ({ expect }) => {
    await withWatcher(async (h) => {
      await insertProjects(h.auth, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
      await h.addErrorSource('kiosk', { project: 'KIOSK', environmentTag: 'dev' });
      const [key] = await h.ingestInto('kiosk', [erroredSpanEvent({ message: 'Voucher service is down' })]);
      await withMcpClients(h, async (connect) => {
        const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
        const everywhere = await connect(userId);
        const limited = await connect(userId, '&project=DESK');
        await everywhere('update_ticket_status', { key, status: 'closed', force: true });

        expect(await everywhere('search_errors', { text: 'voucher' })).toMatchObject({ closedMatches: 1 });
        expect(await limited('search_errors', { text: 'voucher' })).toEqual({ errors: [], count: 0 });
        expect(await limited('search_errors')).toEqual({ errors: [], count: 0 });
      });
    });
  });

  test.concurrent('says nothing of closed ones while an open one matches', async ({ expect }) => {
    await withDesk(async ({ report, close, call }) => {
      const gone = await report({ operation: 'voucher.apply', message: 'Voucher service is down' });
      await report({ operation: 'voucher.check', message: 'Voucher was used twice' });
      await close(gone);

      const asked = await call('search_errors', { text: 'voucher' });

      expect(asked).toMatchObject({ count: 1 });
      expect(Object.keys(asked)).toEqual(['errors', 'count']);
    });
  });
});
