import { tickets } from '@desk/database/schemas/tickets.ts';
import { DESK_MCP_TOOL_NAMES } from '@desk/mcp/tools.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const RULES = '/api/release-tracking/rules';

const RulesRead = z.object({
  rules: z.array(
    z.object({
      position: z.number(),
      outcome: z.enum(['tracked', 'untracked']),
      labels: z.array(z.string()),
      sources: z.array(z.string()),
      types: z.array(z.string()),
      repos: z.array(z.string()),
      note: z.string().nullable(),
      summary: z.string().nonempty(),
    }),
  ),
  revision: z.string().nonempty(),
});

const RulesSaved = RulesRead.extend({
  closed: z.array(z.object({ key: z.string(), from: z.string() })),
  failed: z.array(z.string()),
});

const Refusal = z.object({ error: z.string(), reason: z.string().nullish() });

const Verdict = z.object({
  tracked: z.boolean(),
  by: z.enum(['override', 'rule', 'default']),
  rulePosition: z.number().nullable(),
  ruleSummary: z.string().nullable(),
  note: z.string().nullable(),
});

const Answer = z.object({
  ticket: z.object({
    key: z.string(),
    status: z.object({ key: z.string() }),
    releaseTracking: z.string(),
    releaseTracked: Verdict,
  }),
});

const Listed = z.object({
  tickets: z.array(z.object({ key: z.string(), releaseTracked: Verdict, status: z.object({ key: z.string() }) })),
  total: z.number(),
});

const OVERRIDDEN = { tracked: false, by: 'override', rulePosition: null, ruleSummary: null, note: null } as const;

const NO_RELEASE = { outcome: 'untracked', labels: ['no-release'] } as const;

const INVALID_RULES = {
  too_many: Array.from({ length: 51 }, (_, index) => ({ outcome: 'untracked', labels: [`label-${index}`] })),
  invalid_label: [{ outcome: 'untracked', labels: ['  '] }],
  invalid_repo: [{ outcome: 'untracked', repos: ['not-a-repo'] }],
  note_too_long: [{ outcome: 'untracked', labels: ['x'], note: 'n'.repeat(201) }],
  duplicate_rule: [
    { outcome: 'untracked', labels: ['Same'] },
    { outcome: 'tracked', labels: ['same'] },
  ],
} as const;

describe('release tracking rules over REST and MCP', () => {
  test.concurrent('both surfaces read and write the same rules and answer the same view', async () => {
    await withDeskPair(async (desk) => {
      const empty = RulesRead.parse((await desk.json(RULES, { bearer: desk.adminToken })).body);
      const emptyViaMcp = await desk.tool(desk.adminToken, 'list_release_tracking_rules');
      expect(empty.rules).toEqual([]);
      expect(emptyViaMcp).toMatchObject({ isError: false, data: empty });

      const savedViaRest = await desk.json(RULES, {
        method: 'PUT',
        bearer: desk.adminToken,
        body: {
          revision: empty.revision,
          rules: [{ outcome: 'untracked', labels: [' No-Release ', 'chore'], note: ' skip ' }],
        },
      });
      const first = RulesSaved.parse(savedViaRest.body);
      expect(savedViaRest.status).toBe(200);
      expect(first).toMatchObject({
        rules: [{ position: 1, outcome: 'untracked', labels: ['chore', 'no-release'], note: 'skip' }],
        closed: [],
        failed: [],
      });
      expect(first.revision).not.toBe(empty.revision);
      const listed = await desk.tool(desk.adminToken, 'list_release_tracking_rules');
      expect(listed.data).toEqual({ rules: first.rules, revision: first.revision });

      const savedViaMcp = await desk.tool(desk.adminToken, 'set_release_tracking_rules', {
        revision: first.revision,
        rules: [NO_RELEASE, { outcome: 'tracked', types: ['bug'], repos: ['Acme/Shop'], note: null }],
      });
      expect(savedViaMcp.isError).toBe(false);
      const second = RulesSaved.parse(savedViaMcp.data);
      expect(second.rules.map((entry) => [entry.position, entry.outcome, entry.repos])).toEqual([
        [1, 'untracked', []],
        [2, 'tracked', ['acme/shop']],
      ]);
      const readBack = await desk.json(RULES, { bearer: desk.memberToken });
      expect(readBack).toEqual({ status: 200, body: { rules: second.rules, revision: second.revision } });
    });
  });

  test.concurrent('a member reads the rules, REST refuses a member write and MCP does not offer it', async () => {
    await withDeskPair(async (desk) => {
      const before = RulesRead.parse((await desk.json(RULES, { bearer: desk.memberToken })).body);
      const body = { revision: before.revision, rules: [NO_RELEASE] };

      const viaRest = await desk.json(RULES, { method: 'PUT', bearer: desk.memberToken, body });
      const viaMcp = await desk.tool(desk.memberToken, 'set_release_tracking_rules', body);
      const anonymous = await desk.json(RULES);

      expect(viaRest).toEqual({ status: 403, body: { error: 'forbidden' } });
      expect(await desk.toolNames(desk.memberToken)).not.toContain('set_release_tracking_rules');
      expect(await desk.toolNames(desk.adminToken)).toContain('set_release_tracking_rules');
      expect(viaMcp).toMatchObject({ isError: false, data: {}, rpcError: -32602 });
      expect(anonymous.status).toBe(401);
      expect((await desk.tool(desk.memberToken, 'list_release_tracking_rules')).data).toEqual(before);
      expect((await desk.json(RULES, { bearer: desk.adminToken })).body).toEqual(before);
    });
  });

  test.concurrent('a stale revision is refused with the current rules on both surfaces', async () => {
    await withDeskPair(async (desk) => {
      const initial = RulesRead.parse((await desk.json(RULES, { bearer: desk.adminToken })).body);
      const current = RulesSaved.parse(
        (
          await desk.json(RULES, {
            method: 'PUT',
            bearer: desk.adminToken,
            body: { revision: initial.revision, rules: [NO_RELEASE] },
          })
        ).body,
      );
      const stale = { revision: initial.revision, rules: [{ outcome: 'tracked', labels: ['other'] }] };
      const expected = {
        error: 'rules_changed',
        rules: current.rules,
        revision: current.revision,
        changedBy: 'alice',
        changedAt: expect.any(String),
      };

      const viaRest = await desk.json(RULES, { method: 'PUT', bearer: desk.adminToken, body: stale });
      const viaMcp = await desk.tool(desk.adminToken, 'set_release_tracking_rules', stale);

      expect(viaRest).toEqual({ status: 409, body: expected });
      expect(viaMcp).toMatchObject({ isError: true, data: expected });
    });
  });

  test.concurrent(
    'every invalid reason is a 400 over REST and a failure over MCP, and a bad shape names no reason',
    async () => {
      await withDeskPair(async (desk) => {
        const before = RulesRead.parse((await desk.json(RULES, { bearer: desk.adminToken })).body);

        const answers = await Promise.all(
          Object.entries(INVALID_RULES).map(async ([reason, rules]) => {
            const body = { revision: before.revision, rules };
            const rest = await desk.json(RULES, { method: 'PUT', bearer: desk.adminToken, body });
            const tool = await desk.tool(desk.adminToken, 'set_release_tracking_rules', body);
            return [reason, rest, tool.isError, tool.data] as const;
          }),
        );

        for (const [reason, rest, toolFailed, toolData] of answers) {
          const refusal = { error: 'invalid_release_tracking_rules', reason };
          expect([reason, rest.status, rest.body]).toEqual([reason, 400, refusal]);
          expect([reason, toolFailed, toolData]).toEqual([reason, true, refusal]);
        }
        const misshapen = { revision: before.revision, rules: [], extra: true };
        const restShape = await desk.json(RULES, { method: 'PUT', bearer: desk.adminToken, body: misshapen });
        const toolShape = await desk.tool(desk.adminToken, 'set_release_tracking_rules', misshapen);
        expect(restShape.status).toBe(400);
        expect(Refusal.parse(restShape.body)).toMatchObject({ error: 'invalid_request' });
        expect(toolShape.isError).toBe(true);
        expect(toolShape.data).toEqual({});
        expect(toolShape.text).toContain('Input validation error');
        expect((await desk.json(RULES, { bearer: desk.adminToken })).body).toEqual(before);
      });
    },
  );

  test.concurrent('a note with a secret is refused alike over REST and MCP, and names its rule', async () => {
    await withDeskPair(async (desk) => {
      const before = RulesRead.parse((await desk.json(RULES, { bearer: desk.adminToken })).body);
      const body = {
        revision: before.revision,
        rules: [NO_RELEASE, { outcome: 'tracked', labels: ['hot'], note: `ghs_${'a1B2c3D4'.repeat(5)}` }],
      };
      const fields = [{ field: 'rules.1.note', rule: 'secret', hint: expect.any(String) }];

      const viaRest = await desk.json(RULES, { method: 'PUT', bearer: desk.adminToken, body });
      const viaMcp = await desk.tool(desk.adminToken, 'set_release_tracking_rules', body);

      expect(viaRest).toEqual({ status: 422, body: { error: 'text_refused', fields } });
      expect(viaMcp).toMatchObject({ isError: true, data: { error: 'text_refused', fields } });
      expect((await desk.json(RULES, { bearer: desk.adminToken })).body).toEqual(before);
    });
  });

  test.concurrent('saving rules reports the tickets it closed, over REST and over MCP', async () => {
    await withDeskPair(async ({ h, adminToken, rest, json, tool }) => {
      const merged = await h.ticket({ status: 'fix-merged' });
      const deployed = await h.ticket({ status: 'ready-on-dev' });
      const bystander = await h.ticket({ status: 'backlog' });
      await h.db
        .update(tickets)
        .set({ labels: ['no-release'] })
        .where(eq(tickets.id, merged.id));
      await h.db
        .update(tickets)
        .set({ labels: ['chore'] })
        .where(eq(tickets.id, deployed.id));
      await h.db
        .update(tickets)
        .set({ labels: ['no-release'] })
        .where(eq(tickets.id, bystander.id));
      const initial = RulesRead.parse((await json(RULES, { bearer: adminToken })).body);
      const ask = /ask them, then send closeTickets: true/;

      const firstSave = { revision: initial.revision, rules: [NO_RELEASE] };
      const unasked = await json(RULES, { method: 'PUT', bearer: adminToken, body: firstSave });
      const declined = await json(RULES, {
        method: 'PUT',
        bearer: adminToken,
        body: { ...firstSave, closeTickets: false },
      });
      expect(unasked).toEqual({ status: 409, body: { error: 'closes_tickets', count: 1, tickets: [merged.key] } });
      expect(declined).toEqual(unasked);
      expect((await json(RULES, { bearer: adminToken })).body).toEqual(initial);
      expect(await h.statusOf(merged.key)).toBe('fix-merged');

      const viaRest = RulesSaved.parse(
        (await json(RULES, { method: 'PUT', bearer: adminToken, body: { ...firstSave, closeTickets: true } })).body,
      );
      const secondSave = {
        revision: viaRest.revision,
        rules: [NO_RELEASE, { outcome: 'untracked', labels: ['chore'] }],
      };
      const unaskedViaMcp = await tool(adminToken, 'set_release_tracking_rules', secondSave);
      expect(unaskedViaMcp.isError).toBe(true);
      expect(unaskedViaMcp.data).toEqual({
        error: 'closes_tickets',
        count: 1,
        tickets: [deployed.key],
        hint: expect.stringMatching(ask),
      });
      expect((await tool(adminToken, 'list_release_tracking_rules')).data).toEqual({
        rules: viaRest.rules,
        revision: viaRest.revision,
      });
      expect(await h.statusOf(deployed.key)).toBe('ready-on-dev');

      const viaMcp = await tool(adminToken, 'set_release_tracking_rules', { ...secondSave, closeTickets: true });

      expect(viaRest.closed).toEqual([{ key: merged.key, from: 'fix-merged' }]);
      expect(viaMcp.data).toMatchObject({ closed: [{ key: deployed.key, from: 'ready-on-dev' }], failed: [] });
      expect(await Promise.all([merged, deployed, bystander].map((ticket) => h.statusOf(ticket.key)))).toEqual([
        'closed',
        'closed',
        'backlog',
      ]);
      const summary = expect.stringContaining('no-release');
      const ruled = { tracked: false, by: 'rule', rulePosition: 1, ruleSummary: summary, note: null };
      const restRead = Answer.parse((await json(`/api/tickets/${bystander.key}`, { bearer: adminToken })).body);
      const mcpRow = Listed.parse((await tool(adminToken, 'search_tickets', { status: ['backlog'] })).data);
      expect(restRead.ticket.releaseTracked).toEqual(ruled);
      expect(mcpRow.tickets.map((row) => [row.key, row.releaseTracked])).toEqual([[bystander.key, ruled]]);
      expect((await rest('/api/release-tracking/rules')).status).toBe(401);
    });
  });
});

describe('the release tracking override and verdict over REST and MCP', () => {
  test.concurrent('an untracked override answers the ticket already closed on both surfaces', async () => {
    await withDeskPair(async ({ h, adminToken, memberToken, json, tool }) => {
      const viaRest = await h.ticket({ status: 'fix-merged' });
      const viaMcp = await h.ticket({ status: 'ready-on-staging' });

      const patched = await json(`/api/tickets/${viaRest.key}`, {
        method: 'PATCH',
        bearer: memberToken,
        body: { releaseTracking: 'untracked' },
      });
      const updated = await tool(adminToken, 'update_ticket_fields', {
        key: viaMcp.key,
        patch: { releaseTracking: 'untracked' },
      });

      expect(patched.status).toBe(200);
      expect(Answer.parse(patched.body).ticket).toEqual({
        key: viaRest.key,
        status: expect.objectContaining({ key: 'closed' }),
        releaseTracking: 'untracked',
        releaseTracked: OVERRIDDEN,
      });
      expect(updated.isError).toBe(false);
      expect(Answer.parse(updated.data).ticket).toEqual({
        key: viaMcp.key,
        status: expect.objectContaining({ key: 'closed' }),
        releaseTracking: 'untracked',
        releaseTracked: OVERRIDDEN,
      });
      expect(await h.statusOf(viaRest.key)).toBe('closed');
      expect(await h.statusOf(viaMcp.key)).toBe('closed');
    });
  });

  test.concurrent(
    'the releaseTracked and boardVisibility filters select the same tickets over REST and MCP',
    async () => {
      await withDeskPair(async ({ h, adminToken, json, tool }) => {
        const tracked = await h.ticket({ status: 'fix-merged' });
        const untracked = await h.ticket({ status: 'backlog' });
        await h.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, untracked.id));

        const restUntracked = Listed.parse(
          (await json('/api/tickets?releaseTracked=false', { bearer: adminToken })).body,
        );
        const mcpUntracked = Listed.parse((await tool(adminToken, 'search_tickets', { releaseTracked: false })).data);
        const restTracked = Listed.parse((await json('/api/tickets?releaseTracked=true', { bearer: adminToken })).body);
        const mcpTracked = Listed.parse((await tool(adminToken, 'search_tickets', { releaseTracked: true })).data);
        const restColumn = Listed.parse(
          (await json('/api/tickets?boardVisibility=column', { bearer: adminToken })).body,
        );
        const mcpArchive = Listed.parse(
          (await tool(adminToken, 'search_tickets', { boardVisibility: 'archive' })).data,
        );

        expect(restUntracked.tickets.map((ticket) => [ticket.key, ticket.releaseTracked])).toEqual([
          [untracked.key, OVERRIDDEN],
        ]);
        expect(mcpUntracked).toEqual(restUntracked);
        expect(restTracked.tickets.map((ticket) => [ticket.key, ticket.releaseTracked])).toEqual([
          [tracked.key, { tracked: true, by: 'default', rulePosition: null, ruleSummary: null, note: null }],
        ]);
        expect(mcpTracked).toEqual(restTracked);
        expect(restColumn.total).toBe(2);
        expect(mcpArchive.total).toBe(0);
        expect((await json('/api/tickets?releaseTracked=maybe', { bearer: adminToken })).status).toBe(400);
        expect((await json('/api/tickets?boardVisibility=hidden', { bearer: adminToken })).status).toBe(400);
        expect((await tool(adminToken, 'search_tickets', { releaseTracked: 'maybe' })).isError).toBe(true);
      });
    },
  );
});

describe('which surfaces carry release tracking', () => {
  test.concurrent('the rules routes exist and the rule tools follow the role', async () => {
    await withDeskPair(async (desk) => {
      const admin = await desk.toolNames(desk.adminToken);
      const member = await desk.toolNames(desk.memberToken);

      expect(admin).toEqual(expect.arrayContaining([...DESK_MCP_TOOL_NAMES]));
      expect(member).toContain('list_release_tracking_rules');
      expect(member).not.toContain('set_release_tracking_rules');
      expect((await desk.json(RULES, { bearer: desk.memberToken })).status).toBe(200);
    });
  });
});

describe('a preview of release tracking rules', () => {
  const chore = async (h: DeskPair['h'], status: string) => {
    const ticket = await h.ticket({ status });
    await h.db
      .update(tickets)
      .set({ labels: ['no-release'] })
      .where(eq(tickets.id, ticket.id));
    return ticket;
  };

  test.concurrent('names what would close and saves nothing, over REST and MCP', async () => {
    await withDeskPair(async ({ h, adminToken, memberToken, json, tool }) => {
      const before = RulesRead.parse((await json(RULES, { bearer: adminToken })).body);
      const merged = await chore(h, 'fix-merged');
      const deployed = await chore(h, 'ready-on-dev');
      const body = { revision: before.revision, rules: [NO_RELEASE], preview: true };

      const viaRest = await json(RULES, { method: 'PUT', bearer: adminToken, body });
      const viaMcp = await tool(adminToken, 'set_release_tracking_rules', { ...body, closeTickets: true });
      const byMember = await json(RULES, { method: 'PUT', bearer: memberToken, body });
      const stale = await json(RULES, { method: 'PUT', bearer: adminToken, body: { ...body, revision: 'old' } });
      const invalid = await json(RULES, {
        method: 'PUT',
        bearer: adminToken,
        body: { ...body, rules: [{ outcome: 'untracked', repos: ['not-a-repo'] }] },
      });

      const closing = { count: 2, tickets: [merged.key, deployed.key] };
      expect(viaRest).toEqual({ status: 200, body: closing });
      expect(viaMcp).toMatchObject({ isError: false, data: closing });
      expect(byMember.status).toBe(403);
      expect(stale).toMatchObject({ status: 409, body: { error: 'rules_changed' } });
      expect(invalid).toMatchObject({ status: 400, body: { reason: 'invalid_repo' } });
      expect((await json(RULES, { bearer: adminToken })).body).toEqual(before);
      expect(await Promise.all([merged, deployed].map((ticket) => h.statusOf(ticket.key)))).toEqual([
        'fix-merged',
        'ready-on-dev',
      ]);

      const saved = RulesSaved.parse(
        (
          await json(RULES, {
            method: 'PUT',
            bearer: adminToken,
            body: { ...body, preview: false, closeTickets: true },
          })
        ).body,
      );
      expect(saved.closed.map((entry) => entry.key)).toEqual(closing.tickets);
    });
  });

  test.concurrent('counts again when it is saved, with what came in since', async () => {
    await withDeskPair(async ({ h, adminToken, json }) => {
      const before = RulesRead.parse((await json(RULES, { bearer: adminToken })).body);
      const body = { revision: before.revision, rules: [NO_RELEASE] };
      await chore(h, 'fix-merged');

      const preview = await json(RULES, { method: 'PUT', bearer: adminToken, body: { ...body, preview: true } });
      await chore(h, 'fix-merged');
      const asked = await json(RULES, { method: 'PUT', bearer: adminToken, body });

      expect(preview.body).toMatchObject({ count: 1 });
      expect(asked).toMatchObject({ status: 409, body: { error: 'closes_tickets', count: 2 } });
    });
  });

  test.concurrent('a ticket that is not followed says why, over REST and MCP', async () => {
    await withDeskPair(async ({ h, adminToken, json, tool }) => {
      const before = RulesRead.parse((await json(RULES, { bearer: adminToken })).body);
      const note = 'documentation is not released';
      const ticket = await chore(h, 'backlog');
      await json(RULES, {
        method: 'PUT',
        bearer: adminToken,
        body: { revision: before.revision, rules: [{ ...NO_RELEASE, note }] },
      });

      const read = Answer.parse((await json(`/api/tickets/${ticket.key}`, { bearer: adminToken })).body);
      const brief = await tool(adminToken, 'get_work_context', { key: ticket.key });

      expect(read.ticket.releaseTracked).toMatchObject({ tracked: false, note });
      expect(brief.data).toMatchObject({ release: { releaseTracked: { tracked: false, note } } });
    });
  });
});
