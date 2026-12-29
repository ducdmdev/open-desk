import { projects } from '@desk/database/schemas/projects.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { PRIVACY_PROFILES, type PrivacyProfile } from '@desk/utilities/redact.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const SECRET = `ghs_${'a1B2c3D4'.repeat(5)}`;
const SHORT_SECRET = 'password=Tr0ub4dor';
const PATIENT_DATA = 'the order 1234567 failed';
const PULL = 'https://github.com/acme/shop/pull/7';
const Added = z.looseObject({ comment: z.looseObject({ id: z.string().nonempty() }) });

type Change = (text: string) => Record<string, unknown>;

const PATCH_FIELDS: readonly (readonly [string, Change])[] = [
  ['title', (text) => ({ title: text })],
  ['summary', (text) => ({ summary: text })],
  ['component', (text) => ({ component: text })],
  ['suspectedRootCause', (text) => ({ suspectedRootCause: text })],
  ['reproduction', (text) => ({ reproduction: text })],
  ['suggestedFix', (text) => ({ suggestedFix: text })],
  ['expectedResult', (text) => ({ expectedResult: text })],
  ['acceptanceCriteria', (text) => ({ acceptanceCriteria: text })],
  ['labels', (text) => ({ labels: ['shop', text] })],
  ['environments', (text) => ({ environments: [text] })],
];

async function setProfile(desk: DeskPair, privacy: PrivacyProfile): Promise<void> {
  await desk.h.db.update(projects).set({ privacy }).where(eq(projects.key, 'DESK'));
}

async function newTicket(desk: DeskPair, title = 'The cart total is wrong'): Promise<string> {
  const created = await createTicket(desk.h.ticketDeps, {
    source: 'desk',
    fields: { title },
    actor: SYSTEM_JOB_ACTOR,
  });
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

async function stored(desk: DeskPair, key: string): Promise<string> {
  const [ticket] = await desk.h.db.select().from(tickets).where(eq(tickets.key, key));
  if (ticket === undefined) throw new Error(`no ticket ${key}`);
  const comments = await desk.h.db.select().from(ticketComments).where(eq(ticketComments.ticketId, ticket.id));
  const links = await desk.h.db.select().from(ticketLinks).where(eq(ticketLinks.ticketId, ticket.id));
  return JSON.stringify([ticket, comments, links]);
}

function refusedFor(field: string, rule: string) {
  return { error: 'text_refused', fields: [{ field, rule, hint: expect.any(String) }] };
}

describe.concurrent('secrets in typed text over REST', () => {
  test.each(PRIVACY_PROFILES)('every editable ticket field refuses a secret under %s', async (privacy) => {
    await withDeskPair(async (desk) => {
      await setProfile(desk, privacy);
      const key = await newTicket(desk);
      const before = await stored(desk, key);
      for (const [field, change] of PATCH_FIELDS) {
        const answer = await desk.json(`/api/tickets/${key}`, {
          method: 'PATCH',
          bearer: desk.memberToken,
          body: change(SECRET),
        });
        expect([field, answer.status, answer.body]).toEqual([field, 422, refusedFor(field, 'secret')]);
      }
      expect(await stored(desk, key)).toBe(before);
    });
  });

  test.each(PRIVACY_PROFILES)(
    'a comment, an edited comment and a move comment refuse a secret under %s',
    async (privacy) => {
      await withDeskPair(async (desk) => {
        await setProfile(desk, privacy);
        const key = await newTicket(desk);
        const added = await desk.json(`/api/tickets/${key}/comments`, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { body: 'seen twice today' },
        });
        expect(added.status).toBe(201);
        const { comment } = Added.parse(added.body);
        const before = await stored(desk, key);

        const fresh = await desk.json(`/api/tickets/${key}/comments`, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { body: `use ${SECRET} to see it` },
        });
        const edited = await desk.json(`/api/tickets/${key}/comments/${comment.id}`, {
          method: 'PATCH',
          bearer: desk.memberToken,
          body: { body: SECRET },
        });
        const moved = await desk.json(`/api/tickets/${key}/status`, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { status: 'ready', comment: SECRET },
        });

        expect([fresh.status, fresh.body]).toEqual([422, refusedFor('body', 'secret')]);
        expect([edited.status, edited.body]).toEqual([422, refusedFor('body', 'secret')]);
        expect([moved.status, moved.body]).toEqual([422, refusedFor('comment', 'secret')]);
        expect(await stored(desk, key)).toBe(before);
      });
    },
  );

  test.each(PRIVACY_PROFILES)(
    'a link address, a link state and the reason of a fix refuse a secret under %s',
    async (privacy) => {
      await withDeskPair(async (desk) => {
        await setProfile(desk, privacy);
        const key = await newTicket(desk);
        const before = await stored(desk, key);

        const address = await desk.json(`/api/tickets/${key}/links`, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { kind: 'trace', url: `https://traces.example.test/?token=${SECRET}` },
        });
        const state = await desk.json(`/api/tickets/${key}/links`, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { kind: 'issue', url: 'https://example.test/issues/1', state: SHORT_SECRET },
        });
        const reason = await desk.json(`/api/tickets/${key}/fixes/required`, {
          method: 'PUT',
          bearer: desk.memberToken,
          body: { url: PULL, required: false, reason: SECRET },
        });

        expect([address.status, address.body]).toEqual([422, refusedFor('url', 'secret')]);
        expect([state.status, state.body]).toEqual([422, refusedFor('state', 'secret')]);
        expect([reason.status, reason.body]).toEqual([422, refusedFor('reason', 'secret')]);
        expect(await stored(desk, key)).toBe(before);
      });
    },
  );

  test('healthcare-de also refuses what looks like patient data, standard takes it', async () => {
    await withDeskPair(async (desk) => {
      const key = await newTicket(desk);
      const comment = () =>
        desk.json(`/api/tickets/${key}/comments`, {
          method: 'POST',
          bearer: desk.memberToken,
          body: { body: PATIENT_DATA },
        });
      const patch = () =>
        desk.json(`/api/tickets/${key}`, {
          method: 'PATCH',
          bearer: desk.memberToken,
          body: { summary: PATIENT_DATA },
        });
      await setProfile(desk, 'healthcare-de');

      expect((await comment()).body).toEqual(refusedFor('body', 'digit_run'));
      expect((await patch()).body).toEqual(refusedFor('summary', 'digit_run'));

      await setProfile(desk, 'standard');
      expect((await comment()).status).toBe(201);
      expect((await patch()).status).toBe(200);
    });
  });

  test('a link under healthcare-de is checked for secrets only', async () => {
    await withDeskPair(async (desk) => {
      await setProfile(desk, 'healthcare-de');
      const key = await newTicket(desk);

      const linked = await desk.json(`/api/tickets/${key}/links`, {
        method: 'POST',
        bearer: desk.memberToken,
        body: { kind: 'pr', url: 'https://github.com/acme/shop/pull/1234567' },
      });

      expect(linked.status).toBe(201);
    });
  });

  test('what the ticket already holds is not checked again, and clearing a field is allowed', async () => {
    await withDeskPair(async (desk) => {
      const key = await newTicket(desk);
      await desk.h.db
        .update(tickets)
        .set({ summary: SECRET, labels: [SECRET] })
        .where(eq(tickets.key, key));

      const answer = await desk.json(`/api/tickets/${key}`, {
        method: 'PATCH',
        bearer: desk.memberToken,
        body: { summary: SECRET, labels: [SECRET, 'cart'], title: 'The total is wrong' },
      });
      const cleared = await desk.json(`/api/tickets/${key}`, {
        method: 'PATCH',
        bearer: desk.memberToken,
        body: { summary: '' },
      });

      expect([answer.status, cleared.status]).toEqual([200, 200]);
    });
  });

  test('a ticket moving into a stricter project is checked by the stricter rules', async () => {
    await withDeskPair(async (desk) => {
      const made = await desk.json('/api/projects', {
        method: 'POST',
        bearer: desk.adminToken,
        body: { key: 'CARE', name: 'Care', privacy: 'healthcare-de' },
      });
      expect(made.status).toBe(201);
      const key = await newTicket(desk);

      const answer = await desk.json(`/api/tickets/${key}`, {
        method: 'PATCH',
        bearer: desk.memberToken,
        body: { project: 'CARE', summary: PATIENT_DATA },
      });

      expect([answer.status, answer.body]).toEqual([422, refusedFor('summary', 'digit_run')]);
    });
  });

  test('a ticket that does not exist answers as unknown, not as refused', async () => {
    await withDeskPair(async (desk) => {
      const patched = await desk.json('/api/tickets/DESK-999', {
        method: 'PATCH',
        bearer: desk.memberToken,
        body: { summary: SECRET },
      });
      const commented = await desk.json('/api/tickets/DESK-999/comments', {
        method: 'POST',
        bearer: desk.memberToken,
        body: { body: SECRET },
      });

      expect([patched.status, patched.body]).toEqual([404, { error: 'ticket_not_found' }]);
      expect([commented.status, commented.body]).toEqual([404, { error: 'ticket_not_found' }]);
    });
  });
});

describe.concurrent('secrets in typed text over MCP', () => {
  test.each(PRIVACY_PROFILES)('every write tool refuses a secret under %s', async (privacy) => {
    await withDeskPair(async (desk) => {
      await setProfile(desk, privacy);
      const key = await newTicket(desk);
      const added = await desk.tool(desk.memberToken, 'add_comment', { key, body: 'seen twice today' });
      const { comment } = Added.parse(added.data);
      const before = await stored(desk, key);

      const calls: [string, string, Record<string, unknown>][] = [
        ...PATCH_FIELDS.map(([field, change]): [string, string, Record<string, unknown>] => [
          field,
          'update_ticket_fields',
          { key, patch: change(SECRET) },
        ]),
        ['body', 'add_comment', { key, body: SECRET }],
        ['question', 'ask_person', { key, question: SECRET }],
        ['body', 'edit_comment', { key, commentId: comment.id, body: SECRET }],
        ['comment', 'update_ticket_status', { key, status: 'ready', comment: SECRET }],
        ['url', 'link_pr', { key, url: `https://${SECRET}@github.com/acme/shop/pull/7` }],
        ['state', 'link_pr', { key, url: PULL, state: SHORT_SECRET }],
        ['url', 'link_ticket', { key, kind: 'trace', url: `https://traces.example.test/?token=${SECRET}` }],
        ['reason', 'set_fix_required', { key, url: PULL, required: false, reason: SECRET }],
      ];
      for (const [field, name, args] of calls) {
        const outcome = await desk.tool(desk.memberToken, name, args);
        expect([name, field, outcome.isError, outcome.data]).toEqual([name, field, true, refusedFor(field, 'secret')]);
      }
      expect(await stored(desk, key)).toBe(before);
    });
  });

  test('healthcare-de refuses patient data in a comment of an agent', async () => {
    await withDeskPair(async (desk) => {
      await setProfile(desk, 'healthcare-de');
      const key = await newTicket(desk);

      const outcome = await desk.tool(desk.memberToken, 'add_comment', { key, body: PATIENT_DATA });

      expect([outcome.isError, outcome.data]).toEqual([true, refusedFor('body', 'digit_run')]);
    });
  });
});
