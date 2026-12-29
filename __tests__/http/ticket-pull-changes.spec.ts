import { projects } from '@desk/database/schemas/projects.ts';
import { linkPull, type PullLinkInput } from '@desk/domain/pr-links.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { addLink, createTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const REPO = 'acme/shop';
const URL_OF_7 = `https://github.com/${REPO}/pull/7`;

type Reader = 'alice' | 'outsider' | 'onlyDesk';

type World = {
  deps: TicketDeps;
  alice: string;
  person: TicketActor;
  file(title: string, project?: string): Promise<string>;
  pull(key: string, state: PullLinkInput['state'], title?: string): Promise<void>;
  get(path: string, as?: Reader): Promise<unknown>;
  tool(name: string, args: Record<string, unknown>): Promise<unknown>;
};

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    await insertProjects(deps, [{ key: 'ZZQ', name: 'quokka', isDefault: false, repos: [] }]);
    await auth.db
      .update(projects)
      .set({ repos: [REPO] })
      .where(eq(projects.key, 'DESK'));
    const listed = await listReleaseEnvironments(deps);
    const saved = await saveEnvironments(
      deps,
      listed
        .filter((view) => view.project === 'DESK')
        .map((view) => ({
          ...inputOf(view),
          versionUrl: `https://${view.key}.acme.test/v`,
          repo: REPO,
          enabled: true,
        })),
    );
    if (saved.status !== 'ok') throw new Error(saved.status);
    const alice = await insertUser(auth, { login: 'alice', role: 'admin', internalTeam: true, verified: true });
    const outsider = await insertUser(auth, { login: 'olga', role: 'member' });
    const bob = await insertUser(auth, { login: 'bob', role: 'member', internalTeam: true });
    const person: TicketActor = { kind: 'user', userId: alice, via: 'ui', canForce: true };
    const onlyDesk: ProjectAccess = { kind: 'projects', projectIds: new Set([await defaultProjectId(auth.db)]) };
    const projectAccess = async (principal: { userId: string }): Promise<ProjectAccess> =>
      principal.userId === bob ? onlyDesk : SYSTEM_ACCESS;
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      deskTickets: { redact },
      projectAccess,
    });
    const endpoint = createDeskMcpEndpoint({
      auth,
      tickets: { db: auth.db, clock: auth.clock, ids: auth.ids, events },
      version: 'test',
      redact,
      sourceKinds: auth.sourceKinds,
      log: silentLog,
      projectAccess,
    });
    const tokens = {
      alice: await mintTokenFor(auth, alice),
      outsider: await mintTokenFor(auth, outsider),
      onlyDesk: await mintTokenFor(auth, bob),
    };
    let call = 0;
    try {
      await run({
        deps,
        alice,
        person,
        file: async (title, project) => {
          const made = await createTicket(deps, {
            source: 'desk',
            fields: { title },
            actor: person,
            ...(project === undefined ? {} : { project: { key: project } }),
          });
          if (made.status !== 'created') throw new Error(made.status);
          return made.ticket.key;
        },
        pull: async (key, state, title = 'fix: export') => {
          await linkPull(deps, {
            repo: REPO,
            number: 7,
            url: URL_OF_7,
            state,
            headSha: 'a'.repeat(40),
            targets: [],
            ticketRefs: [{ key, fixing: true }],
            merge: state === 'merged' ? { mergeSha: 'c'.repeat(40), mergedAt: auth.clock.nowDate() } : null,
            title,
            authorLogin: 'alice',
          });
        },
        get: async (path, as = 'alice') => {
          const response = await app.request(`${PUBLIC_URL}${path}`, {
            headers: { authorization: `Bearer ${tokens[as]}` },
          });
          if (response.status !== 200) throw new Error(`${path} answered ${response.status}`);
          return response.json();
        },
        tool: async (name, args) => {
          call += 1;
          const response = await endpoint.fetch(
            new Request(`${PUBLIC_URL}/mcp?toolsets=all`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${tokens.alice}`,
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: call,
                method: 'tools/call',
                params: { name, arguments: args },
              }),
            }),
          );
          const text = await response.text();
          const json = text.startsWith('event:') ? (/^data:(.*)$/m.exec(text)?.[1] ?? '') : text;
          const answer = z
            .object({ result: z.object({ content: z.array(z.object({ text: z.string() })) }) })
            .parse(JSON.parse(json));
          return JSON.parse(answer.result.content[0]?.text ?? '{}');
        },
      });
    } finally {
      await endpoint.close();
    }
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const Change = z.object({ field: z.string(), pull: z.unknown().nullish() });

async function pullsIn(world: World, key: string, as: Reader = 'alice') {
  const detail = z
    .object({ ticket: z.object({ history: z.array(Change) }) })
    .parse(await world.get(`/api/tickets/${key}`, as));
  const history = z.object({ history: z.array(Change) }).parse(await world.get(`/api/tickets/${key}/history`, as));
  const activity = z
    .object({ tickets: z.array(z.object({ key: z.string(), changes: z.array(Change) })) })
    .parse(await world.get('/api/activity', as));
  const changes = activity.tickets.find((ticket) => ticket.key === key)?.changes ?? [];
  const about = (list: z.infer<typeof Change>[]) =>
    Object.fromEntries(list.flatMap((change) => (change.pull == null ? [] : [[change.field, change.pull]])));
  return { detail: about(detail.ticket.history), history: about(history.history), activity: about(changes) };
}

describe('a change about a pull request', () => {
  test.concurrent('names its repository, number, title and author wherever the change is read', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('Export fails');
      await world.pull(key, 'open');
      await world.pull(key, 'merged');

      const found = await pullsIn(world, key);

      const pull = {
        repo: REPO,
        number: 7,
        title: 'fix: export',
        author: { login: 'alice', person: { id: world.alice, name: 'alice' } },
      };
      const expected = { link: pull, link_state: pull, fixes: pull };
      expect(found).toEqual({ detail: expected, history: expected, activity: expected });
    });
  });

  test.concurrent('of a pull request the desk never read names only repository and number', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('Export fails');
      await addLink(world.deps, { key, kind: 'pr', url: URL_OF_7, number: 7, state: 'open', actor: world.person });
      await addLink(world.deps, {
        key,
        kind: 'trace',
        url: 'https://traces.example/abc',
        number: null,
        state: null,
        actor: world.person,
      });

      const found = await pullsIn(world, key);

      expect(found.activity).toEqual({ link: { repo: REPO, number: 7, title: null, author: null } });
    });
  });

  test.concurrent('names nothing to a reader without GitHub rights', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('Export fails');
      await world.pull(key, 'open', 'fix: secret export');

      const found = await pullsIn(world, key, 'outsider');
      const activity = await world.get('/api/activity', 'outsider');

      expect(found).toEqual({ detail: {}, history: {}, activity: {} });
      expect(JSON.stringify(activity)).not.toContain('secret export');
    });
  });

  test.concurrent('keeps the keys of tickets a reader does not see out of its title', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('Export fails');
      const hidden = await world.file('Quokka export', 'ZZQ');
      await world.pull(key, 'open', `fix ${key} and ${hidden}, UTF-8`);

      const all = await pullsIn(world, key);
      const restricted = await pullsIn(world, key, 'onlyDesk');
      const detail = await world.get(`/api/tickets/${key}`, 'onlyDesk');

      expect(all.activity.link).toMatchObject({ title: `fix ${key} and ${hidden}, UTF-8` });
      expect(restricted.activity.link).toMatchObject({ title: `fix ${key} and (hidden), UTF-8` });
      expect(JSON.stringify(detail)).not.toContain(hidden);
    });
  });

  test.concurrent('is cut to number and author in list_activity', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('Export fails');
      await world.pull(key, 'open');

      const answer = z
        .object({ tickets: z.array(z.object({ changes: z.array(Change) })) })
        .parse(await world.tool('list_activity', {}));
      const link = answer.tickets[0]?.changes.find((change) => change.field === 'link');

      expect(link?.pull).toEqual({ number: 7, author: { login: 'alice', person: { id: world.alice, name: 'alice' } } });
      expect(JSON.stringify(await world.tool('get_ticket_history', { key }))).not.toContain('"pull"');
    });
  });
});
