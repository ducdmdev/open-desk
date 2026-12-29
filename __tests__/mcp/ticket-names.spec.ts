import { projects } from '@desk/database/schemas/projects.ts';
import { sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicket, type TicketDetail } from '@desk/domain/tickets.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { type McpCall, withMcpClients } from '@tests/fixtures/mcp-client.ts';
import { emitStructured } from '@tests/fixtures/structured.ts';
import { insertUser } from '@tests/foundation.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { describe, test } from 'vitest';
import { z } from 'zod';

const TITLE = 'mail.confirmation: MailError';
const MESSAGE = 'Order confirmation mail could not be sent';

type Desk = {
  h: WatcherHarness;
  admin: McpCall;
  outsider: McpCall;
  privacy(profile: PrivacyProfile): Promise<void>;
  mailError(overrides?: Record<string, unknown>): Promise<string>;
  deskTicket(title: string): Promise<string>;
};

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  await withWatcher(async (h) => {
    await h.db.update(projects).set({ privacy: 'standard' });
    await withMcpClients(h, async (connect) => {
      const adminId = await insertUser(h.auth, { login: 'alice', role: 'admin', internalTeam: true });
      const outsiderId = await insertUser(h.auth, { login: 'carol', role: 'member' });
      let reports = 0;
      const deps = { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events, access: SYSTEM_ACCESS };
      await run({
        h,
        admin: await connect(adminId),
        outsider: await connect(outsiderId),
        privacy: async (profile) => {
          await h.db.update(projects).set({ privacy: profile });
        },
        mailError: async (overrides = {}) => {
          reports += 1;
          const hex = reports.toString(16).padStart(32, '0');
          const [key] = await h.ingest([
            erroredSpanEvent({
              naturalKey: `mail-${reports}`,
              rawDigest: hex.padStart(64, 'f'),
              traceId: hex,
              spanId: hex.slice(16),
              operation: 'mail.confirmation',
              errorCode: null,
              exceptionType: 'MailError',
              message: MESSAGE,
              ...overrides,
            }),
          ]);
          if (key === undefined) throw new Error('ingest created no ticket');
          return key;
        },
        deskTicket: async (title) => {
          const made = await createTicket(deps, {
            source: 'desk',
            fields: { title },
            actor: { kind: 'user', userId: adminId, via: 'ui', canForce: true },
          });
          if (made.status !== 'created') throw new Error(made.status);
          return made.ticket.key;
        },
      });
    });
  });
}

const Named = z.object({ key: z.string(), title: z.string(), headline: z.string().nullish() });
type Named = z.infer<typeof Named>;

function namedIn(value: unknown): Named[] {
  if (Array.isArray(value)) return value.flatMap(namedIn);
  if (value === null || typeof value !== 'object') return [];
  const here = Named.safeParse(value);
  return [...(here.success ? [here.data] : []), ...Object.values(value).flatMap(namedIn)];
}

const namesOf = (answer: unknown, key: string) =>
  namedIn(answer)
    .filter((row) => row.key === key)
    .map(({ title, headline }) => ({ title, headline }));

const READS: readonly (readonly [string, (key: string) => Record<string, unknown>])[] = [
  ['search_tickets', () => ({})],
  ['get_ticket', (key) => ({ key })],
  ['my_queue', () => ({})],
  ['get_implementation_brief', (key) => ({ key })],
  ['get_work_context', (key) => ({ key })],
  ['list_activity', () => ({})],
  ['search_errors', () => ({})],
  ['get_error', (key) => ({ key })],
];

describe('the name of a ticket over MCP', () => {
  test.concurrent(
    'stands beside the title in every answer that names the ticket, where it differs',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const error = await desk.mailError();
        const filed = await desk.deskTicket('Till stops');
        await desk.admin('add_ticket_relation', { key: filed, kind: 'blocked_by', relatedKey: error });
        await desk.admin('ask_person', { key: error, question: 'May I change the mail server?' });
        const assigned = await desk.admin('set_ticket_assignees', { key: error, assignees: ['alice'] });
        await desk.admin('set_ticket_assignees', { key: filed, assignees: ['alice'] });

        const name = { title: TITLE, headline: MESSAGE };
        const counted: Record<string, number> = {};
        for (const [tool, args] of READS) {
          const answer = await desk.admin(tool, args(error));
          const names = namesOf(answer, error);
          counted[tool] = names.length;
          expect([tool, names]).toEqual([tool, names.map(() => name)]);
          expect([
            tool,
            namesOf(answer, filed).filter((row) => 'headline' in row && row.headline !== undefined),
          ]).toEqual([tool, []]);
        }
        expect(counted).toEqual({
          search_tickets: 1,
          get_ticket: 1,
          my_queue: 2,
          get_implementation_brief: 2,
          get_work_context: 1,
          list_activity: 1,
          search_errors: 1,
          get_error: 1,
        });
        const blocked = await desk.admin('get_ticket', { key: filed });
        expect(namesOf(blocked, error)).toEqual([name]);
        expect(namesOf(assigned, error)).toEqual([name]);
        for (const [tool, patch] of [
          ['update_ticket_status', { key: error, status: 'ready' }],
          ['update_ticket_fields', { key: error, patch: { priority: 'P2' } }],
        ] as const) {
          expect([tool, namesOf(await desk.admin(tool, patch), error)]).toEqual([tool, [name]]);
        }
        const asked = await desk.admin('my_queue');
        expect(asked).toMatchObject({ questions: { forYou: { questions: [{ key: error, headline: MESSAGE }] } } });
      });
    },
  );

  test.concurrent(
    'heads the markdown of get_ticket, and the title does once somebody wrote one',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const error = await desk.mailError();
        const heading = async () => String((await desk.admin('get_ticket', { key: error })).markdown).split('\n')[0];

        expect(await heading()).toBe(`# [${error}] ${MESSAGE}`);

        await desk.admin('update_ticket_fields', { key: error, patch: { title: 'Confirmation mails fail' } });

        expect(await heading()).toBe(`# [${error}] Confirmation mails fail`);
      });
    },
  );

  test.concurrent('is only the title once somebody wrote one', async ({ expect }) => {
    await withDesk(async (desk) => {
      const error = await desk.mailError();
      await desk.admin('set_ticket_assignees', { key: error, assignees: ['alice'] });
      await desk.admin('update_ticket_fields', { key: error, patch: { title: 'Confirmation mails fail' } });

      for (const [tool, args] of READS) {
        const answer = await desk.admin(tool, args(error));
        const names = namesOf(answer, error);
        expect([tool, names.length > 0]).toEqual([tool, true]);
        expect([tool, names.filter((row) => row.headline !== undefined)]).toEqual([tool, []]);
      }
    });
  });

  test.concurrent('under healthcare-de hides a quoted name and a date of the message', async ({ expect }) => {
    await withDesk(async (desk) => {
      const error = await desk.mailError({ message: 'Letter for "Erika Mustermann" of 12.04.2026 was not sent' });
      await desk.privacy('healthcare-de');

      for (const [tool, args] of READS.filter(([tool]) => tool !== 'my_queue')) {
        const names = namesOf(await desk.admin(tool, args(error)), error);
        expect([tool, names.length > 0]).toEqual([tool, true]);
        for (const { headline } of names) {
          expect([tool, headline]).toEqual([tool, expect.stringContaining('was not sent')]);
          expect([tool, headline]).not.toEqual([tool, expect.stringContaining('Mustermann')]);
          expect([tool, headline]).not.toEqual([tool, expect.stringContaining('12.04.2026')]);
        }
      }
    });
  });

  test.concurrent('of an error whose source sends no messages is its title alone', async ({ expect }) => {
    await withDesk(async (desk) => {
      await desk.privacy('healthcare-de');
      await desk.h.addErrorSource('prod', { environmentTag: 'dev', payload: 'structured' });
      const sanitised = sanitizeErrorEvent(
        desk.h.ingestDeps.redact.forProfile('healthcare-de'),
        erroredSpanEvent({ frames: [{ file: 'src/kv.ts', line: 3, function: 'read' }] }),
      );
      if (sanitised.status !== 'ok') throw new Error('fixture did not sanitize');
      const [key] = await desk.h.ingestInto(
        'prod',
        [emitStructured(desk.h.ingestDeps, sanitised.event, { environmentTag: 'dev' })],
        'structured',
      );
      if (key === undefined) throw new Error('ingest created no ticket');

      for (const [tool, args] of READS.filter(([tool]) => tool !== 'my_queue')) {
        const names = namesOf(await desk.admin(tool, args(key)), key);
        expect([tool, names.length > 0]).toEqual([tool, true]);
        expect([tool, names.filter((row) => row.headline !== undefined)]).toEqual([tool, []]);
      }
    });
  });

  test.concurrent(
    'in the error tools under healthcare-de names an exception only in its fixed form',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        await desk.privacy('healthcare-de');
        const key = await desk.mailError({ exceptionType: 'BackupFailed', message: 'disk full' });

        const ticket = namesOf(await desk.admin('get_ticket', { key }), key);
        const found = namesOf(await desk.admin('search_errors'), key);
        const detail = namesOf(await desk.admin('get_error', { key }), key);

        expect(ticket.map((row) => row.headline)).toEqual(['BackupFailed: disk full']);
        expect([...found, ...detail].map((row) => row.headline)).toEqual(['disk full', 'disk full']);
      });
    },
  );

  test.concurrent(
    'in the error tools under healthcare-de puts a title somebody wrote beside the facts',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        await desk.privacy('healthcare-de');
        const key = await desk.mailError();
        await desk.admin('update_ticket_fields', { key, patch: { title: 'Confirmation mails fail' } });

        const ticket = namesOf(await desk.admin('get_ticket', { key }), key);
        const found = namesOf(await desk.admin('search_errors'), key);

        expect(ticket).toEqual([{ title: 'Confirmation mails fail', headline: undefined }]);
        expect(found).toEqual([
          { title: expect.stringContaining('MailError in'), headline: 'Confirmation mails fail' },
        ]);
      });
    },
  );

  test.concurrent('gives nobody without GitHub links the number of an issue', async ({ expect }) => {
    await withDesk(async (desk) => {
      const made = await createTicket(
        {
          db: desk.h.db,
          clock: desk.h.clock,
          ids: desk.h.ids,
          events: desk.h.ingestDeps.events,
          access: SYSTEM_ACCESS,
        },
        {
          source: 'github',
          fields: { title: 'GitHub issue #31' },
          actor: { kind: 'github', userId: null, via: 'job', canForce: false },
          github: {
            repo: 'acme/shop',
            issueNumber: 31,
            issueUrl: 'https://github.com/acme/shop/issues/31',
            labels: [],
            updatedAt: desk.h.clock.nowDate(),
          },
        },
      );
      if (made.status !== 'created') throw new Error(made.status);
      const key: TicketDetail['key'] = made.ticket.key;

      for (const tool of ['search_tickets', 'get_ticket', 'get_work_context', 'get_implementation_brief']) {
        const answer = await desk.outsider(tool, tool === 'search_tickets' ? {} : { key });
        expect([tool, namesOf(answer, key).length > 0]).toEqual([tool, true]);
        expect([tool, JSON.stringify(answer)]).not.toEqual([tool, expect.stringContaining('#31')]);
      }
    });
  });
});
