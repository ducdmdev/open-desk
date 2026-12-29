import { everyProject } from '@desk/domain/project-access.ts';
import { createBufferGate } from '@desk/domain/ticket-attachments.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const WITH_THE_MOVE_TOOL = { admin: 57_447, member: 43_782 };
const ASKING_TOOK = 1_096;
const GROWTH_LIMIT = 1.03;
const DEFAULT_LIST_LIMIT = 24_000;

const Listed = z.object({ result: z.object({ tools: z.array(z.record(z.string(), z.unknown())) }) });

const unread = async (): Promise<never> => {
  throw new Error('the size spec reads no source');
};

type Role = 'admin' | 'member';

async function listSizes(query: string): Promise<Record<Role, number>> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const endpoint = createDeskMcpEndpoint({
      auth,
      tickets: { ...auth, events: createTicketEvents({ onListenerError: () => undefined }) },
      version: 'test',
      redact,
      sourceKinds: auth.sourceKinds,
      attachments: {
        deps: {
          db: auth.db,
          clock: auth.clock,
          ids: auth.ids,
          store: createFakeAttachmentStore(),
          limits: { maxBytes: 1_048_576, perTicket: 5 },
          redact,
        },
        gate: createBufferGate(2),
      },
      telemetry: { fetch: unread },
      log: silentLog,
      projectAccess: everyProject,
    });
    const sizeFor = async (role: Role) => {
      const token = await mintTokenFor(auth, await insertUser(auth, { login: `size-${role}`, role }));
      const response = await endpoint.fetch(
        new Request(`${PUBLIC_URL}/mcp${query}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
      );
      const text = await response.text();
      const json = (response.headers.get('content-type') ?? '').startsWith('text/event-stream')
        ? (
            text
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .at(-1) ?? ''
          ).slice('data:'.length)
        : text;
      const tools = Listed.parse(JSON.parse(json)).result.tools;
      return new TextEncoder().encode(JSON.stringify(tools)).byteLength;
    };

    const sizes = { admin: await sizeFor('admin'), member: await sizeFor('member') };
    await endpoint.close();
    return sizes;
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('the MCP tool list', () => {
  test.concurrent(
    'with every set is at most 3 percent larger than after move_matching_tickets was added, plus what asking takes',
    async ({ expect }) => {
      const sizes = await listSizes('?toolsets=all');

      expect(sizes.admin).toBeLessThanOrEqual(Math.floor(WITH_THE_MOVE_TOOL.admin * GROWTH_LIMIT) + ASKING_TOOK);
      expect(sizes.member).toBeLessThanOrEqual(Math.floor(WITH_THE_MOVE_TOOL.member * GROWTH_LIMIT) + ASKING_TOOK);
    },
  );

  test.concurrent(`without sets on the address is at most ${DEFAULT_LIST_LIMIT} characters`, async ({ expect }) => {
    const sizes = await listSizes('');

    expect(sizes.member).toBeLessThanOrEqual(DEFAULT_LIST_LIMIT);
    expect(sizes.admin).toBeLessThanOrEqual(DEFAULT_LIST_LIMIT);
  });
});
