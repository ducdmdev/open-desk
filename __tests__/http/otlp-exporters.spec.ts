import { spawn } from 'node:child_process';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { type OtlpDesk, withOtlpDesk } from '@tests/fixtures/otlp-desk.ts';
import { describe, expect, test } from 'vitest';

type Run = { code: number | null; stdout: string; stderr: string };

function runProgram(args: string[], settings: Record<string, string>): Promise<Run> {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('OTEL_'));
  const child = spawn('bun', ['__tests__/fixtures/otlp-program.ts', ...args], {
    env: { ...Object.fromEntries(inherited), ...settings },
  });
  const run: Run = { code: null, stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => {
    run.stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    run.stderr += String(chunk);
  });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ ...run, code }));
  });
}

async function report(desk: OtlpDesk, args: string[], compression: string) {
  desk.h.clock.set(desk.h.auth.clock.now());
  const { otlpEnv } = await desk.create('shop-otlp');
  const settings = Object.fromEntries(
    otlpEnv.split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  const server = await desk.serve();
  try {
    const run = await runProgram(args, {
      ...settings,
      OTEL_EXPORTER_OTLP_ENDPOINT: `${server.url}/otlp`,
      OTEL_EXPORTER_OTLP_COMPRESSION: compression,
      OTEL_EXPORTER_OTLP_TIMEOUT: '120000',
    });
    return { settings, run, requests: server.requests };
  } finally {
    await server.close();
  }
}

describe('the official OpenTelemetry exporters of Node', () => {
  test.concurrent.for([
    { protocol: 'http/protobuf', compression: 'none', type: 'application/x-protobuf', encoding: 'null' },
    { protocol: 'http/protobuf', compression: 'gzip', type: 'application/x-protobuf', encoding: 'gzip' },
    { protocol: 'http/json', compression: 'none', type: 'application/json', encoding: 'null' },
    { protocol: 'http/json', compression: 'gzip', type: 'application/json', encoding: 'gzip' },
  ])(
    'report one failure as one ticket with the settings of the desk: $protocol, $compression',
    async (sent, { expect }) => {
      await withOtlpDesk(async (desk) => {
        const { settings, run, requests } = await report(desk, [sent.protocol], sent.compression);

        expect(settings.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://desk.example.test/otlp');
        expect([run.code, run.stdout, run.stderr]).toEqual([0, 'sent\n', '']);
        expect([...requests].sort()).toEqual([
          `POST /otlp/v1/logs ${sent.type} ${sent.encoding} 200`,
          `POST /otlp/v1/traces ${sent.type} ${sent.encoding} 200`,
        ]);
        const [ticket, ...others] = await desk.tickets();
        expect(others).toEqual([]);
        expect(ticket).toMatchObject({ environments: ['staging'], count: 1, exceptionType: 'OrderLookupError' });
        expect(ticket?.excerpt).toContain('relation "orders" does not exist');
        expect(ticket?.excerpt).toMatch(/at queryOrders \(.*__tests__\/fixtures\/otlp-program\.ts:\d+\)/);
        const events = await desk.h.db.select().from(errorEvents);
        expect(events.map((event) => event.kind).sort()).toEqual(['log', 'span']);
        for (const event of events) {
          expect(event).toMatchObject({
            service: 'shop-api',
            serviceVersion: '2.4.1',
            environment: 'staging',
            exceptionType: 'OrderLookupError',
          });
        }
      });
    },
  );

  test.concurrent('the same failure 50 times stays one ticket with count 50', async () => {
    await withOtlpDesk(async (desk) => {
      const { run } = await report(desk, ['http/protobuf', '50'], 'gzip');

      expect([run.code, run.stderr]).toEqual([0, '']);
      const all = await desk.tickets();
      expect(all.map((ticket) => [ticket.count, ticket.exceptionType])).toEqual([[50, 'OrderLookupError']]);
      expect(await desk.h.db.select({ id: errorEvents.id }).from(errorEvents)).toHaveLength(100);
    });
  });
});
