import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import type { TokenPrincipal } from '@desk/domain/auth.ts';
import { fingerprintRef } from '@desk/domain/errors.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { moveTicket } from '@desk/domain/tickets.ts';
import { createLessonHarvester } from '@desk/github/lessons-harvest.ts';
import { registerLessonTools } from '@desk/mcp/lesson-tools.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROTOCOL = '2026-07-28';
const PUBLIC_URL = 'https://errors.example.test';

const RpcEnvelope = z.object({
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});
const ToolResult = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});

type Fetcher = { fetch(request: Request): Promise<Response> };

async function call(
  endpoint: Fetcher,
  token: string | null,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown>; text: string }> {
  const method = 'tools/call';
  const meta = {
    'io.modelcontextprotocol/protocolVersion': PROTOCOL,
    'io.modelcontextprotocol/clientInfo': { name: 'lesson-tools-spec', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const response = await endpoint.fetch(
    new Request(`${PUBLIC_URL}/mcp`, {
      method: 'POST',
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': PROTOCOL,
        'mcp-method': method,
        'mcp-name': name,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name, arguments: args, _meta: meta } }),
    }),
  );
  expect(response.status).toBe(200);
  const envelope = RpcEnvelope.parse(await response.json());
  const result = ToolResult.parse(envelope.result);
  return {
    isError: result.isError ?? false,
    data: result.structuredContent ?? {},
    text: result.content.map((item) => item.text).join('\n'),
  };
}

async function fingerprintRefOf(h: WatcherHarness, key: string): Promise<string> {
  const [row] = await h.db
    .select({ hash: fingerprints.hash })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no fingerprint for ${key}`);
  return fingerprintRef(row.hash);
}

describe('triage_feedback and lessons_stats over MCP', () => {
  test.concurrent(
    'feedback takes an ed- ref and the key of a grouped ticket in any letter case; the grouped ticket is not a lesson of its own',
    async () => {
      await withWatcher(async (h) => {
        const endpoint = createDeskMcpEndpoint({
          auth: h.auth,
          tickets: {
            db: h.db,
            clock: h.clock,
            ids: h.ids,
            events: createTicketEvents({ onListenerError: () => undefined }),
          },
          version: 'test',
          sourceKinds: SOURCE_KINDS,
          redact: h.redact,
          log: silentLog,
          projectAccess: everyProject,
        });
        const member = await mintTokenFor(
          h.auth,
          await insertUser(h.auth, { login: 'bob', role: 'member', internalTeam: true }),
        );
        const outsider = await mintTokenFor(h.auth, await insertUser(h.auth, { login: 'carol', role: 'member' }));
        const traces = traceIds('a', 4);
        await h.ingest(logCaptures(traces));
        await h.ingest(spanCaptures(traces));
        await h.deskSweep().tick();
        const groupedRef = await fingerprintRefOf(h, 'DESK-1');
        const canonicalRef = await fingerprintRefOf(h, 'DESK-2');
        h.clock.advance(60_000);
        const closed = await moveTicket(
          {
            db: h.db,
            clock: h.clock,
            ids: h.ids,
            events: createTicketEvents({ onListenerError: () => undefined }),
            access: SYSTEM_ACCESS,
          },
          { key: 'DESK-2', to: 'closed', force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
        );
        expect(closed.status).toBe('moved');
        const harvest = createLessonHarvester({
          db: h.db,
          clock: h.clock,
          ids: h.ids,
          redact: h.redact,
          repos: {
            list: async () => [{ owner: 'acme', name: 'shop' }],
            paused: () => false,
            transport: () => h.transport,
          },
          log: silentLog,
        });
        expect(await harvest.pass()).toEqual({ status: 'ok', harvested: 1 });
        const feedback = (key: string) => call(endpoint, member, 'triage_feedback', { key, verdict: 'correct' });
        const expected = { ticketKey: 'DESK-2', verdict: 'confirmed', computedVerdict: 'no_fix_pr' };

        for (const key of ['DESK-2', 'DESK-1', 'desk-1', 'Desk-2', canonicalRef, groupedRef]) {
          const recorded = await feedback(key);
          expect(recorded.data, key).toEqual(expected);
        }
        for (const key of ['ed-0000000000000000', 'DESK-99']) {
          const missing = await feedback(key);
          expect(missing.isError, key).toBe(true);
          expect(missing.data, key).toMatchObject({ error: 'lesson_not_found' });
        }
        const outside = await call(endpoint, outsider, 'triage_feedback', { key: 'DESK-2', verdict: 'correct' });
        expect(outside.data).toEqual(expected);
        for (const key of ['ed-ABCDEF0123456789', '#2', '2']) {
          const malformed = await feedback(key);
          expect(malformed.isError, key).toBe(true);
          expect(malformed.text, key).toContain('Input validation error');
        }

        const stats = await call(endpoint, member, 'lessons_stats', {});
        expect(stats.data).toMatchObject({ overall: { total: 1, noFixPr: 1, confirmed: 0, accuracy: null } });
      });
    },
  );

  test.concurrent('triage_feedback answers lessons_unavailable when the desk has no redaction utility', async () => {
    await withWatcher(async (h) => {
      const principal: TokenPrincipal = {
        userId: 'user-1',
        handle: 'bob',
        role: 'member',
        expiresAt: h.clock.now().add({ hours: 1 }),
        via: 'token',
        tokenId: 'token-1',
        errorSourceId: null,
      };
      const failures: string[] = [];
      const handler = createMcpHandler(
        () => {
          const server = new McpServer({ name: 'lesson-tools-spec', version: '1' });
          registerLessonTools(server, {
            tickets: {
              db: h.db,
              clock: h.clock,
              ids: h.ids,
              events: createTicketEvents({ onListenerError: () => undefined }),
              access: SYSTEM_ACCESS,
            },
            principal,
            installationName: 'open-desk',
            redact: null,
            connection: {
              access: SYSTEM_ACCESS,
              limited: false,
              projects: [],
              limitedTo: null,
              exampleProject: 'SHOP',
              exampleKey: 'SHOP-12',
            },
            onToolError: (tool) => failures.push(tool),
          });
          return server;
        },
        { responseMode: 'json', maxSubscriptions: 0 },
      );

      const refused = await call(handler, null, 'triage_feedback', { key: 'DESK-1', verdict: 'correct' });
      const stats = await call(handler, null, 'lessons_stats', {});

      expect(refused.isError).toBe(true);
      expect(refused.data).toEqual({ error: 'lessons_unavailable' });
      expect(stats.isError).toBe(false);
      expect(stats.data).toMatchObject({ months: [], overall: { total: 0, accuracy: null } });
      expect(failures).toEqual([]);
    });
  });
});
