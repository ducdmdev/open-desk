import { tickets } from '@desk/database/schemas/tickets.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { updateFields } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { RELEASE_REPO, type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROTOCOL = '2026-07-28';
const PUBLIC_URL = 'https://desk.example.test';
const PUBLIC_HOST = 'desk.example.test';

const RpcEnvelope = z.object({ result: z.record(z.string(), z.unknown()).nullish() });
const ToolResult = z.object({
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});

type Desk = {
  h: ReleaseHarness;
  call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: unknown }>;
};

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    const scope = createScope({ presets: [preset(deskDatabaseUrl, h.url)] });
    try {
      const redact = await scope.resolve(redactUtility);
      const app = createApp({
        login: UNUSED_LOGIN,
        ...h.auth,
        version: 'test',
        publicUrl: PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        mcp: (ticketDeps) =>
          createDeskMcpEndpoint({
            auth: h.auth,
            tickets: ticketDeps,
            version: 'test',
            sourceKinds: SOURCE_KINDS,
            redact,
            log: silentLog,
            projectAccess: everyProject,
          }),
        projectAccess: everyProject,
      });
      const token = await mintTokenFor(
        h.auth,
        await insertUser(h.auth, { login: 'bob', role: 'member', internalTeam: true }),
      );
      const call = async (name: string, args: Record<string, unknown>) => {
        const meta = {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientInfo': { name: 'fix-required-spec', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        };
        const response = await app.request(`${PUBLIC_URL}/mcp`, {
          method: 'POST',
          headers: {
            host: PUBLIC_HOST,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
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
        expect(response.status).toBe(200);
        const result = ToolResult.parse(RpcEnvelope.parse(await response.json()).result);
        return { isError: result.isError ?? false, data: result.structuredContent ?? {} };
      };
      await run({ h, call });
    } finally {
      await scope.dispose();
    }
  });
}

describe('set_fix_required over /mcp', () => {
  test.concurrent(
    'an exclusion that completes the closing environment closes the ticket and keeps hotfix and production like any other label',
    async () => {
      await withDesk(async ({ h, call }) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 651 }, { prNumber: 652 }] });
        await updateFields(h.ticketDeps, {
          key: ticket.key,
          patch: { labels: ['hotfix', 'production', 'billing'] },
          actor: SYSTEM_JOB_ACTOR,
        });
        await h.db
          .update(tickets)
          .set({ githubLabels: ['hotfix'] })
          .where(eq(tickets.id, ticket.id));
        await recordDeployment(
          { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
          {
            ticketId: ticket.id,
            environmentId: h.environmentIds.production ?? '',
            version: '1.116.1',
            deployedAt: h.clock.nowDate(),
            fixIds: ticket.fixIds.slice(0, 1),
            mode: 'apply',
          },
        );
        expect(await h.statusOf(ticket.key)).toBe('fix-merged');

        const excluded = await call('set_fix_required', {
          key: ticket.key,
          url: `https://github.com/${RELEASE_REPO}/pull/652`,
          required: false,
          reason: 'only mentions the issue',
        });

        expect(excluded).toMatchObject({ isError: false, data: { changed: true, requiredFixes: 1 } });
        expect(await h.statusOf(ticket.key)).toBe('closed');
        const [stored] = await h.db.select().from(tickets).where(eq(tickets.id, ticket.id));
        expect(stored).toMatchObject({ labels: ['billing', 'hotfix', 'production'], githubLabels: ['hotfix'] });
      });
    },
  );
});
