import type { AuthDeps } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  ATTACHMENT_BUFFER_SLOTS,
  type AttachmentStore,
  type AttachmentSurface,
  createBufferGate,
} from '@desk/domain/ticket-attachments.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeAttachmentStore, type FakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { z } from 'zod';

export const PUBLIC_URL = 'https://desk.example.test';
const PUBLIC_HOST = 'desk.example.test';
const MODERN_VERSION = '2026-07-28';
const ACCEPT = 'application/json, text/event-stream';

export type Era = 'legacy' | 'modern';

const ContentBlock = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }),
  z.object({
    type: z.literal('resource'),
    resource: z.object({
      uri: z.string(),
      mimeType: z.string().nullish(),
      blob: z.string().nullish(),
      text: z.string().nullish(),
    }),
  }),
]);

const RpcEnvelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string(), z.null()]),
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});

const ToolResult = z.object({
  content: z.array(ContentBlock),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});

export type ContentBlockOf = z.infer<typeof ContentBlock>;

export type ToolCall = {
  isError: boolean;
  blocks: ContentBlockOf[];
  structured: Record<string, unknown> | null;
  meta: Record<string, unknown>;
  text: string;
};

export type AttachmentAppOptions = {
  maxBytes?: number;
  perTicket?: number;
  storage?: 'on' | 'off';
  bufferSlots?: number;
  wrapStore?: (store: FakeAttachmentStore) => AttachmentStore;
  wrapDb?: (db: AuthDeps['db']) => AuthDeps['db'];
  wrapRedact?: (redact: RedactUtility) => RedactUtility;
};

export type AttachmentApp = {
  auth: AuthDeps;
  ticketDeps: TicketDeps;
  store: FakeAttachmentStore;
  logs: LoggedLine[];
  adminId: string;
  memberId: string;
  adminToken: string;
  memberToken: string;
  ticketKey: string;
  newTicket(title: string): Promise<string>;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  raw(init?: {
    bearer?: string;
    body?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<Response>;
  call(bearer: string, name: string, args?: Record<string, unknown>, era?: Era): Promise<ToolCall>;
  rpc(bearer: string, method: string, params?: Record<string, unknown>, era?: Era): Promise<Record<string, unknown>>;
};

function metaFor(era: Era): Record<string, unknown> {
  if (era === 'legacy') return {};
  return {
    'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
    'io.modelcontextprotocol/clientInfo': { name: 'attachment-spec', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
}

export function toolCallMessage(
  era: Era,
  id: number,
  name: string,
  args: Record<string, unknown>,
): { headers: Record<string, string>; message: Record<string, unknown> } {
  return {
    headers:
      era === 'modern' ? { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/call', 'mcp-name': name } : {},
    message: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: metaFor(era) } },
  };
}

async function readEnvelope(response: Response): Promise<z.infer<typeof RpcEnvelope>> {
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  const json = contentType.startsWith('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .at(-1)
    : text;
  return RpcEnvelope.parse(JSON.parse(json ?? 'null'));
}

export async function withAttachmentApp(
  run: (app: AttachmentApp) => Promise<void>,
  options: AttachmentAppOptions = {},
): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const store = createFakeAttachmentStore();
    const recorded = recordingLog();
    const captured: { ticketDeps: TicketDeps | null } = { ticketDeps: null };
    const surface: AttachmentSurface = {
      deps: {
        db: options.wrapDb?.(auth.db) ?? auth.db,
        clock: auth.clock,
        ids: auth.ids,
        store: options.storage === 'off' ? null : (options.wrapStore?.(store) ?? store),
        limits: { maxBytes: options.maxBytes ?? 1_048_576, perTicket: options.perTicket ?? 5 },
        redact: options.wrapRedact?.(redact) ?? redact,
      },
      gate: createBufferGate(options.bufferSlots ?? ATTACHMENT_BUFFER_SLOTS),
    };
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents: createTicketEvents({ onListenerError: () => undefined }),
      attachments: surface,
      log: recorded.log,
      mcp: (ticketDeps) => {
        captured.ticketDeps = { ...ticketDeps, access: SYSTEM_ACCESS };
        return createDeskMcpEndpoint({
          auth,
          tickets: ticketDeps,
          version: 'test',
          sourceKinds: SOURCE_KINDS,
          redact,
          attachments: surface,
          log: recorded.log,
          projectAccess: everyProject,
        });
      },
      projectAccess: everyProject,
    });
    const ticketDeps = captured.ticketDeps;
    if (ticketDeps === null) throw new Error('createApp did not build the MCP endpoint');
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(auth, { login: 'bob', role: 'member' });
    const newTicket = async (title: string): Promise<string> => {
      const created = await createTicket(ticketDeps, {
        source: 'desk',
        fields: { title, summary: `${title} summary`, severity: 'S3', environments: ['dev'] },
        actor: SYSTEM_JOB_ACTOR,
      });
      if (created.status !== 'created') throw new Error(`seed ticket failed: ${created.status}`);
      return created.ticket.key;
    };

    const raw: AttachmentApp['raw'] = async (init = {}) => {
      const headers = new Headers({ host: PUBLIC_HOST, accept: ACCEPT, 'content-type': 'application/json' });
      for (const [name, value] of Object.entries(init.headers ?? {})) headers.set(name, value);
      if (init.bearer !== undefined) headers.set('authorization', `Bearer ${init.bearer}`);
      return app.request(`${PUBLIC_URL}/mcp`, {
        method: 'POST',
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      });
    };

    let nextId = 1;
    const rpc: AttachmentApp['rpc'] = async (bearer, method, params = {}, era = 'modern') => {
      const headers: Record<string, string> =
        era === 'modern' ? { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': method } : {};
      const toolName = params.name;
      if (era === 'modern' && method === 'tools/call' && typeof toolName === 'string') headers['mcp-name'] = toolName;
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: nextId++,
        method,
        params: { ...params, _meta: metaFor(era) },
      });
      const response = await app.request(`${PUBLIC_URL}/mcp?toolsets=all`, {
        method: 'POST',
        headers: new Headers({
          host: PUBLIC_HOST,
          accept: ACCEPT,
          'content-type': 'application/json',
          authorization: `Bearer ${bearer}`,
          ...headers,
        }),
        body,
      });
      if (response.status !== 200) throw new Error(`mcp answered ${response.status}`);
      const envelope = await readEnvelope(response);
      if (envelope.error != null) throw new Error(`mcp error ${envelope.error.code}`);
      return envelope.result ?? {};
    };

    const call: AttachmentApp['call'] = async (bearer, name, args = {}, era = 'modern') => {
      const result = ToolResult.parse(await rpc(bearer, 'tools/call', { name, arguments: args }, era));
      const first = result.content[0];
      const meta =
        first?.type === 'text' ? z.record(z.string(), z.unknown()).catch({}).parse(JSON.parse(first.text)) : {};
      return {
        isError: result.isError ?? false,
        blocks: result.content,
        structured: result.structuredContent ?? null,
        meta,
        text: result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      };
    };

    await run({
      auth,
      ticketDeps,
      store,
      logs: recorded.lines,
      adminId,
      memberId,
      adminToken: await mintTokenFor(auth, adminId),
      memberToken: await mintTokenFor(auth, memberId),
      ticketKey: await newTicket('a ticket that holds attachments'),
      newTicket,
      fetch: (path, init) => Promise.resolve(app.request(path, init)),
      raw,
      call,
      rpc,
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}
