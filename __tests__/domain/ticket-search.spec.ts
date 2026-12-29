import { projects } from '@desk/database/schemas/projects.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { users } from '@desk/database/schemas/users.ts';
import { searchErrors } from '@desk/domain/errors.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  createTicketEvents,
  GITHUB_MIRROR_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import {
  addLink,
  createTicket,
  listTickets,
  searchTickets,
  type TicketListQuery,
  updateFields,
} from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { backendLogEvent } from '@tests/fixtures/error-events.ts';
import { DESK_SUMMARIES, WRITTEN_SUMMARIES } from '@tests/fixtures/ingest-summaries.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { clockAt, createTestDatabase, insertErrorSource, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const START = Temporal.Instant.from('2026-11-20T08:00:00Z');

const PLAIN: TicketListQuery = { sort: 'relevance', direction: 'desc', limit: 50, offset: 0, githubVisible: true };

type Person = 'alice' | 'bob' | 'zoe';

type Draft = {
  title: string;
  summary?: string;
  component?: string;
  labels?: string[];
  assignees?: Person[];
  by?: Person;
  project?: string;
};

type World = {
  deps: TicketDeps;
  id: Record<Person, string>;
  actor(person: Person): TicketActor;
  at(minutes: number): TicketDeps;
  file(draft: Draft, minutes?: number): Promise<string>;
  mirrored(input: MirroredIssue): Promise<string>;
  report(fields: Record<string, unknown>, minutes?: number): Promise<string>;
  found(text: string, query?: Partial<TicketListQuery>, access?: ProjectAccess): Promise<string[]>;
};

type MirroredIssue = {
  title: string;
  number: number;
  labels?: string[];
  authorLogin?: string;
  repo?: string;
};

async function named(deps: TicketDeps, userId: string, displayName: string, githubId: number): Promise<void> {
  await deps.db.update(users).set({ displayName, githubId }).where(eq(users.id, userId));
}

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    const id = {
      alice: await insertUser(auth, { login: 'alice', role: 'admin' }),
      bob: await insertUser(auth, { login: 'bstern', role: 'member' }),
      zoe: await insertUser(auth, { login: 'zoe', role: 'member' }),
    };
    await named(deps, id.alice, 'Alice Novak', 1001);
    await deps.db.update(users).set({ handle: 'bob' }).where(eq(users.id, id.bob));
    await named(deps, id.bob, 'Bob Stern', 1002);
    await named(deps, id.zoe, 'Zoë Ångström', 1003);
    await insertErrorSource(auth, 'dev');
    const ingestDeps = {
      ...deps,
      sourceKinds: auth.sourceKinds,
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
    };
    const actor = (person: Person): TicketActor => ({ kind: 'user', userId: id[person], via: 'ui', canForce: true });
    const at = (minutes: number): TicketDeps => ({ ...deps, clock: clockAt(auth.clock, START.add({ minutes })) });
    let reports = 0;
    const world: World = {
      deps,
      id,
      actor,
      at,
      file: async (draft, minutes = 0) => {
        const result = await createTicket(at(minutes), {
          source: 'desk',
          fields: {
            title: draft.title,
            ...(draft.summary === undefined ? {} : { summary: draft.summary }),
            ...(draft.component === undefined ? {} : { component: draft.component }),
            ...(draft.labels === undefined ? {} : { labels: draft.labels }),
          },
          actor: actor(draft.by ?? 'alice'),
          ...(draft.assignees === undefined ? {} : { assigneeUserIds: draft.assignees.map((person) => id[person]) }),
          ...(draft.project === undefined ? {} : { project: { key: draft.project } }),
        });
        if (result.status !== 'created') throw new Error(result.status);
        return result.ticket.key;
      },
      mirrored: async ({ title, number, labels = [], authorLogin, repo = 'acme/shop' }) => {
        const result = await createTicket(deps, {
          source: 'github',
          fields: { title },
          actor: GITHUB_MIRROR_ACTOR,
          github: {
            repo,
            issueNumber: number,
            issueUrl: `https://github.com/${repo}/issues/${number}`,
            labels,
            authorLogin,
            updatedAt: deps.clock.nowDate(),
          },
        });
        if (result.status !== 'created') throw new Error(result.status);
        return result.ticket.key;
      },
      report: async (fields, minutes = 0) => {
        reports += 1;
        const result = await ingestEvents(
          { ...ingestDeps, clock: at(minutes).clock },
          {
            errorSourceKey: 'dev',
            events: [
              backendLogEvent({
                naturalKey: `report-${reports}`,
                traceId: null,
                spanId: null,
                ...fields,
              }),
            ],
          },
        );
        if (result.status !== 'ok' || result.needsTriage[0] === undefined) throw new Error('nothing was reported');
        return result.needsTriage[0].ticketKey;
      },
      found: async (text, query = {}, access = SYSTEM_ACCESS) =>
        (await listTickets({ ...deps, access }, { ...PLAIN, ...query, text })).tickets.map((ticket) => ticket.key),
    };
    await run(world);
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const CHECKOUT = {
  service: 'web-shop',
  operation: 'POST /checkout',
  exceptionType: 'CartError',
  errorCode: 'CART_FAILED',
  message: 'Cannot read the price of a basket',
};

const sorted = (keys: readonly string[]) => [...keys].sort();

describe('where a word is looked for', () => {
  test.concurrent('an error: its message, operation, exception, code and service, not only its title', async () => {
    await withWorld(async ({ deps, report, file, actor, found }) => {
      const error = await report(CHECKOUT);
      await file({ title: 'Something else' });
      await updateFields(deps, {
        key: error,
        patch: { title: 'Trouble at the till', summary: 'Breaks for some people.' },
        actor: actor('alice'),
      });

      for (const text of ['basket', 'price', 'post /checkout', 'carterror', 'CART_FAILED', 'web-shop', 'till']) {
        expect(await found(text), text).toEqual([error]);
      }
      expect(await found('invoice')).toEqual([]);
    });
  });

  test.concurrent('an error with a short message: the headline as a list shows it', async () => {
    await withWorld(async ({ report, found }) => {
      const error = await report({ ...CHECKOUT, message: 'bad id' });

      expect(await found('CartError: bad id')).toEqual([error]);
      expect(await found('"carterror: bad id"')).toEqual([error]);
    });
  });

  test.concurrent('a filed ticket: key, title, summary, component and labels', async () => {
    await withWorld(async ({ file, found }) => {
      const report = await file({
        title: 'Report trouble',
        summary: 'The nightly run is late',
        component: 'billing-export',
        labels: ['vip-customer'],
      });
      await file({ title: 'Another one' });

      for (const text of [report.toLowerCase(), 'trouble', 'nightly', 'billing-export', 'vip']) {
        expect(await found(text), text).toEqual([report]);
      }
    });
  });

  test.concurrent('an imported issue: its title, its GitHub labels and the login of its author', async () => {
    await withWorld(async ({ mirrored, file, found }) => {
      const issue = await mirrored({
        title: 'Kiosk freezes',
        number: 512,
        labels: ['hardware'],
        authorLogin: 'octocat',
      });
      await file({ title: 'Kiosk paint is old' });

      for (const text of ['freezes', 'hardware', 'octocat']) expect(await found(text), text).toEqual([issue]);
    });
  });

  test.concurrent('people: the handle, the name and the login of who has it or filed it', async () => {
    await withWorld(async ({ file, mirrored, found }) => {
      const assigned = await file({ title: 'One', assignees: ['bob'], by: 'alice' });
      const filedByZoe = await file({ title: 'Two', by: 'zoe' });
      const fromGithub = await mirrored({ title: 'Three', number: 7, authorLogin: 'bstern' });

      expect(sorted(await found('bob'))).toEqual(sorted([assigned, fromGithub]));
      expect(sorted(await found('stern'))).toEqual(sorted([assigned, fromGithub]));
      expect(sorted(await found('bstern'))).toEqual(sorted([assigned, fromGithub]));
      expect(await found('angstrom')).toEqual([filedByZoe]);
      expect(await found('novak')).toEqual([assigned]);
    });
  });

  test.concurrent('a number: of a pull request linked or counted as a fix, and of the issue', async () => {
    await withWorld(async ({ deps, file, mirrored, actor, found }) => {
      const linked = await file({ title: 'Linked' });
      const fixed = await file({ title: 'Fixed' });
      const issue = await mirrored({ title: 'Imported', number: 512 });
      await addLink(deps, {
        key: linked,
        kind: 'pr',
        url: 'https://github.com/acme/shop/pull/1742',
        number: null,
        state: null,
        actor: actor('alice'),
      });
      const [ticket] = (await listTickets(deps, { ...PLAIN, text: fixed })).tickets;
      if (ticket === undefined) throw new Error('no ticket');
      await deps.db.insert(ticketFixes).values({
        id: deps.ids.generate(),
        ticketId: ticket.id,
        repo: 'acme/shop',
        prNumber: 2001,
        source: 'manual',
        createdAt: deps.clock.nowDate(),
        createdBy: 'test',
      });

      for (const [text, key] of [
        ['#1742', linked],
        ['1742', linked],
        ['#2001', fixed],
        ['2001', fixed],
        ['#512', issue],
        ['512', issue],
      ] as const) {
        expect(await found(text), text).toEqual([key]);
      }
      expect(await found('#174')).toEqual([]);
      expect(await found('#20')).toEqual([]);
    });
  });
});

describe('the words', () => {
  test.concurrent('are all needed, each anywhere in the ticket', async () => {
    await withWorld(async ({ file, found }) => {
      const ticket = await file({ title: 'Kiosk freezes', component: 'card-reader', assignees: ['bob'] });
      await file({ title: 'Kiosk is loud' });
      await file({ title: 'Card reader is loud' });

      expect(await found('card-reader kiosk')).toEqual([ticket]);
      expect(await found('kiosk stern')).toEqual([ticket]);
      expect(await found('kiosk billing')).toEqual([]);
    });
  });

  test.concurrent('take no note of case or accents, in either direction', async () => {
    await withWorld(async ({ file, found }) => {
      const accented = await file({ title: 'Crème brûlée fails' });
      const plain = await file({ title: 'Creme order' });
      const decomposed = await file({ title: 'Cafe\u0301 closed' });

      expect(sorted(await found('creme'))).toEqual(sorted([accented, plain]));
      expect(sorted(await found('CRÈME'))).toEqual(sorted([accented, plain]));
      expect(await found('BRULEE')).toEqual([accented]);
      expect(await found('café')).toEqual([decomposed]);
      expect(await found('cafe')).toEqual([decomposed]);
    });
  });

  test.concurrent('fold the letters that no accent explains, in the texts and in the names', async () => {
    await withWorld(async ({ deps, id, file, found }) => {
      await deps.db.update(users).set({ displayName: 'Emil Sørensen' }).where(eq(users.id, id.zoe));
      const assigned = await file({ title: 'Voucher', assignees: ['zoe'] });
      const written = await file({ title: 'Łódź Straße Æble Þór ØRSTED Işık Đorđe Œuvre' });

      expect(await found('emil sorensen')).toEqual([assigned]);
      for (const word of ['lodz', 'strasse', 'aeble', 'thor', 'orsted', 'isik', 'dorde', 'oeuvre']) {
        expect(await found(word), word).toEqual([written]);
      }
      expect(await found('Łódź ØRSTED')).toEqual([written]);
    });
  });

  test.concurrent('leave small words out unless there is nothing else', async () => {
    await withWorld(async ({ file, found }) => {
      const byCard = await file({ title: 'Payment by card fails' });
      const card = await file({ title: 'Card payment declined' });
      const essence = await file({ title: 'Of the essence' });

      expect(sorted(await found('payment by the card'))).toEqual(sorted([byCard, card]));
      expect(await found('of the')).toEqual([essence]);
      expect(sorted(await found('by'))).toEqual([byCard]);
    });
  });

  test.concurrent('are searched as they stand when quoted', async () => {
    await withWorld(async ({ file, found }) => {
      const byCard = await file({ title: 'Payment by card fails' });
      const card = await file({ title: 'Card payment declined' });

      expect(await found('"card payment"')).toEqual([card]);
      expect(await found('“payment by card”')).toEqual([byCard]);
      expect(await found('fails "by card"')).toEqual([byCard]);
      expect(sorted(await found('"card payment'))).toEqual(sorted([byCard, card]));
    });
  });

  test.concurrent('take % and _ as text, not as patterns', async () => {
    await withWorld(async ({ file, found }) => {
      const auth = await file({ title: 'Auth 100% broken' });
      const pdf = await file({ title: 'PDF render_glitch' });
      await file({ title: 'Slow list' });

      expect(await found('100%')).toEqual([auth]);
      expect(await found('r_g')).toEqual([pdf]);
      expect(await found('%')).toEqual([auth]);
      expect(await found('_')).toEqual([pdf]);
    });
  });
});

describe('what a reader may not see', () => {
  test.concurrent('a ticket of another project is not found by any of its words, nor counted', async () => {
    await withWorld(async ({ deps, file, report, found }) => {
      await insertProjects(deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
      const shown = await file({ title: 'Quiet one' });
      await file({ title: 'Loud kiosk', project: 'KIOSK', assignees: ['bob'] });
      await report(CHECKOUT);
      const [own] = await deps.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'KIOSK'));
      if (own === undefined) throw new Error('no project');
      const access: ProjectAccess = { kind: 'projects', projectIds: new Set([own.id]) };

      expect(await found('quiet', {}, access)).toEqual([]);
      expect(await found(shown, {}, access)).toEqual([]);
      expect(await found('basket', {}, access)).toEqual([]);
      expect(await found('carterror', {}, access)).toEqual([]);
      expect((await listTickets({ ...deps, access }, { ...PLAIN, text: 'o' })).total).toBe(1);
      expect(await found('stern', {}, access)).toHaveLength(1);
    });
  });

  test.concurrent('a GitHub number is not searched for somebody who does not see GitHub', async () => {
    await withWorld(async ({ deps, mirrored, file, actor, found }) => {
      const issue = await mirrored({ title: 'GitHub issue #86421', number: 86421 });
      const linked = await file({ title: 'Linked', summary: 'See #99 for more.' });
      await addLink(deps, {
        key: linked,
        kind: 'pr',
        url: 'https://github.com/acme/shop/pull/1742',
        number: null,
        state: null,
        actor: actor('alice'),
      });
      const outsider = { githubVisible: false };

      expect(await found('86421', outsider)).toEqual([]);
      expect(await found('#86421', outsider)).toEqual([]);
      expect(await found('#1742', outsider)).toEqual([]);
      expect(await found('1742', outsider)).toEqual([]);
      expect(await found('github issue', outsider)).toEqual([issue]);
      expect(await found('#99', outsider)).toEqual([linked]);
      expect(await found('86421')).toEqual([issue]);
      expect(await found('#1742')).toEqual([linked]);
    });
  });
});

describe('the order of the answers', () => {
  test.concurrent('the key itself, a key that begins so, words in title or message, then the rest', async () => {
    await withWorld(async ({ file, report, found }) => {
      const keys: string[] = [];
      for (let index = 1; index <= 9; index += 1) keys.push(await file({ title: `Filler ${index}` }, index));
      const tenth = await file({ title: 'Filler ten' }, 10);
      const eleventh = await file({ title: 'Filler eleven' }, 11);
      const first = keys[0] ?? '';

      expect((await found(first.toLowerCase())).slice(0, 3)).toEqual([first, eleventh, tenth]);

      const summary = await file({ title: 'Export', summary: 'The basket is lost' }, 30);
      const oldTitle = await file({ title: 'Basket stays empty' }, 20);
      const message = await report(CHECKOUT, 35);
      const newTitle = await file({ title: 'The basket total is wrong' }, 40);
      const late = await file({ title: 'Nightly run', summary: 'About the basket' }, 50);

      expect(await found('basket')).toEqual([newTitle, message, oldTitle, late, summary]);
    });
  });

  test.concurrent('keeps the other orders of the list, and counts past the last page', async () => {
    await withWorld(async ({ deps, file, found }) => {
      const keys: string[] = [];
      for (const title of ['b basket', 'a basket', 'c basket']) keys.push(await file({ title }, keys.length));

      expect(await found('basket', { sort: 'key', direction: 'asc' })).toEqual(keys);
      expect(await found('basket', { sort: 'created', direction: 'desc' })).toEqual([...keys].reverse());
      expect(await found('basket', { sort: 'relevance' })).toEqual([...keys].reverse());
      const past = await listTickets(deps, { ...PLAIN, text: 'basket', offset: 10 });
      expect([past.tickets.length, past.total]).toEqual([0, 3]);
      const page = await listTickets(deps, { ...PLAIN, text: 'basket', limit: 2, offset: 2 });
      expect([page.tickets.map((ticket) => ticket.key), page.total]).toEqual([[keys[0]], 3]);
    });
  });

  test.concurrent('leaves a list without words as it was, relevance meaning last changed', async () => {
    await withWorld(async ({ file, deps }) => {
      const older = await file({ title: 'Older' }, 1);
      const newer = await file({ title: 'Newer' }, 2);

      const listed = await searchTickets(deps, { ...PLAIN, text: '  ""  ' });

      expect(listed.tickets.map((ticket) => ticket.key)).toEqual([newer, older]);
      expect(listed.total).toBe(2);
    });
  });
});

describe("the desk's own sentence in a summary", () => {
  test.concurrent('is not found by its words, unlike any other summary', async ({ expect }) => {
    await withWorld(async ({ deps, report, file, found, actor }) => {
      const reported = await report({
        operation: 'checkout.pay',
        exceptionType: 'PaymentFailed',
        message: 'Payment could not be sent',
      });
      const [made] = (await listTickets(deps, { ...PLAIN, text: 'payment' })).tickets;
      expect(made?.summary).toBe('Created by ingest from a log error in shop-backend on dev.');

      const bare: string[] = [reported];
      for (const summary of DESK_SUMMARIES) {
        const key = await file({ title: 'Mails fail' });
        await updateFields(deps, { key, patch: { summary }, actor: actor('alice') });
        bare.push(key);
      }
      const written: string[] = [];
      for (const summary of WRITTEN_SUMMARIES) {
        const key = await file({ title: 'Checkout stops' });
        await updateFields(deps, { key, patch: { summary }, actor: actor('alice') });
        written.push(key);
      }

      for (const word of ['error', 'log', 'created', 'ingest']) {
        expect(sorted(await found(word)), word).toEqual(sorted(written));
      }
      expect(await found('payment')).toEqual([reported]);
      expect(sorted(await found('mails'))).toEqual(sorted(bare.slice(1)));
      const errors = (text: string) =>
        searchErrors({ ...deps, sourceKinds: SOURCE_KINDS }, { state: 'all', limit: 10, text });
      expect((await errors('payment')).map((row) => row.key)).toEqual([reported]);
      expect(await errors('ingest')).toEqual([]);
      expect((await errors('dev')).map((row) => row.key)).toEqual([reported]);
    });
  });
});

describe('searching where very many people match every word', () => {
  test.concurrent('still answers: the people go to the database as one list', async ({ expect }) => {
    await withWorld(async (world) => {
      const letters = [...'abcdefghijklmnopqrstuvwxyz0123456789'];
      await world.deps.db.execute(sql`
        insert into users (id, handle, role, created_at, created_by)
        select 'person-' || n, ${letters.join('')} || n, 'member', now(), 'test' from generate_series(1, 700) as n`);
      const key = await world.file({ title: letters.join(' '), assignees: ['alice'] });

      expect(await world.found(letters.join(' '))).toEqual([key]);
    });
  });
});
