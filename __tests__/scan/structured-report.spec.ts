import { type CentralFetch, createCentralTransport } from '@desk/resources/central-transport.ts';
import type { CursorState, CursorStore } from '@desk/scan/cursor.ts';
import { httpSink } from '@desk/scan/http-sink.ts';
import { scanErrorSource } from '@desk/scan/scanner.ts';
import { DEFAULT_SCAN_LIMITS } from '@desk/scan/source.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { recordingLog } from '@tests/fixtures/log.ts';
import { mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { structuredDeps } from '@tests/fixtures/structured.ts';
import { devScanTarget, fixtureVictoria } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const SETTINGS = { baseUrl: 'https://errors.example.test', token: `dsk_${'Zq9'.repeat(14)}Z`, version: '1.117.0' };
const BodySchema = z.object({ events: z.array(z.object({ service: z.string(), message: z.string() })) });

function memoryCursors(): CursorStore {
  let state: CursorState = { watermarkAt: null, seenKeys: [] };
  return {
    load: async () => state,
    advance: async (_errorSourceKey, _source, input) => {
      state = { watermarkAt: input.watermarkAt ?? state.watermarkAt, seenKeys: input.seenKeys };
    },
    recordError: async () => undefined,
  };
}

describe('a structured sink inside the scan loop', () => {
  test.concurrent(
    'an event of a service the sink is not configured for is in the source report as rejected and never reaches the desk',
    async () => {
      const scope = createScope();
      try {
        const base = await scope.resolve(dateUtility);
        const clock = mutableClock(base, base.parseIso('2026-11-13T08:10:00Z'));
        const redact = await scope.resolve(redactUtility);
        const fingerprint = await scope.resolve(fingerprintUtility);
        const { fetch: victoriaFetch } = fixtureVictoria(clock);
        const sent: z.infer<typeof BodySchema>['events'] = [];
        const fetch: CentralFetch = async (_url, init) => {
          const body = BodySchema.parse(JSON.parse(String(init.body)));
          sent.push(...body.events);
          return Response.json({ accepted: body.events.length, duplicates: 0, ignored: 0, failed: 0, rejected: [] });
        };
        const sink = httpSink({
          transport: createCentralTransport(SETTINGS, fetch),
          ...structuredDeps({ redact, fingerprint }, { services: ['shop-backend'] }),
          payload: 'structured',
          log: recordingLog().log,
        });
        const target = devScanTarget({ tracesUrl: null });

        const report = await scanErrorSource(
          {
            fetch: victoriaFetch,
            clock,
            redact,
            cursors: memoryCursors(),
            sink,
            limits: { ...DEFAULT_SCAN_LIMITS, backfillMs: 24 * 3_600_000 },
          },
          target,
        );

        const [logs] = report.sources;
        expect(logs).toMatchObject({ source: 'logs', status: 'ok', failed: 0 });
        expect(logs?.sent).toBeGreaterThan(1);
        expect(logs?.rejected).toBeGreaterThan(0);
        expect(logs?.accepted).toBe(sent.length);
        expect((logs?.accepted ?? 0) + (logs?.rejected ?? 0)).toBe(logs?.sent);
        expect(new Set(sent.map((event) => event.service))).toEqual(new Set(['shop-backend']));
        expect(sent.every((event) => event.message === '')).toBe(true);
      } finally {
        await scope.dispose();
      }
    },
  );
});
