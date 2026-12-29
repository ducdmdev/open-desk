import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { silentLog } from '@tests/fixtures/log.ts';
import { mintTokenFor } from '@tests/foundation.ts';
import type { WatcherHarness } from '@tests/github/harness.ts';
import { z } from 'zod';

const DESK_URL = 'https://desk.example.test';

export type McpCall = (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;

export type McpConnect = (userId: string, query?: string) => Promise<McpCall>;

const Data = z.record(z.string(), z.unknown());

export async function withMcpClients(h: WatcherHarness, run: (connect: McpConnect) => Promise<void>): Promise<void> {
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
  try {
    await run(async (userId, query = '') => {
      const token = await mintTokenFor(h.auth, userId);
      const client = new Client({ name: 'desk-spec', version: '1' }, { versionNegotiation: { mode: 'auto' } });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${DESK_URL}/mcp?toolsets=all${query}`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
          fetch: (url, init) => endpoint.fetch(new Request(url.toString(), init)),
        }),
      );
      clients.push(client);
      return async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        const data = Data.parse(result.structuredContent);
        if (result.isError === true) throw new Error(`${name}: ${JSON.stringify(data)}`);
        return data;
      };
    });
  } finally {
    for (const client of clients) await client.close();
    await endpoint.close();
  }
}
