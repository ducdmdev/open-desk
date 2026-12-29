import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { projectEnvironments } from '@desk/domain/release-environments.ts';
import { createTicketEvents, type StatusChangedEvent } from '@desk/domain/ticket-context.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { addBare, addShopTwin, observed, ticketIn } from '@tests/fixtures/move-world.ts';
import { type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROTOCOL = '2026-07-28';
const PUBLIC_URL = 'https://desk.example.test';

const Ticket = z.object({ key: z.string(), status: z.object({ key: z.string() }) });
const TicketAnswer = z.object({ ticket: Ticket, changed: z.array(z.string()) });
const Preview = z.object({
  move: z
    .object({
      to: z.object({ key: z.string(), name: z.string() }),
      reason: z.string(),
      recorded: z.array(z.string()),
    })
    .nullable(),
});
const Sightings = z.array(
  z.object({
    field: z.string(),
    place: z.object({ name: z.string(), project: z.string().nullable(), closing: z.boolean() }).nullish(),
  }),
);
const RpcEnvelope = z.object({ result: z.record(z.string(), z.unknown()) });
const ToolResult = z.object({ structuredContent: TicketAnswer, isError: z.boolean().nullish() });

type Api = {
  h: ReleaseHarness;
  told: StatusChangedEvent[];
  rest(path: string, init?: { method?: string; body?: unknown }): Promise<Response>;
  tool(name: string, args: Record<string, unknown>): Promise<z.infer<typeof ToolResult>>;
};

async function withApi(run: (api: Api) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    const scope = createScope({ presets: [preset(deskDatabaseUrl, h.url)] });
    try {
      const redact = await scope.resolve(redactUtility);
      const deps = { ...h.auth, clock: h.clock };
      const told: StatusChangedEvent[] = [];
      const ticketEvents = createTicketEvents({ onListenerError: () => undefined });
      ticketEvents.onStatusChanged((event) => {
        told.push(event);
      });
      const app = createApp({
        login: UNUSED_LOGIN,
        ...deps,
        version: 'test',
        publicUrl: PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        ticketEvents,
        mcp: (ticketDeps) =>
          createDeskMcpEndpoint({
            auth: deps,
            tickets: ticketDeps,
            version: 'test',
            sourceKinds: SOURCE_KINDS,
            redact,
            log: silentLog,
            projectAccess: everyProject,
          }),
        projectAccess: everyProject,
      });
      const token = await mintTokenFor(deps, await insertUser(deps, { login: 'alice', role: 'admin' }));
      const authorization = `Bearer ${token}`;
      await run({
        h,
        told,
        rest: async (path, init = {}) =>
          app.request(`${PUBLIC_URL}${path}`, {
            method: init.method ?? 'GET',
            headers: { authorization, 'content-type': 'application/json' },
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
          }),
        tool: async (name, args) => {
          const meta = {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL,
            'io.modelcontextprotocol/clientInfo': { name: 'project-move-spec', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          };
          const response = await app.request(`${PUBLIC_URL}/mcp`, {
            method: 'POST',
            headers: {
              host: new URL(PUBLIC_URL).host,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
              authorization,
              'mcp-protocol-version': PROTOCOL,
              'mcp-method': 'tools/call',
              'mcp-name': name,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name, arguments: args, _meta: meta },
            }),
          });
          return ToolResult.parse(RpcEnvelope.parse(await response.json()).result);
        },
      });
    } finally {
      await scope.dispose();
    }
  });
}

async function previewOf(api: Api, key: string, project: string) {
  const response = await api.rest(`/api/tickets/${key}/project-move?project=${project}`);
  return Preview.parse(await response.json()).move;
}

describe('the status follows the new project, however the project is changed', () => {
  test.concurrent('over REST, and the preview says beforehand what will happen', async () => {
    await withApi(async (api) => {
      await api.h.configure();
      await addBare(api.h);
      await addShopTwin(api.h);
      const merged = await ticketIn(api.h, 'ready-on-dev', 1);
      const open = await ticketIn(api.h, 'in-review', 2);
      const before = await observed(api.h, merged.key);

      const previews = {
        bare: await previewOf(api, merged.key, 'BARE'),
        same: await previewOf(api, merged.key, 'SAME'),
        here: await previewOf(api, merged.key, 'DESK'),
        open: await previewOf(api, open.key, 'BARE'),
      };
      const untouched = await observed(api.h, merged.key);
      api.told.length = 0;
      const response = await api.rest(`/api/tickets/${merged.key}`, { method: 'PATCH', body: { project: 'BARE' } });
      const answer = TicketAnswer.parse(await response.json());

      expect(previews).toEqual({
        bare: { to: { key: 'closed', name: 'Closed' }, reason: 'none_deploys', recorded: [] },
        same: { to: { key: 'fix-merged', name: 'Fix merged' }, reason: 'not_recorded', recorded: [] },
        here: null,
        open: null,
      });
      expect(untouched).toEqual(before);
      expect(answer.ticket.status.key).toBe('closed');
      expect(answer.changed).toContain('project');
      expect((await observed(api.h, merged.key)).statusMoves.slice(before.statusMoves.length)).toEqual([
        'ready-on-dev > closed by system',
      ]);
      expect((await api.h.historyOf(merged.key, 'project')).map((change) => change.actorKind)).toEqual(['user']);
      expect(api.told.map((event) => `${event.from.key} > ${event.to.key}`)).toEqual(['ready-on-dev > closed']);
    });
  });

  test.concurrent('keeps what was seen on the old environments, by their names', async () => {
    await withApi(async (api) => {
      await api.h.configure();
      await addBare(api.h);
      const ticket = await ticketIn(api.h, 'ready-on-dev', 1);
      const seen = async (path: string) => {
        const response = await api.rest(path);
        const body = z.object({ history: Sightings.nullish(), ticket: z.object({ history: Sightings }).nullish() });
        const found = body.parse(await response.json());
        return (found.history ?? found.ticket?.history ?? [])
          .filter((entry) => entry.field === 'environment_state')
          .map((entry) => entry.place ?? null);
      };

      expect(await seen(`/api/tickets/${ticket.key}`)).toEqual([null]);
      await api.rest(`/api/tickets/${ticket.key}`, { method: 'PATCH', body: { project: 'BARE' } });

      const moved = [{ name: 'Dev', project: 'Default', closing: false }];
      expect(await seen(`/api/tickets/${ticket.key}`)).toEqual(moved);
      expect(await seen(`/api/tickets/${ticket.key}/history`)).toEqual(moved);
    });
  });

  test.concurrent('keeps the name of an old environment also after its project removed it', async () => {
    await withApi(async (api) => {
      await api.h.configure();
      await addBare(api.h);
      const ticket = await ticketIn(api.h, 'ready-on-dev', 1);
      await api.rest(`/api/tickets/${ticket.key}`, { method: 'PATCH', body: { project: 'BARE' } });
      await api.h.db.update(ticketEnvironmentStates).set({ deletedAt: api.h.clock.nowDate() });
      const desk = await projectEnvironments({ ...api.h.fixDeps, access: SYSTEM_ACCESS }, 'DESK');
      const rest = desk?.environments.filter((environment) => environment.key !== 'dev') ?? [];
      const saved = await saveEnvironments({ ...api.h.fixDeps, access: SYSTEM_ACCESS }, rest.map(inputOf), {
        project: 'DESK',
      });
      expect(saved.status).toBe('ok');

      const response = await api.rest(`/api/tickets/${ticket.key}`);
      const history = z.object({ ticket: z.object({ history: Sightings }) }).parse(await response.json())
        .ticket.history;

      expect(history.filter((entry) => entry.field === 'environment_state').map((entry) => entry.place)).toEqual([
        { name: 'Dev', project: 'Default', closing: false },
      ]);
    });
  });

  test.concurrent('over MCP', async () => {
    await withApi(async (api) => {
      await api.h.configure();
      await addBare(api.h);
      const ticket = await ticketIn(api.h, 'fix-merged', 1);
      api.told.length = 0;

      const answer = await api.tool('update_ticket_fields', { key: ticket.key, patch: { project: 'BARE' } });

      expect(answer.structuredContent.ticket.status.key).toBe('closed');
      expect((await observed(api.h, ticket.key)).comments).toEqual([
        'Moved to Closed. No environment of bare deploys its fix.',
      ]);
      expect((await api.h.historyOf(ticket.key, 'project')).map((change) => change.actorKind)).toEqual(['user']);
      expect(api.told.map((event) => `${event.from.key} > ${event.to.key}`)).toEqual(['fix-merged > closed']);
    });
  });

  test.concurrent('a refused move over REST changes nothing', async () => {
    await withApi(async (api) => {
      await api.h.configure();
      const ticket = await ticketIn(api.h, 'fix-merged', 1);
      const before = await observed(api.h, ticket.key);

      const response = await api.rest(`/api/tickets/${ticket.key}`, { method: 'PATCH', body: { project: 'NOPE' } });
      const preview = await api.rest(`/api/tickets/${ticket.key}/project-move?project=NOPE`);

      expect([response.status, preview.status]).toEqual([400, 400]);
      expect(await observed(api.h, ticket.key)).toEqual(before);
    });
  });

  test.concurrent('Settings closes tickets by saving environments only when the body asks for it', async () => {
    await withApi(async (api) => {
      await api.h.configure();
      const ticket = await ticketIn(api.h, 'fix-merged', 1);
      const current = await projectEnvironments(api.h.ticketDeps, 'DESK');
      const before = await observed(api.h, ticket.key);
      const put = (body: Record<string, unknown>) =>
        api.rest('/api/projects/DESK/environments', { method: 'PUT', body });
      api.told.length = 0;

      const refused = await put({ revision: current?.revision, environments: [] });
      const stale = await put({ revision: (current?.revision ?? 0) + 1, environments: [], closeTickets: true });

      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'closes_tickets', count: 1, tickets: [ticket.key] });
      expect(await stale.json()).toMatchObject({ error: 'project_changed' });
      expect(await projectEnvironments(api.h.ticketDeps, 'DESK')).toEqual(current);
      expect(await observed(api.h, ticket.key)).toEqual(before);
      expect(api.told).toEqual([]);

      const saved = await put({ revision: current?.revision, environments: [], closeTickets: true });

      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({ revision: (current?.revision ?? 0) + 1, environments: [] });
      expect(await api.h.statusOf(ticket.key)).toBe('closed');
      expect((await api.h.commentsOf(ticket.key)).at(-1)).toBe(
        'Moved to Closed. The environments of Default changed. None deploys its fix.',
      );
      expect(api.told.map((event) => `${event.from.key} > ${event.to.key}`)).toEqual(['fix-merged > closed']);
    });
  });

  test.concurrent('Settings switches environments off without a question, and the ticket waits', async () => {
    await withApi(async (api) => {
      await api.h.configure();
      const ticket = await ticketIn(api.h, 'fix-merged', 1);
      const current = await projectEnvironments(api.h.ticketDeps, 'DESK');

      const response = await api.rest('/api/projects/DESK/environments', {
        method: 'PUT',
        body: {
          revision: current?.revision,
          environments: (current?.environments ?? []).map((view) => ({ ...inputOf(view), enabled: false })),
        },
      });

      expect(response.status).toBe(200);
      expect(await api.h.statusOf(ticket.key)).toBe('fix-merged');
    });
  });
});
