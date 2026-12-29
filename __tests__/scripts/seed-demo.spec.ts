import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { getTicket, getTicketHistory, listTickets } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { seedDemoTickets } from '@scripts/seed-demo.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

describe('seed-demo script', () => {
  test.concurrent('creates nine demo tickets across the workflow through allowed moves, once', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const auth = await resolveAuthDeps(scope);
      const deps: TicketDeps = {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        events: createTicketEvents({ onListenerError: () => undefined }),
        access: SYSTEM_ACCESS,
      };

      const first = await seedDemoTickets(deps);
      const second = await seedDemoTickets(deps);

      expect(first).toEqual({
        status: 'created',
        keys: ['DESK-1', 'DESK-2', 'DESK-3', 'DESK-4', 'DESK-5', 'DESK-6', 'DESK-7', 'DESK-8', 'DESK-9'],
      });
      expect(second).toEqual({ status: 'skipped' });
      const list = await listTickets(deps, { sort: 'key', direction: 'asc', limit: 50, offset: 0 });
      expect(list.tickets.map((ticket) => ticket.status.key)).toEqual([
        'backlog',
        'ready',
        'backlog',
        'in-progress',
        'ready-on-dev',
        'closed',
        'backlog',
        'in-progress',
        'backlog',
      ]);
      expect(list.tickets.map((ticket) => [ticket.source, ticket.githubRepo, ticket.githubIssueNumber])).toEqual([
        ['desk', null, null],
        ['desk', null, null],
        ['desk', null, null],
        ['desk', null, null],
        ['desk', null, null],
        ['desk', null, null],
        ['github', 'acme/shop', 1701],
        ['github', 'acme/shop', 1709],
        ['github', 'acme/kiosk', 88],
      ]);
      expect(list.tickets[6]?.githubLabels).toEqual(['bug', 'frontend']);
      expect(list.tickets.slice(6).map((ticket) => ticket.author)).toEqual([
        { kind: 'github', userId: null, handle: null, githubLogin: 'alice', via: 'github' },
        { kind: 'github', userId: null, handle: null, githubLogin: 'bob', via: 'github' },
        { kind: 'github', userId: null, handle: null, githubLogin: 'carol', via: 'github' },
      ]);
      expect(list.tickets.slice(0, 6).map((ticket) => ticket.author.kind)).toEqual(Array(6).fill('system'));
      const rich = await getTicket(deps, 'DESK-3');
      expect(rich?.evidence?.traceIds).toHaveLength(2);
      expect(rich).toMatchObject({ component: null });
      expect(rich?.suspectedRootCause).toContain('Probably');
      expect(rich?.comments).toHaveLength(2);
      const histories = await Promise.all(
        list.tickets.map((ticket) => getTicketHistory(deps, ticket.key, { limit: 100, offset: 0 })),
      );
      expect(histories.flatMap((history) => history ?? []).filter((entry) => entry.forced)).toEqual([]);
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent(
    'gives four demo tickets pull request evidence: failing, draft, passing and unknown with an age',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        const deps: TicketDeps = {
          db: auth.db,
          clock: auth.clock,
          ids: auth.ids,
          events: createTicketEvents({ onListenerError: () => undefined }),
          access: SYSTEM_ACCESS,
        };

        await seedDemoTickets(deps);

        const list = await listTickets(deps, { sort: 'key', direction: 'asc', limit: 50, offset: 0 });
        expect(
          list.tickets.map((ticket) => [
            ticket.key,
            ticket.pullRequest?.number ?? null,
            ticket.pullRequest?.state ?? null,
            ticket.pullRequest?.checks.verdict ?? null,
            ticket.pullRequest?.reviews.decision ?? null,
          ]),
        ).toEqual([
          ['DESK-1', null, null, null, null],
          ['DESK-2', 1730, 'open', 'failure', 'changes_requested'],
          ['DESK-3', null, null, null, null],
          ['DESK-4', 1731, 'draft', 'pending', 'none'],
          ['DESK-5', null, null, null, null],
          ['DESK-6', null, null, null, null],
          ['DESK-7', null, null, null, null],
          ['DESK-8', 1720, 'open', 'success', 'approved'],
          ['DESK-9', 12, 'open', 'unknown', 'unknown'],
        ]);
        const kiosk = list.tickets.find((ticket) => ticket.key === 'DESK-9')?.pullRequest;
        expect(kiosk?.error).toBe('reviews_http_403');
        expect(kiosk?.checks.fetchedAt).not.toBeNull();
        const detail = await getTicket(deps, 'DESK-8');
        expect(detail?.links.map((link) => [link.number, link.state, link.evidence?.checks.verdict ?? null])).toEqual([
          [1688, 'merged', null],
          [1720, 'open', 'success'],
        ]);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});
