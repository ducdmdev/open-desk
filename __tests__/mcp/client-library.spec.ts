import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { logCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { withWatcher } from '@tests/github/harness.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const DESK_URL = 'https://desk.example.test';

const Projects = z.object({ projects: z.array(z.object({ key: z.string() })) });
const Errors = z.object({ errors: z.array(z.object({ key: z.string(), project: z.string() })) });
const OneError = z.object({ error: z.object({ key: z.string(), fingerprintRef: z.string() }) });
const Evidence = z.object({
  evidence: z.object({ key: z.string(), traces: z.array(z.object({ traceId: z.string().nonempty() })).nonempty() }),
});
const Filed = z.object({ ticket: z.object({ key: z.string(), project: z.object({ key: z.string() }) }) });

type Connect = (path: string) => Promise<Client>;

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args });
  return result.structuredContent;
}

async function withTwoProjects(
  mode: 'auto' | 'legacy',
  run: (connect: Connect, shopError: string, deskError: string) => Promise<void>,
): Promise<void> {
  await withWatcher(async (h) => {
    await insertProjects(h.auth, [{ key: 'SHOP', name: 'Online shop', isDefault: false, repos: [] }]);
    await h.addErrorSource('shop-dev', { project: 'SHOP', environment: 'dev' });
    const [deskError] = await h.ingest(logCaptures(traceIds('a', 1)));
    const [shopError] = await h.ingestInto('shop-dev', [erroredSpanEvent()]);
    if (deskError === undefined || shopError === undefined) throw new Error('ingest created no ticket');
    const token = await mintTokenFor(h.auth, await insertUser(h.auth, { login: 'alice', role: 'admin' }));
    const endpoint = createDeskMcpEndpoint({
      auth: h.auth,
      tickets: { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events },
      version: 'test',
      sourceKinds: SOURCE_KINDS,
      redact: h.redact,
      log: silentLog,
      projectAccess: async () => ({ kind: 'all' }),
    });
    const clients: Client[] = [];
    const connect: Connect = async (path) => {
      const client = new Client({ name: 'client-library-spec', version: '1' }, { versionNegotiation: { mode } });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${DESK_URL}${path}`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
          fetch: (url, init) => endpoint.fetch(new Request(url.toString(), init)),
        }),
      );
      clients.push(client);
      return client;
    };
    try {
      await run(connect, shopError, deskError);
    } finally {
      for (const client of clients) await client.close();
      await endpoint.close();
    }
  });
}

describe('the official MCP client on a desk with two projects', () => {
  test.concurrent.each(['auto', 'legacy'] as const)(
    'finds, files and moves, and a limited address hides the other project (%s)',
    async (mode) => {
      await withTwoProjects(mode, async (connect, shopError, deskError) => {
        const everywhere = await connect('/mcp');

        const { projects } = Projects.parse(await call(everywhere, 'list_projects'));
        expect(projects.map((project) => project.key)).toEqual(['DESK', 'SHOP']);
        const found = Errors.parse(await call(everywhere, 'search_errors', { project: 'SHOP' }));
        expect(found.errors).toMatchObject([{ key: shopError, project: 'SHOP' }]);
        expect(OneError.parse(await call(everywhere, 'get_error', { key: shopError })).error.key).toBe(shopError);
        expect(Evidence.parse(await call(everywhere, 'get_evidence', { key: shopError })).evidence.key).toBe(shopError);

        const task = { type: 'task', title: 'check the export', summary: 'why', acceptanceCriteria: 'done' };
        expect(await call(everywhere, 'create_ticket', task)).toMatchObject({
          error: 'project_required',
          keys: ['DESK', 'SHOP'],
        });
        const { ticket } = Filed.parse(await call(everywhere, 'create_ticket', { ...task, project: 'SHOP' }));
        expect(ticket.project.key).toBe('SHOP');
        expect(
          await call(everywhere, 'update_ticket_fields', { key: ticket.key, patch: { project: 'DESK' } }),
        ).toMatchObject({ note: `${ticket.key} keeps its key in project DESK.` });

        const hidden = OneError.parse(await call(everywhere, 'get_error', { key: deskError })).error;
        const limited = await connect('/mcp?project=SHOP');

        for (const key of [deskError, ticket.key]) {
          expect(await call(limited, 'get_ticket', { key })).toMatchObject({ error: 'ticket_not_found' });
        }
        expect(await call(limited, 'get_error', { key: hidden.fingerprintRef })).toMatchObject({
          error: 'error_not_found',
        });
        expect(await call(limited, 'search_tickets', { text: 'check the export' })).toMatchObject({
          total: 0,
          tickets: [],
        });
        expect(Errors.parse(await call(limited, 'search_errors')).errors).toMatchObject([{ key: shopError }]);
        await expect(connect('/mcp?project=NOPE')).rejects.toThrow('Unknown project in the address.');
      });
    },
  );
});
