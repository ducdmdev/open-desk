import { everyProject } from '@desk/domain/project-access.ts';
import { closeOnTrackingInputsChanged } from '@desk/domain/release-tracking-close.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import type { GithubAppTransports } from '@desk/resources/github-app-transport.ts';
import type { ReleaseVersionHttp } from '@desk/resources/release-version-http.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { createEnvironmentReader } from '@desk/scan/environment-read.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const PUBLIC_HOST = 'desk.example.test';
const PROTOCOL = '2026-07-28';
const ACCEPT = 'application/json, text/event-stream';

const Envelope = z.object({
  result: z
    .object({
      content: z.array(z.object({ type: z.literal('text'), text: z.string() })).nullish(),
      structuredContent: z.record(z.string(), z.unknown()).nullish(),
      isError: z.boolean().nullish(),
      tools: z.array(z.object({ name: z.string() })).nullish(),
    })
    .nullish(),
  error: z.object({ code: z.number() }).nullish(),
});

export type RestInit = Omit<RequestInit, 'body'> & { bearer?: string; body?: unknown };

export type ToolOutcome = { isError: boolean; data: Record<string, unknown>; text: string; rpcError: number | null };

export type DeskPair = {
  h: ReleaseHarness;
  adminId: string;
  memberId: string;
  adminToken: string;
  memberToken: string;
  rest(path: string, init?: RestInit): Promise<Response>;
  json(path: string, init?: RestInit): Promise<{ status: number; body: Record<string, unknown> }>;
  tool(token: string, name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
  toolNames(token: string): Promise<string[]>;
};

const Body = z.record(z.string(), z.unknown());

export type DeskPairOptions = {
  github?: (h: ReleaseHarness) => Pick<GithubAppTransports, 'statusOf'>;
  versions?: ReleaseVersionHttp;
};

export async function withDeskPair(
  run: (desk: DeskPair) => Promise<void>,
  options: DeskPairOptions = {},
): Promise<void> {
  await withRelease(async (h) => {
    h.ticketDeps.events.onTrackingInputsChanged(closeOnTrackingInputsChanged(h.ticketDeps));
    const auth = { ...h.auth, clock: h.clock };
    const github = options.github?.(h) ?? null;
    const { versions } = options;
    const environmentReader =
      versions === undefined
        ? {}
        : { environmentReader: createEnvironmentReader({ db: h.db, clock: h.clock, ids: h.auth.ids, versions }) };
    const app = createApp({
      ...environmentReader,
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents: h.ticketDeps.events,
      deskTickets: { redact: h.redact },
      github,
      mcp: (ticketDeps) =>
        createDeskMcpEndpoint({
          auth,
          tickets: ticketDeps,
          version: 'test',
          sourceKinds: SOURCE_KINDS,
          redact: h.redact,
          log: silentLog,
          github,
          projectAccess: everyProject,
        }),
      projectAccess: everyProject,
    });
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(auth, { login: 'bob', role: 'member' });

    const rest = async (path: string, init: RestInit = {}): Promise<Response> => {
      const { bearer, body, headers, ...others } = init;
      const merged = new Headers(headers);
      if (bearer !== undefined) merged.set('authorization', `Bearer ${bearer}`);
      if (body !== undefined) merged.set('content-type', 'application/json');
      return app.request(path, {
        ...others,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: merged,
      });
    };

    let nextId = 1;
    const call = async (token: string, method: string, params: Record<string, unknown>) => {
      const response = await app.request(`${PUBLIC_URL}/mcp?toolsets=all`, {
        method: 'POST',
        headers: {
          host: PUBLIC_HOST,
          accept: ACCEPT,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'mcp-protocol-version': PROTOCOL,
          'mcp-method': method,
          ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: nextId++,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': PROTOCOL,
              'io.modelcontextprotocol/clientInfo': { name: 'desk-pair', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
      const envelope = Envelope.parse(await response.json());
      return { result: envelope.result ?? {}, rpcError: envelope.error?.code ?? null };
    };

    await run({
      h,
      adminId,
      memberId,
      adminToken: await mintTokenFor(auth, adminId),
      memberToken: await mintTokenFor(auth, memberId),
      rest,
      json: async (path, init) => {
        const response = await rest(path, init);
        return { status: response.status, body: Body.parse(await response.json()) };
      },
      tool: async (token, name, args = {}) => {
        const { result, rpcError } = await call(token, 'tools/call', { name, arguments: args });
        return {
          isError: result.isError ?? false,
          data: result.structuredContent ?? {},
          text: (result.content ?? []).map((item) => item.text).join('\n'),
          rpcError,
        };
      },
      toolNames: async (token) =>
        ((await call(token, 'tools/list', {})).result.tools ?? []).map((entry) => entry.name).sort(),
    });
  });
}
