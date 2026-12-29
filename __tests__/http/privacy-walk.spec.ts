import { DEFAULT_AGENT_LIMITS } from '@desk/agent/request.ts';
import { runTriage } from '@desk/agent/run.ts';
import type { DeskDb } from '@desk/database/schema.ts';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { ensureCollectorUser, issueToken } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createProject } from '@desk/domain/projects.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { anthropicTransport } from '@desk/resources/anthropic-transport.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { type PrivacyProfile, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeMessagesApi, toolTurn, toolUse } from '@tests/agent/fake-messages-api.ts';
import { setAgentSettings } from '@tests/fixtures/agent.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const MODEL = 'claude-opus-5-5';
const PROTOCOL = '2026-07-28';
const NAME = 'Erika Mustermann';
const EMAIL = 'erika.mustermann@web.de';
const API_KEY = ['sk-ant-api03-', 'Qw7'.repeat(12)].join('');
const MESSAGE = `checkout failed for customer ${NAME} (${EMAIL}): api_key=${API_KEY} was rejected`;

const Project = z.object({ project: z.object({ revision: z.number(), privacy: z.string() }) });

const SUBMISSION = {
  title: 'flow.checkout: checkout fails when the key is rejected',
  summary: 'Checking out fails. The flow returns CHECKOUT_FAILED.',
  suspectedRootCause: 'The key the checkout uses is probably no longer accepted.',
  severity: 'S2',
  severityReason: 'The feature is broken.',
  reproduction: '1. Check out a basket.\n2. Observe the error.',
  expectedResult: 'The checkout succeeds.',
  confidence: 'medium',
  confidenceReason: 'Only one trace was available.',
};

const rawError = (id: number) =>
  erroredSpanEvent({
    naturalKey: `checkout-${id}`,
    rawDigest: String(id).padStart(64, 'e'),
    occurredAt: `2026-11-13T08:0${id}:00.000Z`,
    operation: 'flow.checkout',
    errorCode: 'CHECKOUT_FAILED',
    exceptionType: 'Error',
    message: MESSAGE,
    exceptionMessage: MESSAGE,
    stacktrace: [
      `Error: ${MESSAGE}`,
      '    at charge (/home/erika/shop/src/checkout/charge.ts:12:3)',
      '    at run (/app/node_modules/hono/dist/compose.js:22:1)',
    ].join('\n'),
    traceId: '7bf92f3577b34da6a3ce929d0e0e4739',
    spanId: '20f067aa0ba902b9',
  });

async function databaseText(db: DeskDb): Promise<string> {
  const tables = await db.execute<{ name: string }>(
    sql`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
  );
  const lines: string[] = [];
  for (const { name } of tables) {
    const rows = await db.execute<{ row: string }>(
      sql`SELECT row_to_json(t)::text AS row FROM ${sql.identifier(name)} t`,
    );
    for (const { row } of rows) lines.push(`${name} ${row}`);
  }
  return lines.join('\n');
}

async function withDesk<T>(run: (desk: Awaited<ReturnType<typeof deskOn>>) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded', 'standard');
  const api = createFakeMessagesApi([
    toolTurn([toolUse('submit_triage', SUBMISSION)]),
    toolTurn([toolUse('submit_triage', SUBMISSION)]),
  ]);
  const scope = createScope({
    presets: [preset(deskDatabaseUrl, database.url), preset(anthropicTransport, api.client)],
  });
  try {
    return await run(await deskOn(scope, api));
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function deskOn(scope: ReturnType<typeof createScope>, api: ReturnType<typeof createFakeMessagesApi>) {
  const auth = await resolveAuthDeps(scope);
  const events = createTicketEvents({ onListenerError: () => undefined });
  const redact = await scope.resolve(redactUtility);
  const fingerprint = await scope.resolve(fingerprintUtility);
  const system = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
  const log = recordingLog();
  const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
  const adminToken = await mintTokenFor(auth, adminId);
  await setAgentSettings(auth, { model: MODEL });

  const app = createApp({
    ...auth,
    login: UNUSED_LOGIN,
    version: 'test',
    publicUrl: PUBLIC_URL,
    bootstrapToken: null,
    resolveSession: noSession,
    projectAccess: everyProject,
    ticketEvents: events,
    deskTickets: { redact },
    ingest: { redact, fingerprint },
    log: log.log,
    mcp: (ticketDeps) =>
      createDeskMcpEndpoint({
        auth,
        tickets: ticketDeps,
        projectAccess: everyProject,
        version: 'test',
        sourceKinds: SOURCE_KINDS,
        redact,
        log: log.log,
      }),
  });

  const collectorFor = async (errorSourceKey: string, project: string): Promise<string> => {
    await insertErrorSource(auth, errorSourceKey, { project, environmentTag: 'development' });
    const collector = await ensureCollectorUser({ ...auth, access: SYSTEM_ACCESS }, { errorSourceKey, actor: 'test' });
    if (collector.status !== 'ok') throw new Error(`no collector for ${errorSourceKey}`);
    const issued = await issueToken(auth, {
      userId: collector.userId,
      name: `${errorSourceKey} token`,
      scope: 'collector',
      ttlDays: 30,
      errorSourceId: collector.errorSourceId,
      actor: adminId,
    });
    return issued.plaintext;
  };

  const request = async (path: string, bearer: string, method = 'GET', body?: unknown, extra = {}) => {
    const response = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, text: await response.text() };
  };

  return {
    db: auth.db,
    api,
    log,
    async project(key: string, privacy: PrivacyProfile, description?: string): Promise<void> {
      const created = await createProject(
        system,
        { key, name: key.toLowerCase(), privacy, ...(description === undefined ? {} : { description }) },
        {
          kind: 'user',
          userId: adminId,
          via: 'ui',
          canForce: false,
        },
      );
      if (created.status !== 'created') throw new Error(`no project ${key}: ${created.status}`);
    },
    collectorFor,
    async send(errorSourceKey: string, token: string, id: number) {
      const answer = await request('/api/ingest/events', token, 'POST', { errorSourceKey, events: [rawError(id)] });
      expect(answer.status, answer.text).toBe(200);
    },
    async switchProfile(key: string, privacy: PrivacyProfile): Promise<void> {
      const found = Project.parse(JSON.parse((await request(`/api/projects/${key}`, adminToken)).text));
      const changed = await request(`/api/projects/${key}`, adminToken, 'PATCH', {
        revision: found.project.revision,
        privacy,
        weakenPrivacy: true,
      });
      expect(Project.parse(JSON.parse(changed.text)).project.privacy).toBe(privacy);
    },
    async triage(ticketKey: string): Promise<string> {
      const before = api.requests.length;
      const outcome = await runTriage(
        {
          db: auth.db,
          clock: auth.clock,
          ids: auth.ids,
          events,
          redact,
          transport: api.client,
          limits: DEFAULT_AGENT_LIMITS,
          log: log.log,
        },
        { ticketKey, fingerprintId: null, trigger: 'new' },
      );
      expect(outcome).toMatchObject({ status: 'succeeded' });
      return JSON.stringify(api.requests.slice(before));
    },
    async rest(ticketKey: string): Promise<string> {
      const paths = [
        `/api/tickets?project=${ticketKey.split('-')[0]}`,
        `/api/tickets/${ticketKey}`,
        `/api/tickets/${ticketKey}/history`,
        `/api/tickets/${ticketKey}/brief`,
        `/api/tickets/${ticketKey}/triage-runs`,
        `/api/tickets/${ticketKey}/lifecycle`,
      ];
      const texts: string[] = [];
      for (const path of paths) {
        const answer = await request(path, adminToken);
        expect(answer.status, `${path}: ${answer.text}`).toBe(200);
        texts.push(answer.text);
      }
      return texts.join('\n');
    },
    async mcp(ticketKey: string): Promise<string> {
      const calls: [string, Record<string, unknown>][] = [
        ['search_errors', { state: 'all' }],
        ['get_error', { key: ticketKey }],
        ['list_occurrences', { key: ticketKey }],
        ['get_evidence', { key: ticketKey }],
        ['get_ticket', { key: ticketKey }],
        ['get_ticket_history', { key: ticketKey }],
        ['get_work_context', { key: ticketKey }],
        ['get_implementation_brief', { key: ticketKey }],
        ['search_tickets', { project: ticketKey.split('-')[0] }],
        ['list_triage_runs', { key: ticketKey }],
      ];
      const texts: string[] = [];
      for (const [name, args] of calls) {
        const call = {
          jsonrpc: '2.0',
          id: texts.length + 1,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': PROTOCOL,
              'io.modelcontextprotocol/clientInfo': { name: 'privacy-walk', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        };
        const answer = await request(`${PUBLIC_URL}/mcp`, adminToken, 'POST', call, {
          host: 'desk.example.test',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL,
          'mcp-method': 'tools/call',
          'mcp-name': name,
        });
        expect(answer.text, `${name}: ${answer.text}`).not.toContain('"isError":true');
        expect(answer.text, `${name}: ${answer.text}`).toContain('"result"');
        texts.push(answer.text);
      }
      return texts.join('\n');
    },
  };
}

const found = (text: string) => [NAME, EMAIL, API_KEY].filter((value) => text.includes(value));

describe('the privacy profile of a project', () => {
  test.concurrent(
    'healthcare-de shows no name, e-mail or key anywhere; off shows the name and the e-mail and never the key',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        await desk.project('CARE', 'healthcare-de');
        await desk.project('OPEN', 'off');
        const care = await desk.collectorFor('care-push', 'CARE');
        const open = await desk.collectorFor('open-push', 'OPEN');

        await desk.send('care-push', care, 1);
        const careModel = await desk.triage('CARE-1');
        const careRest = await desk.rest('CARE-1');
        const careMcp = await desk.mcp('CARE-1');
        const careRows = await databaseText(desk.db);

        expect(careMcp).toContain('checkout failed for customer <name>');
        expect(careModel).toContain('CHECKOUT_FAILED');
        expect(careModel).toContain('<project_data>');
        expect(careModel).toContain('\\"name\\": \\"care\\"');
        expect(found(careRest)).toEqual([]);
        expect(found(careMcp)).toEqual([]);
        expect(found(careRows)).toEqual([]);
        expect(found(careModel)).toEqual([]);
        expect(found(JSON.stringify(desk.log.lines))).toEqual([]);

        await desk.send('open-push', open, 1);
        const openModel = await desk.triage('OPEN-1');
        const openRest = await desk.rest('OPEN-1');
        const openMcp = await desk.mcp('OPEN-1');
        const openRows = await databaseText(desk.db);

        expect(found(openMcp)).toEqual([NAME, EMAIL]);
        expect(found(openRows)).toEqual([NAME, EMAIL]);
        expect(found(openModel)).toEqual([NAME, EMAIL]);
        expect(openModel).toContain('secret');
        expect(found(openRest)).toEqual([NAME, EMAIL]);
        expect(found(JSON.stringify(desk.log.lines))).toEqual([]);
        expect(found(await desk.rest('CARE-1'))).toEqual([]);
        expect(found(await desk.mcp('CARE-1'))).toEqual([]);
      });
    },
  );

  test.concurrent(
    'the project block of a request follows the profile of the project and never carries a secret',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const description = `Made for the customer ${NAME} (${EMAIL}), payment key api_key=${API_KEY}`;
        await desk.project('CARE', 'healthcare-de', description);
        await desk.project('SHOP', 'standard', description);
        await desk.send('care-push', await desk.collectorFor('care-push', 'CARE'), 1);
        await desk.send('shop-push', await desk.collectorFor('shop-push', 'SHOP'), 1);

        const careModel = await desk.triage('CARE-1');
        const shopModel = await desk.triage('SHOP-1');

        expect(careModel).toContain('Made for the customer');
        expect(found(careModel)).toEqual([]);
        expect(shopModel).toContain(`Made for the customer ${NAME}`);
        expect(found(shopModel)).toEqual([NAME]);
      });
    },
  );

  test.concurrent(
    'the same raw error counts on one ticket under all three profiles and after every change',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        await desk.project('SHOP', 'standard');
        const token = await desk.collectorFor('shop-push', 'SHOP');

        await desk.send('shop-push', token, 1);
        for (const [id, profile] of [
          [2, 'off'],
          [3, 'healthcare-de'],
          [4, 'standard'],
        ] as const) {
          await desk.switchProfile('SHOP', profile);
          await desk.send('shop-push', token, id);
        }

        expect(await desk.db.select({ key: tickets.key }).from(tickets)).toEqual([{ key: 'SHOP-1' }]);
        expect(await desk.db.select({ count: fingerprints.count }).from(fingerprints)).toEqual([{ count: 4 }]);
        const stored = await desk.db
          .select({ message: errorEvents.messageRedacted, frames: errorEvents.frames })
          .from(errorEvents)
          .where(eq(errorEvents.service, 'shop-backend'))
          .orderBy(asc(errorEvents.occurredAt));
        expect(stored.map((row) => found(row.message))).toEqual([[NAME], [NAME, EMAIL], [], [NAME]]);
        expect(stored.map((row) => row.frames.map((frame) => frame.file))).toEqual(
          Array.from({ length: 4 }, () => ['shop/src/checkout/charge.ts']),
        );
      });
    },
  );
});
