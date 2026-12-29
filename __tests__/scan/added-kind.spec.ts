import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { dbCursorStore } from '@desk/scan/cursor.ts';
import { createScanLoop, type ScanLoop } from '@desk/scan/scanner.ts';
import { dbSink } from '@desk/scan/sink.ts';
import { DEFAULT_SCAN_LIMITS } from '@desk/scan/source.ts';
import { dbScanTargets } from '@desk/scan/targets.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { OUTBOX_KIND, OUTBOX_STREAM, type OutboxTables, outboxKind } from '@tests/fixtures/outbox-kind/adapter.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { type ApiClient, createApiClient } from '@web/api.ts';
import {
  changedValues,
  createRequest,
  foldTitle,
  offeredKinds,
  patchOfValues,
  settingKey,
  suggestedValues,
  valuesOfSource,
} from '@web/source-form-model.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const SOURCES = '/api/projects/DESK/error-sources';
const SETTINGS = { table: 'mail_failures', environmentTag: 'lab' };

const Listed = z.object({
  errorSources: z.array(
    z.object({
      key: z.string(),
      kind: z.string(),
      settings: z.record(z.string(), z.unknown()),
      health: z.string(),
      issues: z.array(z.object({ path: z.array(z.string()), code: z.string() })).nullish(),
    }),
  ),
  kinds: z.array(
    z.object({ kind: z.string(), pulls: z.boolean(), fields: z.array(z.object({ name: z.string() }).loose()) }).loose(),
  ),
});
const Scanned = z.object({
  report: z.object({
    sources: z.array(
      z.object({
        source: z.string(),
        status: z.string(),
        read: z.number(),
        accepted: z.number(),
        duplicates: z.number(),
        error: z.string().nullable(),
      }),
    ),
  }),
});
const Status = z.object({
  cursors: z.array(
    z.object({ source: z.string(), watermarkAt: z.string().nullable(), lastError: z.string().nullish() }).loose(),
  ),
});
const TicketBody = z.object({ ticket: z.object({ key: z.string(), title: z.string(), source: z.string() }).loose() });

type Harness = {
  tables: OutboxTables;
  clock: MutableClock;
  loop: ScanLoop;
  lines: LoggedLine[];
  web: ApiClient;
  call(path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  events(): Promise<{ source: string; ticketKeys: number }>;
  storeSettings(key: string, settings: Record<string, unknown>): Promise<void>;
};

async function withDesk(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const base = await scope.resolve(dateUtility);
    const clock = mutableClock(base, base.parseIso('2026-11-13T08:10:00Z'));
    const tables: OutboxTables = new Map();
    const sourceKinds = [...SOURCE_KINDS, outboxKind(tables)];
    const events = createTicketEvents({ onListenerError: () => undefined });
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const recorded = recordingLog();
    const stored = { db: auth.db, clock, ids: auth.ids };
    const loop = createScanLoop(
      {
        fetch: async () => {
          throw new Error('the outbox makes no request');
        },
        clock,
        redact,
        cursors: dbCursorStore(stored),
        sink: dbSink({ ...stored, events, redact, fingerprint, sourceKinds }),
        limits: DEFAULT_SCAN_LIMITS,
        targets: dbScanTargets(auth.db, sourceKinds, recorded.log),
        timer: { after: () => () => undefined },
        log: recorded.log,
      },
      { intervalMs: 60_000, maxBackoffMs: 900_000 },
    );
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      sourceKinds,
      clock,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents: events,
      scan: loop,
      projectAccess: everyProject,
    });
    const token = await mintTokenFor(auth, await insertUser(auth, { login: 'alice', role: 'admin' }));
    await run({
      tables,
      clock,
      loop,
      lines: recorded.lines,
      web: createApiClient({
        fetch: async (path, init) =>
          app.request(path, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } }),
        onUnauthorized: () => undefined,
      }),
      call: async (path, body) => {
        const response = await app.request(path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: await response.json() };
      },
      events: async () => {
        const rows = await auth.db.select().from(errorEvents);
        return {
          source: [...new Set(rows.map((row) => row.source))].join(),
          ticketKeys: new Set(rows.map((row) => row.fingerprintId)).size,
        };
      },
      storeSettings: async (key, settings) => {
        await auth.db.update(errorSources).set({ settings }).where(eq(errorSources.key, key));
      },
    });
    await loop.stop();
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const create = (key: string, settings: Record<string, unknown> = SETTINGS) => ({
  key,
  displayName: key,
  kind: OUTBOX_KIND,
  environment: 'dev',
  services: ['shop-mailer'],
  settings,
});

const row = (id: string, at: string) => ({
  id,
  at,
  service: 'shop-mailer',
  operation: 'mail.send',
  code: 'MAIL_REFUSED',
  message: 'the mail server refused the message',
});

describe('a kind of source added by one entry', () => {
  test.concurrent('REST names it, creates it and refuses what its schema does not take', async () => {
    await withDesk(async ({ call }) => {
      const refused = await call(SOURCES, create('mail', { tabel: 'mail_failures', environmentTag: 'lab' }));
      const created = await call(SOURCES, create('mail'));
      const listed = Listed.parse((await call(SOURCES)).body);

      expect(refused).toEqual({
        status: 400,
        body: {
          error: 'invalid_request',
          issues: expect.arrayContaining([
            { path: ['settings', 'table'], code: 'invalid_type' },
            { path: ['settings', 'tabel'], code: 'unrecognized_keys' },
          ]),
        },
      });
      expect(created.status).toBe(201);
      expect(listed.kinds.map((kind) => [kind.kind, kind.pulls])).toContainEqual([OUTBOX_KIND, true]);
      expect(listed.kinds.find((kind) => kind.kind === OUTBOX_KIND)?.fields.map((field) => field.name)).toEqual([
        'table',
        'environmentTag',
      ]);
      expect(listed.errorSources).toMatchObject([
        { key: 'mail', kind: OUTBOX_KIND, settings: SETTINGS, health: 'waiting' },
      ]);
    });
  });

  test.concurrent(
    'the web offers, creates and edits it from what the server says, with nothing of its own',
    async () => {
      await withDesk(async ({ web }) => {
        const before = await web.errorSources('DESK');
        if (!before.ok) throw new Error('the sources could not be listed');
        const kind = offeredKinds(before.data.kinds).find((candidate) => candidate.kind === OUTBOX_KIND);
        if (kind === undefined) throw new Error('the kind is not offered');
        const suggested = suggestedValues(kind, { key: 'DESK', name: 'Default' }, []);
        const typed = { ...suggested, [settingKey('table')]: 'mail_failures' };

        const created = await web.createErrorSource('DESK', createRequest(typed, kind));
        if (!created.ok) throw new Error('the source could not be created');
        const base = valuesOfSource(created.data.errorSource, kind);
        const draft = { ...base, [settingKey('table')]: 'late_failures' };
        const edited = await web.updateErrorSource(
          'DESK',
          'desk-production',
          patchOfValues(draft, changedValues(base, draft), kind, created.data.errorSource.revision),
        );

        expect(kind.offer ?? kind.label).toBe('Outbox table');
        expect([foldTitle(kind, true), foldTitle(kind, false)]).toEqual(['Key and services', 'Services']);
        expect(created.data.errorSource.settings).toEqual({ table: 'mail_failures', environmentTag: 'production' });
        expect(edited).toMatchObject({ ok: true, data: { settings: { table: 'late_failures' }, revision: 2 } });
      });
    },
  );

  test.concurrent('"Test" reads its stream into a ticket, and the cursor keeps it from reading twice', async () => {
    await withDesk(async ({ call, clock, tables, events }) => {
      tables.set('mail_failures', [row('1', '2026-11-13T08:05:00Z')]);
      await call(SOURCES, create('mail'));

      const first = Scanned.parse((await call(`${SOURCES}/mail/scan-now`, {})).body);
      const ticket = TicketBody.parse((await call('/api/tickets/DESK-1')).body);
      const afterFirst = Status.parse((await call(`${SOURCES}/mail/status`)).body);
      clock.advance(5 * 60_000);
      tables.get('mail_failures')?.push(row('2', '2026-11-13T08:14:00Z'));
      const second = Scanned.parse((await call(`${SOURCES}/mail/scan-now`, {})).body);
      const afterSecond = Status.parse((await call(`${SOURCES}/mail/status`)).body);

      expect(first.report.sources).toMatchObject([{ source: OUTBOX_STREAM, status: 'ok', read: 1, accepted: 1 }]);
      expect(ticket.ticket).toMatchObject({ key: 'DESK-1', source: 'error' });
      expect(ticket.ticket.title).toContain('mail.send');
      expect(afterFirst.cursors).toMatchObject([{ source: OUTBOX_STREAM, watermarkAt: '2026-11-13T08:10:00Z' }]);
      expect(second.report.sources).toMatchObject([{ status: 'ok', read: 1, accepted: 1 }]);
      expect(afterSecond.cursors).toMatchObject([{ source: OUTBOX_STREAM, watermarkAt: '2026-11-13T08:15:00Z' }]);
      expect(await events()).toEqual({ source: OUTBOX_STREAM, ticketKeys: 1 });
    });
  });

  test.concurrent('its health follows its reads', async () => {
    await withDesk(async ({ call, tables }) => {
      const health = async () => Listed.parse((await call(SOURCES)).body).errorSources[0]?.health;
      await call(SOURCES, create('mail'));
      tables.set('mail_failures', []);

      await call(`${SOURCES}/mail/scan-now`, {});
      const read = await health();
      tables.delete('mail_failures');
      const failed = Scanned.parse((await call(`${SOURCES}/mail/scan-now`, {})).body);
      await call(`${SOURCES}/mail/scan-now`, {});
      await call(`${SOURCES}/mail/scan-now`, {});

      expect(read).toBe('healthy');
      expect(failed.report.sources).toMatchObject([{ status: 'error', error: 'outbox_table_missing' }]);
      expect(await health()).toBe('failing');
    });
  });

  test.concurrent('settings that do not fit any more show it as broken and stop no other source', async () => {
    await withDesk(async ({ call, loop, tables, storeSettings, events, lines }) => {
      tables.set('mail_failures', [row('1', '2026-11-13T08:05:00Z')]);
      tables.set('late_failures', [row('2', '2026-11-13T08:06:00Z')]);
      await call(SOURCES, create('mail'));
      await call(SOURCES, create('late', { table: 'late_failures', environmentTag: 'lab' }));
      await storeSettings('mail', { queue: 'mail_failures' });

      await loop.tick();
      await loop.tick();
      const listed = Listed.parse((await call(SOURCES)).body);
      const test = await call(`${SOURCES}/mail/scan-now`, {});

      expect(listed.errorSources).toMatchObject([
        { key: 'late', health: 'healthy' },
        {
          key: 'mail',
          health: 'broken',
          issues: expect.arrayContaining([{ path: ['settings', 'table'], code: 'invalid_type' }]),
        },
      ]);
      expect(test).toEqual({ status: 409, body: { error: 'error_source_broken' } });
      expect(await events()).toEqual({ source: OUTBOX_STREAM, ticketKeys: 1 });
      expect(lines.filter((line) => line.msg === 'desk error source is broken and is not read')).toHaveLength(1);
    });
  });
});
