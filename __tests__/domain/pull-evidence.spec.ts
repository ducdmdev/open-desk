import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listRefreshTargets, type PullRefreshTarget } from '@desk/domain/pull-evidence.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

type Seed = { number: number; state: 'open' | 'draft' | 'merged'; refreshedMinutesAgo: number };

async function targetsAfter(seeds: readonly Seed[], limit: number): Promise<PullRefreshTarget[]> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    const created = await createTicket(deps, { source: 'desk', fields: { title: 'work' }, actor: SYSTEM_JOB_ACTOR });
    if (created.status !== 'created') throw new Error(created.status);
    const now = auth.clock.now();
    const at = (minutes: number) => auth.clock.toDate(now.subtract({ minutes }));
    for (const { number, state, refreshedMinutesAgo } of seeds) {
      const url = `https://github.com/acme/shop/pull/${number}`;
      const made = { createdAt: at(refreshedMinutesAgo), createdBy: 'test' };
      const link = { id: auth.ids.generate(), ticketId: created.ticket.id, kind: 'pr' as const, url, number, state };
      await auth.db.insert(ticketLinks).values({ ...link, ...made });
      await auth.db.insert(pullEvidence).values({
        id: auth.ids.generate(),
        repo: 'acme/shop',
        number,
        url,
        state,
        headSha: 'a'.repeat(40),
        refreshedAt: at(refreshedMinutesAgo),
        ...made,
      });
    }
    return await listRefreshTargets(auth.db, SYSTEM_ACCESS, { dueBefore: at(5), limit, repos: ['acme/shop'] });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function mergedBeforeTitles(count: number): Seed[] {
  return Array.from({ length: count }, (_, index) => ({
    number: index + 1,
    state: 'merged' as const,
    refreshedMinutesAgo: 60 * 24 * 30,
  }));
}

describe('the pull requests a pass reads again', () => {
  test.concurrent('are the open ones and drafts first, then the merged ones without a title', async () => {
    const targets = await targetsAfter(
      [
        ...mergedBeforeTitles(60),
        { number: 998, state: 'draft', refreshedMinutesAgo: 6 },
        { number: 999, state: 'open', refreshedMinutesAgo: 7 },
      ],
      20,
    );

    expect(targets).toHaveLength(20);
    expect(targets.slice(0, 2).map((target) => target.number)).toEqual([999, 998]);
    expect(targets.slice(2).every((target) => !target.open && target.unread)).toBe(true);
  });

  test.concurrent('keep one place in five for a merged one without a title, however many are open', async () => {
    const open = Array.from({ length: 40 }, (_, index) => ({
      number: 100 + index,
      state: 'open' as const,
      refreshedMinutesAgo: 6,
    }));

    const targets = await targetsAfter([...mergedBeforeTitles(10), ...open], 20);

    expect(targets.map((target) => target.open)).toEqual([
      ...Array.from({ length: 16 }, () => true),
      ...Array.from({ length: 4 }, () => false),
    ]);
  });
});
