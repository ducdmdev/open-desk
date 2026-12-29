import { projects } from '@desk/database/schemas/projects.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { createTicket, updateFields } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';

const Row = z.object({ key: z.string(), title: z.string(), headline: z.string(), titleBy: z.string() });
type Row = z.infer<typeof Row>;

type World = {
  deps: TicketDeps;
  person: TicketActor;
  report(fields: Record<string, unknown>): Promise<string>;
  row(key: string): Promise<Row>;
  retitle(key: string, title: string, actor: TicketActor): Promise<void>;
  privacy(profile: 'standard' | 'healthcare-de'): Promise<void>;
};

const AGENT: TicketActor = { kind: 'agent', userId: null, via: 'job', canForce: false };

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    await insertErrorSource(auth, 'dev');
    const userId = await insertUser(auth, { login: 'alice', role: 'admin', internalTeam: true });
    const person: TicketActor = { kind: 'user', userId, via: 'ui', canForce: true };
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      deskTickets: { redact },
      projectAccess: async () => SYSTEM_ACCESS,
    });
    const token = await mintTokenFor(auth, userId);
    const ingestDeps = { ...deps, redact, fingerprint, sourceKinds: auth.sourceKinds };
    let reports = 0;
    const get = async (path: string): Promise<unknown> => {
      const response = await app.request(`${PUBLIC_URL}${path}`, { headers: { authorization: `Bearer ${token}` } });
      if (response.status !== 200) throw new Error(`${path} answered ${response.status}`);
      return response.json();
    };
    await run({
      deps,
      person,
      report: async (fields) => {
        reports += 1;
        const hex = reports.toString(16).padStart(32, '0');
        const result = await ingestEvents(ingestDeps, {
          errorSourceKey: 'dev',
          events: [
            erroredSpanEvent({
              naturalKey: `report-${reports}`,
              traceId: hex,
              spanId: hex.slice(16),
              environment: 'dev',
              operation: `flow.step-${'abcdefgh'.charAt(reports - 1)}`,
              ...fields,
            }),
          ],
        });
        if (result.status !== 'ok' || result.failed > 0) throw new Error(`ingest: ${result.status}`);
        return `DESK-${reports}`;
      },
      row: async (key) => {
        const detail = z.object({ ticket: Row }).parse(await get(`/api/tickets/${key}`)).ticket;
        const listed = z.object({ tickets: z.array(Row) }).parse(await get('/api/tickets')).tickets;
        const row = listed.find((ticket) => ticket.key === key);
        if (row?.headline !== detail.headline || row.titleBy !== detail.titleBy) {
          throw new Error(`the list says ${row?.headline} (${row?.titleBy}), the ticket ${detail.headline}`);
        }
        return detail;
      },
      retitle: async (key, title, actor) => {
        const updated = await updateFields(deps, { key, patch: { title }, actor });
        if (updated.status !== 'updated') throw new Error(updated.status);
      },
      privacy: async (profile) => {
        await auth.db.update(projects).set({ privacy: profile }).where(eq(projects.key, 'DESK'));
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('the title a person reads', () => {
  test.concurrent('of an error ticket the desk titled is the first line of its message', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.report({
        errorCode: 'invoice.forbidden',
        message: 'Invoice belongs to another account\nat account 7',
      });

      const row = await world.row(key);

      expect(row).toMatchObject({ headline: 'Invoice belongs to another account', titleBy: 'desk' });
      expect(row.title).toBe('flow.step-a: invoice.forbidden');
    });
  });

  test.concurrent('a short message stands behind the exception, or else the code', async ({ expect }) => {
    await withWorld(async (world) => {
      const exception = await world.report({ exceptionType: 'KeyError', errorCode: 'E_PRICE', message: "'price'" });
      const code = await world.report({ exceptionType: null, errorCode: 'ROW_MISSING', message: 'no row' });
      const neither = await world.report({ exceptionType: null, errorCode: null, message: 'no row' });
      const twelve = await world.report({ exceptionType: 'KeyError', message: 'twelve chars' });

      expect((await world.row(exception)).headline).toBe("KeyError: 'price'");
      expect((await world.row(code)).headline).toBe('ROW_MISSING: no row');
      expect((await world.row(neither)).headline).toBe('no row');
      expect((await world.row(twelve)).headline).toBe('twelve chars');
    });
  });

  test.concurrent('is cut after 200 characters, as a title is', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.report({ message: 'the basket is stale '.repeat(30) });

      const { headline } = await world.row(key);

      expect(headline).toHaveLength(200);
      expect(headline.endsWith('…')).toBe(true);
    });
  });

  test.concurrent('is the title without a message, also with a stack', async ({ expect }) => {
    await withWorld(async (world) => {
      const stack = await world.report({
        message: '',
        frames: [{ file: 'src/basket.ts', line: 4, function: 'add' }],
      });
      const empty = await world.report({ message: '' });

      for (const key of [stack, empty]) {
        const row = await world.row(key);
        expect(row.headline).toBe(row.title);
      }
    });
  });

  test.concurrent('is the title once somebody wrote one, until the title of the desk is back', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.report({ message: 'Invoice belongs to another account' });
      const made = (await world.row(key)).title;

      await world.retitle(key, 'Invoices: wrong account', AGENT);
      const agent = await world.row(key);
      await world.retitle(key, 'Wrong account', world.person);
      const person = await world.row(key);
      await world.retitle(key, made, world.person);
      const takenBack = await world.row(key);

      expect(agent).toMatchObject({ headline: 'Invoices: wrong account', titleBy: 'agent' });
      expect(person).toMatchObject({ headline: 'Wrong account', titleBy: 'person' });
      expect(takenBack).toMatchObject({ headline: 'Invoice belongs to another account', titleBy: 'desk' });
    });
  });

  test.concurrent('of a ticket somebody filed is its title, written by a person', async ({ expect }) => {
    await withWorld(async (world) => {
      const made = await createTicket(world.deps, {
        source: 'desk',
        fields: { title: 'Till stops' },
        actor: world.person,
      });
      if (made.status !== 'created') throw new Error(made.status);

      expect(await world.row(made.ticket.key)).toMatchObject({ headline: 'Till stops', titleBy: 'person' });
    });
  });

  test.concurrent('shows a name in a message only as far as the privacy of the project allows', async ({ expect }) => {
    await withWorld(async (world) => {
      const before = await world.report({ message: 'Herr Mustermann cannot pay the invoice' });
      const open = (await world.row(before)).headline;
      await world.privacy('healthcare-de');
      const later = await world.report({ message: 'Herr Mustermann cannot sign in any more' });

      expect(open).toBe('Herr Mustermann cannot pay the invoice');
      expect((await world.row(before)).headline).not.toContain('Mustermann');
      expect((await world.row(later)).headline).not.toContain('Mustermann');
      expect((await world.row(later)).headline).toContain('cannot sign in');
    });
  });
});
