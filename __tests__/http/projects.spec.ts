import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { FREE_TEXT_HINTS } from '@desk/utilities/free-text-gate.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { addReleasedStatus } from '@tests/fixtures/released-status.ts';
import { insertErrorSource } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROJECTS = '/api/projects';
const TICKETS = '/api/tickets';

const Project = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  repos: z.array(z.object({ repo: z.string(), issues: z.string() })),
  areaLabels: z.array(z.string()),
  issueLabels: z.array(z.string()),
  workRules: z.string().nullable(),
  privacy: z.string(),
  agentEnabled: z.boolean(),
  agentDailyUsdCap: z.number().nullable(),
  revision: z.number(),
});

const One = z.object({ project: Project });
const Many = z.object({ projects: z.array(Project) });

const Ref = z.object({ key: z.string(), name: z.string() });

const TicketAnswer = z.object({
  ticket: z.object({ key: z.string(), status: z.object({ key: z.string() }), project: Ref }),
});

const Listed = z.object({ tickets: z.array(z.object({ key: z.string(), project: Ref })), total: z.number() });

const SHOP = {
  key: 'SHOP',
  name: 'shop',
  description: 'The web shop and its checkout',
  repos: ['Acme/Shop'],
  areaLabels: ['frontend', 'backend'],
  workRules: 'Start from the default branch.',
};

const KIOSK = {
  key: 'KIOSK',
  name: 'kiosk',
  repos: ['acme/kiosk'],
};

const INFRA = {
  key: 'INF',
  name: 'infra',
  description: 'Servers and pipelines',
  areaLabels: ['network'],
};

const TASK = { type: 'task', summary: 'A piece of work', acceptanceCriteria: 'The work is merged' } as const;

function send(desk: DeskPair, method: string, path: string, body?: unknown, bearer: string = desk.adminToken) {
  return desk.json(path, { method, bearer, ...(body === undefined ? {} : { body }) });
}

async function listed(desk: DeskPair, bearer: string = desk.adminToken) {
  return Many.parse((await desk.json(PROJECTS, { bearer })).body).projects;
}

async function createTwo(desk: DeskPair): Promise<void> {
  for (const project of [SHOP, KIOSK]) {
    expect((await send(desk, 'POST', PROJECTS, project)).status).toBe(201);
  }
}

async function fileVia(desk: DeskPair, title: string, project?: string): Promise<string> {
  const created = await desk.json(TICKETS, {
    method: 'POST',
    bearer: desk.memberToken,
    body: { ...TASK, title, ...(project === undefined ? {} : { project }) },
  });
  expect(created.status).toBe(201);
  return TicketAnswer.parse(created.body).ticket.key;
}

const keysOf = (list: z.infer<typeof Listed>): string[] => list.tickets.map((ticket) => ticket.key).sort();

describe('projects over REST and MCP', () => {
  test.concurrent('the 5 general work rules are readable by admins, as agents get them', async () => {
    await withDeskPair(async (desk) => {
      await createTwo(desk);
      const rules = await desk.json(`${PROJECTS}/work-rules`, { bearer: desk.adminToken });
      const member = await desk.json(`${PROJECTS}/work-rules`, { bearer: desk.memberToken });
      const general = await fileVia(desk, 'A piece of work', 'KIOSK');
      const context = await desk.tool(desk.memberToken, 'get_work_context', { key: general });

      const read = z.object({ source: z.string(), rules: z.array(z.string()) }).parse(rules.body);
      expect(rules.status).toBe(200);
      expect(read.rules).toHaveLength(5);
      expect(context.data.rules).toEqual({ source: read.source, text: read.rules.join('\n') });
      expect(member.status).toBe(403);
    });
  });

  test.concurrent(
    'two projects made over REST and one over MCP keep every setting, also after they were edited',
    async () => {
      await withDeskPair(async (desk) => {
        const shop = await send(desk, 'POST', PROJECTS, SHOP);
        const kiosk = await send(desk, 'POST', PROJECTS, KIOSK);
        const infra = await desk.tool(desk.adminToken, 'create_project', INFRA);

        const storedShop = {
          ...SHOP,
          repos: [{ repo: 'acme/shop', issues: 'all' }],
          areaLabels: ['backend', 'frontend'],
          issueLabels: [],
          isDefault: false,
          privacy: 'standard',
          agentEnabled: true,
          agentDailyUsdCap: null,
          revision: 1,
        };
        const storedKiosk = {
          ...KIOSK,
          repos: [{ repo: 'acme/kiosk', issues: 'all' }],
          issueLabels: [],
          description: null,
          isDefault: false,
          areaLabels: [],
          workRules: null,
          privacy: 'standard',
          agentEnabled: true,
          agentDailyUsdCap: null,
          revision: 1,
        };
        const storedInfra = {
          ...INFRA,
          isDefault: false,
          repos: [],
          issueLabels: [],
          workRules: null,
          privacy: 'standard',
          agentEnabled: true,
          agentDailyUsdCap: null,
          revision: 1,
        };
        expect(shop).toEqual({ status: 201, body: { project: storedShop } });
        expect(kiosk).toEqual({ status: 201, body: { project: storedKiosk } });
        expect(infra).toMatchObject({ isError: false, data: { project: storedInfra } });

        const editedShop = await send(desk, 'PATCH', `${PROJECTS}/SHOP`, {
          revision: 1,
          name: 'webshop',
          description: null,
          workRules: 'Run the tests first.',
          isDefault: true,
        });
        const editedKiosk = await desk.tool(desk.adminToken, 'update_project', {
          key: 'KIOSK',
          revision: 1,
          description: 'The screens in the store',
          areaLabels: ['screen'],
          agentEnabled: false,
        });
        const editedInfra = await send(desk, 'PATCH', `${PROJECTS}/INF`, {
          revision: 1,
          repos: ['acme/infra'],
          agentDailyUsdCap: 2.5,
        });

        const shopNow = {
          ...storedShop,
          name: 'webshop',
          description: null,
          workRules: 'Run the tests first.',
          isDefault: true,
          revision: 2,
        };
        const kioskNow = {
          ...storedKiosk,
          description: 'The screens in the store',
          areaLabels: ['screen'],
          agentEnabled: false,
          revision: 2,
        };
        const infraNow = {
          ...storedInfra,
          repos: [{ repo: 'acme/infra', issues: 'all' }],
          agentDailyUsdCap: 2.5,
          revision: 2,
        };
        expect(editedShop).toEqual({ status: 200, body: { project: shopNow } });
        expect(editedKiosk).toMatchObject({ isError: false, data: { project: kioskNow } });
        expect(editedInfra).toEqual({ status: 200, body: { project: infraNow } });

        const all = await listed(desk, desk.memberToken);
        expect(all.map((project) => project.key)).toEqual(['SHOP', 'DESK', 'INF', 'KIOSK']);
        expect(all.filter((project) => project.key !== 'DESK')).toEqual([shopNow, infraNow, kioskNow]);
        expect(all.find((project) => project.key === 'DESK')).toMatchObject({ isDefault: false, revision: 2 });
        expect((await desk.tool(desk.memberToken, 'list_projects')).data).toEqual({
          projects: all.map((project) => ({ ...project, repoStates: null })),
        });
        expect(await desk.json(`${PROJECTS}/KIOSK`, { bearer: desk.memberToken })).toEqual({
          status: 200,
          body: { project: { ...kioskNow, repoStates: null } },
        });
      });
    },
  );

  test.concurrent('ordinary work rules and names are saved over REST and over MCP', async () => {
    await withDeskPair(async (desk) => {
      const workRules = 'Run `task check` before you push.';
      const viaRest = await send(desk, 'POST', PROJECTS, { key: 'KIOSK', name: 'Kiosk App', workRules });
      const viaMcp = await desk.tool(desk.adminToken, 'create_project', {
        key: 'PLAT',
        name: 'Shop Platform',
        description: 'Read docs/plan.md first. Release on Tuesdays.',
        workRules: 'Ask in the Shop Platform channel before a schema change.',
      });

      expect([viaRest.status, viaMcp.isError]).toEqual([201, false]);
      expect((await listed(desk)).map((project) => [project.name, project.workRules])).toEqual([
        ['Default', null],
        ['Kiosk App', workRules],
        ['Shop Platform', 'Ask in the Shop Platform channel before a schema change.'],
      ]);
    });
  });

  test.concurrent('every person reads, only an admin writes, and nobody reads without signing in', async () => {
    await withDeskPair(async (desk) => {
      await createTwo(desk);
      const before = await listed(desk);
      const writes = [
        ['POST', PROJECTS, INFRA],
        ['PATCH', `${PROJECTS}/SHOP`, { revision: 1, name: 'other' }],
        ['DELETE', `${PROJECTS}/SHOP?revision=1`, undefined],
      ] as const;
      const tools = ['create_project', 'update_project', 'remove_project'];

      for (const [method, path, body] of writes) {
        expect(await send(desk, method, path, body, desk.memberToken)).toEqual({
          status: 403,
          body: { error: 'forbidden' },
        });
        expect((await desk.rest(path, { method })).status).toBe(401);
      }
      expect((await desk.rest(PROJECTS)).status).toBe(401);
      const forMember = await desk.toolNames(desk.memberToken);
      const forAdmin = await desk.toolNames(desk.adminToken);
      expect(forMember.filter((name) => tools.includes(name))).toEqual([]);
      expect(forAdmin).toEqual(expect.arrayContaining(['list_projects', ...tools]));
      for (const name of tools) {
        expect(await desk.tool(desk.memberToken, name, {})).toMatchObject({ rpcError: -32602 });
      }
      expect(await listed(desk, desk.memberToken)).toEqual(before);
    });
  });

  test.concurrent('each refusal names what is wrong on both surfaces and stores nothing', async () => {
    await withDeskPair(async (desk) => {
      await createTwo(desk);
      await fileVia(desk, 'Filed under kiosk', 'KIOSK');
      const before = await listed(desk);
      const shop = before.find((project) => project.key === 'SHOP');
      const cases = [
        {
          method: 'POST',
          path: PROJECTS,
          tool: 'create_project',
          body: { key: 'shop-app', name: 'other' },
          status: 400,
          refusal: { error: 'invalid_project', problems: [{ field: 'key', code: 'invalid' }] },
        },
        {
          method: 'POST',
          path: PROJECTS,
          tool: 'create_project',
          body: { key: 'SHOP', name: 'other' },
          status: 409,
          refusal: { error: 'key_taken', conflicts: [{ value: 'SHOP', key: 'SHOP' }] },
        },
        {
          method: 'POST',
          path: PROJECTS,
          tool: 'create_project',
          body: { key: 'OTHER', name: 'Shop' },
          status: 409,
          refusal: { error: 'name_taken', conflicts: [{ value: 'Shop', key: 'SHOP' }] },
        },
        {
          method: 'POST',
          path: PROJECTS,
          tool: 'create_project',
          body: { key: 'OTHER', name: 'other', repos: ['acme/SHOP'] },
          status: 409,
          refusal: { error: 'repo_issues_taken', conflicts: [{ value: 'acme/shop', key: 'SHOP' }] },
        },
      ];
      for (const refused of cases) {
        expect(await send(desk, refused.method, refused.path, refused.body)).toEqual({
          status: refused.status,
          body: refused.refusal,
        });
        expect(await desk.tool(desk.adminToken, refused.tool, refused.body)).toMatchObject({
          isError: true,
          data: refused.refusal,
        });
      }

      const stale = { error: 'project_changed', project: shop, changedBy: 'alice', changedAt: expect.any(String) };
      expect(await send(desk, 'PATCH', `${PROJECTS}/SHOP`, { revision: 9, name: 'other' })).toEqual({
        status: 409,
        body: stale,
      });
      expect(await send(desk, 'DELETE', `${PROJECTS}/SHOP?revision=9`)).toEqual({ status: 409, body: stale });
      expect(await desk.tool(desk.adminToken, 'update_project', { key: 'SHOP', revision: 9 })).toMatchObject({
        isError: true,
        data: stale,
      });
      expect(await desk.tool(desk.adminToken, 'remove_project', { key: 'SHOP', revision: 9 })).toMatchObject({
        isError: true,
        data: stale,
      });

      const theDefault = { error: 'default_project' };
      expect(await send(desk, 'DELETE', `${PROJECTS}/DESK?revision=1`)).toEqual({ status: 409, body: theDefault });
      expect(await send(desk, 'PATCH', `${PROJECTS}/DESK`, { revision: 1, isDefault: false })).toEqual({
        status: 409,
        body: theDefault,
      });
      expect(await desk.tool(desk.adminToken, 'remove_project', { key: 'DESK', revision: 1 })).toMatchObject({
        isError: true,
        data: theDefault,
      });

      const inUse = { error: 'project_in_use', tickets: 1 };
      expect(await send(desk, 'DELETE', `${PROJECTS}/KIOSK?revision=1`)).toEqual({ status: 409, body: inUse });
      expect(await desk.tool(desk.adminToken, 'remove_project', { key: 'KIOSK', revision: 1 })).toMatchObject({
        isError: true,
        data: inUse,
      });

      const missing = { error: 'project_not_found' };
      expect(await send(desk, 'PATCH', `${PROJECTS}/NOPE`, { revision: 1 })).toEqual({ status: 404, body: missing });
      expect(await send(desk, 'DELETE', `${PROJECTS}/NOPE?revision=1`)).toEqual({ status: 404, body: missing });
      expect(await desk.json(`${PROJECTS}/NOPE`, { bearer: desk.adminToken })).toEqual({ status: 404, body: missing });

      expect(await listed(desk)).toEqual(before);
    });
  });

  test.concurrent('a misshapen body is invalid_request over REST and a validation failure over MCP', async () => {
    await withDeskPair(async (desk) => {
      const misshapen = { key: 'SHOP', name: 'shop', position: 1 };

      const viaRest = await send(desk, 'POST', PROJECTS, misshapen);
      const viaMcp = await desk.tool(desk.adminToken, 'create_project', misshapen);
      const noRevision = await send(desk, 'PATCH', `${PROJECTS}/DESK`, { name: 'other' });
      for (const agentDailyUsdCap of [-1, 'five', 100_001]) {
        const refused = await send(desk, 'PATCH', `${PROJECTS}/DESK`, { revision: 1, agentDailyUsdCap });
        expect([refused.status, refused.body.error], String(agentDailyUsdCap)).toEqual([400, 'invalid_request']);
        expect(
          (await desk.tool(desk.adminToken, 'update_project', { key: 'DESK', revision: 1, agentDailyUsdCap })).isError,
        ).toBe(true);
      }
      expect((await listed(desk))[0]).toMatchObject({ key: 'DESK', agentDailyUsdCap: null, revision: 1 });
      const noQuery = await send(desk, 'DELETE', `${PROJECTS}/DESK`);
      const replaced = await send(desk, 'PUT', PROJECTS, { revision: 'x', projects: [] });

      expect([viaRest.status, viaRest.body.error]).toEqual([400, 'invalid_request']);
      expect(viaMcp.isError).toBe(true);
      expect(viaMcp.text).toContain('Input validation error');
      expect([noRevision.status, noRevision.body.error]).toEqual([400, 'invalid_request']);
      expect(noQuery).toEqual({ status: 400, body: { error: 'invalid_request' } });
      expect(replaced.status).toBe(404);
    });
  });

  test.concurrent('two admins who edit one project: the second gets project_changed and nothing is lost', async () => {
    await withDeskPair(async (desk) => {
      await createTwo(desk);

      const answers = await Promise.all([
        send(desk, 'PATCH', `${PROJECTS}/SHOP`, { revision: 1, name: 'webshop' }),
        send(desk, 'PATCH', `${PROJECTS}/SHOP`, { revision: 1, name: 'storefront' }),
      ]);

      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      const won = One.parse(answers.find((answer) => answer.status === 200)?.body).project;
      expect(answers.find((answer) => answer.status === 409)?.body).toEqual({
        error: 'project_changed',
        project: won,
        changedBy: 'alice',
        changedAt: expect.any(String),
      });
      expect((await listed(desk)).find((project) => project.key === 'SHOP')).toEqual(won);
    });
  });

  test.concurrent('a project can be removed once its tickets have moved, and its key stays taken', async () => {
    await withDeskPair(async (desk) => {
      await createTwo(desk);
      const kioskTicket = await fileVia(desk, 'Filed under kiosk', 'KIOSK');

      const moved = await desk.json(`${TICKETS}/${kioskTicket}`, {
        method: 'PATCH',
        bearer: desk.memberToken,
        body: { project: 'SHOP' },
      });
      const removed = await send(desk, 'DELETE', `${PROJECTS}/KIOSK?revision=1`);
      const removedViaMcp = await desk.tool(desk.adminToken, 'remove_project', { key: 'SHOP', revision: 1 });
      const again = await send(desk, 'POST', PROJECTS, KIOSK);

      expect(moved.status).toBe(200);
      expect(removed).toEqual({ status: 200, body: { removed: 'KIOSK' } });
      expect(removedViaMcp).toMatchObject({ isError: true, data: { error: 'project_in_use', tickets: 1 } });
      expect(again).toEqual({
        status: 409,
        body: { error: 'key_taken', conflicts: [{ value: 'KIOSK', key: 'KIOSK' }] },
      });
      expect((await listed(desk)).map((project) => project.key)).toEqual(['DESK', 'SHOP']);
    });
  });
});

describe('the first project of a new desk', () => {
  const FIRST = { key: 'SHOP', name: 'Online shop', isDefault: true, replaceStart: true };

  const keysOf = async (desk: DeskPair) => (await listed(desk)).map((project) => project.key);

  test.concurrent('takes the place of the untouched start project, whose key stays used', async ({ expect }) => {
    await withDeskPair(async (desk) => {
      const created = await send(desk, 'POST', PROJECTS, { ...FIRST, isDefault: false });
      const again = await send(desk, 'POST', PROJECTS, { key: 'DESK', name: 'Again' });

      expect(created.status).toBe(201);
      expect(One.parse(created.body).project.isDefault).toBe(true);
      expect(await keysOf(desk)).toEqual(['SHOP']);
      expect(again).toMatchObject({ status: 409, body: { error: 'key_taken' } });
    });
  });

  test.concurrent('leaves the start project where the desk is not told to', async ({ expect }) => {
    await withDeskPair(async (desk) => {
      await send(desk, 'POST', PROJECTS, { key: 'SHOP', name: 'Online shop', isDefault: true });

      expect((await keysOf(desk)).sort()).toEqual(['DESK', 'SHOP']);
    });
  });

  type Touch = (desk: DeskPair) => Promise<unknown>;

  test.concurrent.for<[string, Touch]>([
    ['renamed', (desk) => send(desk, 'PATCH', `${PROJECTS}/DESK`, { revision: 1, name: 'Things' })],
    ['given a repository', (desk) => send(desk, 'PATCH', `${PROJECTS}/DESK`, { revision: 1, repos: ['acme/web'] })],
    ['given a ticket', (desk) => fileVia(desk, 'A piece of work')],
    ['given an error source', (desk) => insertErrorSource(desk.h.auth, 'lab', { project: 'DESK' })],
    ['one of 2 projects', (desk) => send(desk, 'POST', PROJECTS, { key: 'KIOSK', name: 'Kiosk' })],
  ])('keeps the start project once it is %s', async ([, touch], { expect }) => {
    await withDeskPair(async (desk) => {
      await touch(desk);

      expect((await send(desk, 'POST', PROJECTS, FIRST)).status).toBe(201);

      expect(await keysOf(desk)).toContain('DESK');
    });
  });
});

describe('the project on a ticket over REST and MCP', () => {
  test.concurrent(
    'every ticket answer carries the project: create, patch, move, detail, list and the MCP rows',
    async () => {
      await withDeskPair(async (desk) => {
        const older = await desk.h.ticket({ status: 'backlog' });
        await createTwo(desk);

        const byDefault = await desk.json(TICKETS, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { ...TASK, title: 'Filed without a project' },
        });
        const named = await desk.json(TICKETS, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { ...TASK, title: 'Filed under kiosk', project: 'KIOSK' },
        });
        const viaMcp = await desk.tool(desk.memberToken, 'create_ticket', {
          ...TASK,
          title: 'Filed over mcp under kiosk',
          project: 'KIOSK',
        });
        const defaultKey = TicketAnswer.parse(byDefault.body).ticket.key;
        const namedKey = TicketAnswer.parse(named.body).ticket.key;

        const main = { key: 'DESK', name: 'Default' };
        const shop = { key: 'SHOP', name: 'shop' };
        const kiosk = { key: 'KIOSK', name: 'kiosk' };
        expect([byDefault.status, named.status, viaMcp.isError]).toEqual([201, 201, false]);
        expect(TicketAnswer.parse(byDefault.body).ticket.project).toEqual(main);
        expect(TicketAnswer.parse(named.body).ticket.project).toEqual(kiosk);
        expect(TicketAnswer.parse(viaMcp.data).ticket.project).toEqual(kiosk);

        const patched = await desk.json(`${TICKETS}/${namedKey}`, {
          method: 'PATCH',
          bearer: desk.memberToken,
          body: { project: 'SHOP' },
        });
        const unchanged = await desk.json(`${TICKETS}/${namedKey}`, {
          method: 'PATCH',
          bearer: desk.memberToken,
          body: { project: 'SHOP' },
        });
        const patchedViaMcp = await desk.tool(desk.adminToken, 'update_ticket_fields', {
          key: older.key,
          patch: { project: 'KIOSK' },
        });
        const movedRest = await desk.json(`${TICKETS}/${namedKey}/status`, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { status: 'ready' },
        });
        const movedMcp = await desk.tool(desk.adminToken, 'update_ticket_status', { key: older.key, status: 'ready' });
        const detail = await desk.json(`${TICKETS}/${namedKey}`, { bearer: desk.memberToken });

        expect(patched).toMatchObject({ status: 200, body: { changed: ['project'], ticket: { project: shop } } });
        expect(unchanged).toMatchObject({ status: 200, body: { changed: [], ticket: { project: shop } } });
        expect(patchedViaMcp).toMatchObject({
          isError: false,
          data: { changed: ['project'], ticket: { project: kiosk } },
        });
        expect(movedRest).toMatchObject({ status: 200, body: { ticket: { project: shop } } });
        expect(movedMcp).toMatchObject({ isError: false, data: { ticket: { project: kiosk } } });
        expect(TicketAnswer.parse(detail.body).ticket.project).toEqual(shop);

        const restList = Listed.parse((await desk.json(TICKETS, { bearer: desk.memberToken })).body);
        const mcpList = Listed.parse((await desk.tool(desk.memberToken, 'search_tickets', {})).data);
        const rowOf = (list: z.infer<typeof Listed>, key: string) =>
          list.tickets.find((ticket) => ticket.key === key)?.project;
        for (const list of [restList, mcpList]) {
          expect(rowOf(list, defaultKey)).toEqual(main);
          expect(rowOf(list, older.key)).toEqual(kiosk);
        }
      });
    },
  );

  test.concurrent('an unknown project is refused, and a ticket cannot be left without one', async () => {
    await withDeskPair(async (desk) => {
      await createTwo(desk);
      const ticket = await fileVia(desk, 'Filed to be moved');

      const create = await desk.json(TICKETS, {
        method: 'POST',
        bearer: desk.memberToken,
        body: { ...TASK, title: 'Filed nowhere', project: 'NOPE' },
      });
      const patch = await desk.json(`${TICKETS}/${ticket}`, {
        method: 'PATCH',
        bearer: desk.memberToken,
        body: { project: 'NOPE' },
      });
      const clear = await desk.json(`${TICKETS}/${ticket}`, {
        method: 'PATCH',
        bearer: desk.memberToken,
        body: { project: null },
      });
      const createViaMcp = await desk.tool(desk.memberToken, 'create_ticket', {
        ...TASK,
        title: 'Filed nowhere',
        project: 'NOPE',
      });
      const patchViaMcp = await desk.tool(desk.memberToken, 'update_ticket_fields', {
        key: ticket,
        patch: { project: 'NOPE' },
      });
      const clearViaMcp = await desk.tool(desk.memberToken, 'update_ticket_fields', {
        key: ticket,
        patch: { project: null },
      });

      const refusal = { error: 'unknown_project' };
      expect([create, patch].map((answer) => [answer.status, answer.body])).toEqual([
        [400, refusal],
        [400, refusal],
      ]);
      expect([clear.status, clear.body.error]).toEqual([400, 'invalid_request']);
      expect([createViaMcp, patchViaMcp]).toMatchObject([
        { isError: true, data: refusal },
        { isError: true, data: refusal },
      ]);
      expect(clearViaMcp.isError).toBe(true);
      expect(Listed.parse((await desk.json(TICKETS, { bearer: desk.memberToken })).body).total).toBe(1);
    });
  });

  test.concurrent(
    'the project filter selects the same tickets over REST and MCP; an unknown key matches nothing over REST and is refused over MCP',
    async () => {
      await withDeskPair(async (desk) => {
        await createTwo(desk);
        const inDefault = await fileVia(desk, 'Filed in the default project');
        const inKiosk = await fileVia(desk, 'Filed in kiosk', 'KIOSK');
        const query = (project: string) => `${TICKETS}?project=${encodeURIComponent(project)}`;
        const both = async (project: string) => ({
          rest: Listed.parse((await desk.json(query(project), { bearer: desk.memberToken })).body),
          mcp: Listed.parse((await desk.tool(desk.memberToken, 'search_tickets', { project })).data),
        });

        const kiosk = await both('KIOSK');
        const main = await both('DESK');
        const unknown = Listed.parse((await desk.json(query('NOPE'), { bearer: desk.memberToken })).body);
        const refused = await desk.tool(desk.memberToken, 'search_tickets', { project: 'NOPE' });

        expect(keysOf(kiosk.rest)).toEqual([inKiosk]);
        expect(kiosk.rest.tickets[0]?.project).toEqual({ key: 'KIOSK', name: 'kiosk' });
        expect(keysOf(main.rest)).toEqual([inDefault]);
        expect([unknown.total, unknown.tickets]).toEqual([0, []]);
        expect(refused.data).toMatchObject({ error: 'unknown_project', keys: ['DESK', 'KIOSK', 'SHOP'] });
        for (const answer of [kiosk, main]) {
          expect(keysOf(answer.mcp)).toEqual(keysOf(answer.rest));
        }
        expect(Listed.parse((await desk.json(TICKETS, { bearer: desk.memberToken })).body).total).toBe(2);
        expect((await desk.json(`${TICKETS}?project=`, { bearer: desk.memberToken })).status).toBe(400);
      });
    },
  );

  test.concurrent('the archive query takes the project filter too', async () => {
    await withDeskPair(async (desk) => {
      await addReleasedStatus(desk.h);
      await createTwo(desk);
      const archivedKiosk = await fileVia(desk, 'Archived in kiosk', 'KIOSK');
      const archivedDefault = await fileVia(desk, 'Archived in the default project');
      await fileVia(desk, 'Still on the board', 'KIOSK');
      const [released] = await desk.h.db
        .select({ id: workflowStatuses.id })
        .from(workflowStatuses)
        .where(eq(workflowStatuses.key, 'released'));
      if (released === undefined) throw new Error('no released status');
      for (const key of [archivedKiosk, archivedDefault]) {
        await desk.h.db.update(tickets).set({ statusId: released.id }).where(eq(tickets.key, key));
      }

      const archive = Listed.parse(
        (await desk.json(`${TICKETS}?boardVisibility=archive&project=KIOSK`, { bearer: desk.memberToken })).body,
      );
      const everything = Listed.parse(
        (await desk.json(`${TICKETS}?boardVisibility=archive`, { bearer: desk.memberToken })).body,
      );
      const viaMcp = Listed.parse(
        (await desk.tool(desk.memberToken, 'search_tickets', { boardVisibility: 'archive', project: 'KIOSK' })).data,
      );

      expect(keysOf(archive)).toEqual([archivedKiosk]);
      expect(archive.total).toBe(1);
      expect(keysOf(everything)).toEqual([archivedDefault, archivedKiosk].sort());
      expect(viaMcp).toEqual(archive);
    });
  });
});

describe('the privacy profile of a project over REST and MCP', () => {
  test.concurrent(
    'is standard unless named, can be changed on both surfaces and nothing else is accepted',
    async () => {
      await withDeskPair(async (desk) => {
        const privacyOf = z.object({ project: z.object({ privacy: z.string() }) });
        const shop = await send(desk, 'POST', PROJECTS, SHOP);
        const kiosk = await desk.tool(desk.adminToken, 'create_project', { ...KIOSK, privacy: 'healthcare-de' });

        expect(privacyOf.parse(shop.body).project.privacy).toBe('standard');
        expect(privacyOf.parse(kiosk.data).project.privacy).toBe('healthcare-de');
        const changed = await desk.tool(desk.adminToken, 'update_project', {
          key: 'KIOSK',
          revision: 1,
          privacy: 'off',
          weakenPrivacy: true,
        });
        expect(privacyOf.parse(changed.data).project.privacy).toBe('off');

        const listedOverMcp = await desk.tool(desk.memberToken, 'list_projects');
        const all = Many.parse(listedOverMcp.data).projects;
        expect(all.map((project) => [project.key, project.privacy])).toEqual([
          ['DESK', 'standard'],
          ['KIOSK', 'off'],
          ['SHOP', 'standard'],
        ]);

        expect((await send(desk, 'PATCH', `${PROJECTS}/SHOP`, { revision: 1, privacy: 'strict' })).status).toBe(400);
        expect((await desk.tool(desk.adminToken, 'create_project', { ...INFRA, privacy: 'none' })).data).toEqual({});
        expect((await listed(desk)).map((project) => project.key)).toEqual(['DESK', 'KIOSK', 'SHOP']);
      });
    },
  );

  test.concurrent('hides less only with the yes, over REST and over MCP', async () => {
    await withDeskPair(async (desk) => {
      await send(desk, 'POST', PROJECTS, { ...SHOP, privacy: 'healthcare-de' });
      const weaker = { revision: 1, privacy: 'standard' };
      const refusal = { error: 'privacy_weaker', from: 'healthcare-de', to: 'standard' };

      const unasked = await send(desk, 'PATCH', `${PROJECTS}/SHOP`, weaker);
      const declined = await send(desk, 'PATCH', `${PROJECTS}/SHOP`, { ...weaker, weakenPrivacy: false });
      const viaMcp = await desk.tool(desk.adminToken, 'update_project', { key: 'SHOP', ...weaker });
      const stale = await send(desk, 'PATCH', `${PROJECTS}/SHOP`, { ...weaker, revision: 7 });

      expect(unasked).toEqual({ status: 409, body: refusal });
      expect(declined).toEqual(unasked);
      expect(viaMcp.isError).toBe(true);
      expect(viaMcp.data).toEqual({
        ...refusal,
        hint: expect.stringMatching(/ask them, then send weakenPrivacy: true/),
      });
      expect(stale).toMatchObject({ status: 409, body: { error: 'project_changed' } });
      expect((await listed(desk)).find((project) => project.key === 'SHOP')).toMatchObject({
        privacy: 'healthcare-de',
        revision: 1,
      });

      const stronger = await send(desk, 'PATCH', `${PROJECTS}/SHOP`, { revision: 1, privacy: 'healthcare-de' });
      const viaRest = await send(desk, 'PATCH', `${PROJECTS}/SHOP`, { ...weaker, weakenPrivacy: true });
      const again = await desk.tool(desk.adminToken, 'update_project', {
        key: 'SHOP',
        revision: 2,
        privacy: 'off',
        weakenPrivacy: true,
      });

      expect(stronger.status).toBe(200);
      expect(viaRest).toMatchObject({ status: 200, body: { project: { privacy: 'standard', revision: 2 } } });
      expect(again).toMatchObject({ isError: false, data: { project: { privacy: 'off', revision: 3 } } });
    });
  });

  test.concurrent('decides what a typed ticket may hold, and a refusal says what to change', async () => {
    await withDeskPair(async (desk) => {
      await send(desk, 'POST', PROJECTS, SHOP);
      const personal = 'Anna Schmidt (anna@acme.test) cannot check out';
      const password = 'Checkout fails with password=hunter2';
      const file = (title: string) =>
        desk.json(TICKETS, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { ...TASK, title, project: 'SHOP' },
        });
      const setPrivacy = async (revision: number, privacy: string, weakenPrivacy = false) =>
        expect((await send(desk, 'PATCH', `${PROJECTS}/SHOP`, { revision, privacy, weakenPrivacy })).status).toBe(200);

      expect((await file(personal)).status).toBe(201);
      expect(await file(password)).toEqual({
        status: 422,
        body: {
          error: 'text_refused',
          fields: [{ field: 'title', rule: 'secret', hint: FREE_TEXT_HINTS.secret }],
        },
      });

      await setPrivacy(1, 'healthcare-de');
      expect(await file(personal)).toEqual({
        status: 422,
        body: {
          error: 'text_refused',
          fields: [{ field: 'title', rule: 'email', hint: FREE_TEXT_HINTS.email }],
        },
      });

      await setPrivacy(2, 'off', true);
      expect((await file(personal)).status).toBe(201);
      expect(await file(password)).toMatchObject({
        status: 422,
        body: { error: 'text_refused', fields: [{ field: 'title', rule: 'secret' }] },
      });
    });
  });
});
