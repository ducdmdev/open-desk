import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { createDeskTicket, type DeskTicketInput } from '@desk/domain/desk-tickets.ts';
import { recordFeedback } from '@desk/domain/lessons.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { GATE_BYPASSES_F01 } from '@tests/fixtures/free-text-gate-corpus.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

const BUG: DeskTicketInput = {
  type: 'bug',
  title: 'The export button does nothing',
  summary: 'Pressing export on the list changes nothing.',
  reproduction: '1. Open the list. 2. Press export.',
  expectedResult: 'A file is downloaded.',
  environments: ['dev'],
};

describe('the free-text gate on a ticket the desk files by hand', () => {
  test.concurrent(
    'the bypass corpus is refused in the title, in a section and in a label: the field and the rule are named, nothing is stored',
    async () => {
      const database = await createTestDatabase('seeded', 'healthcare-de');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        const redact = await scope.resolve(redactUtility);
        const userId = await insertUser(auth, { login: 'bob', role: 'member', verified: true });
        const deps = {
          db: auth.db,
          clock: auth.clock,
          ids: auth.ids,
          events: createTicketEvents({ onListenerError: () => undefined }),
          redact,
          access: SYSTEM_ACCESS,
        };
        const actor = { kind: 'user', userId, via: 'api', canForce: false } as const;

        for (const [name, text, rule] of GATE_BYPASSES_F01) {
          const inTitle = await createDeskTicket(deps, { ...BUG, title: text }, actor);
          const inSection = await createDeskTicket(deps, { ...BUG, summary: text }, actor);
          const inLabel = await createDeskTicket(deps, { ...BUG, labels: [text] }, actor);

          expect(inTitle, name).toEqual({ status: 'text_refused', failures: [{ field: 'title', rule }] });
          expect(inSection, name).toEqual({ status: 'text_refused', failures: [{ field: 'summary', rule }] });
          expect(inLabel, name).toEqual({ status: 'text_refused', failures: [{ field: 'labels', rule }] });
        }

        expect(await auth.db.select({ id: tickets.id }).from(tickets)).toEqual([]);
        expect(await auth.db.select({ id: ticketHistory.id }).from(ticketHistory)).toEqual([]);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});

describe('the free-text gate on a triage feedback note', () => {
  test.concurrent(
    'the bypass corpus is refused before the lesson is looked up, so an unknown issue answers the gate and not not_found',
    async () => {
      const database = await createTestDatabase('seeded', 'healthcare-de');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        const redact = await scope.resolve(redactUtility);
        const userId = await insertUser(auth, { login: 'bob', role: 'member', verified: true });
        const deps = { db: auth.db, clock: auth.clock, ids: auth.ids, redact, access: SYSTEM_ACCESS };

        for (const [name, text] of GATE_BYPASSES_F01) {
          const result = await recordFeedback(deps, {
            key: '#4242',
            verdict: 'correct',
            note: text,
            actorUserId: userId,
          });

          expect(result.status, name).toBe('text_refused');
        }
        const clean = await recordFeedback(deps, {
          key: '#4242',
          verdict: 'correct',
          note: 'cause matched the fix',
          actorUserId: userId,
        });

        expect(clean).toEqual({ status: 'not_found' });
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});
