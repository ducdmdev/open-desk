import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { lockRulesExclusive } from '@desk/domain/release-tracking.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { recordFixes } from '@desk/domain/ticket-fixes.ts';
import { hold, LOCK_WAIT, waitingAdvisoryLocks } from '@tests/fixtures/lock-hold.ts';
import { RELEASE_REPO, type ReleaseHarness, shaOf, withRelease } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';

function savingUntrackedDeskRule(h: ReleaseHarness) {
  return hold(h.db, async (tx) => {
    await lockRulesExclusive(tx);
    await tx.insert(releaseTrackingRules).values({
      id: h.auth.ids.generate(),
      position: 1,
      outcome: 'untracked',
      sources: ['desk'],
      createdAt: h.clock.nowDate(),
      createdBy: 'test',
    });
  });
}

describe('a writer of the release lifecycle reads the tracking rules after a rules save in progress', () => {
  test.concurrent(
    'recordFixes waits for the save and then refuses the ticket the saved rule leaves untracked',
    async ({ expect }) => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [] });
        const save = savingUntrackedDeskRule(h);
        await save.ready;

        const recording = recordFixes(h.fixDeps, {
          ticketId: ticket.id,
          repo: RELEASE_REPO,
          fixes: [{ prNumber: 200, mergeSha: shaOf(200), mergedAt: null, source: 'close_commit', backportOfPr: null }],
          actor: SYSTEM_JOB_ACTOR,
        });
        await expect.poll(() => waitingAdvisoryLocks(h.db), LOCK_WAIT).toBe(1);
        expect(await h.db.select().from(ticketFixes).where(eq(ticketFixes.ticketId, ticket.id))).toEqual([]);
        save.release();
        await save.done;

        expect(await recording).toEqual({ status: 'untracked' });
        expect(await h.db.select().from(ticketFixes).where(eq(ticketFixes.ticketId, ticket.id))).toEqual([]);
        expect(await h.historyOf(ticket.key, 'fixes')).toEqual([]);
      });
    },
  );

  test.concurrent(
    'recordDeployment waits for the save and then skips the ticket the saved rule leaves untracked',
    async ({ expect }) => {
      await withRelease(async (h) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 210 }] });
        const save = savingUntrackedDeskRule(h);
        await save.ready;

        const deploying = recordDeployment(
          { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
          {
            ticketId: ticket.id,
            environmentId: h.environmentIds.dev ?? '',
            version: '1.116.0',
            deployedAt: h.clock.nowDate(),
            fixIds: ticket.fixIds,
            mode: 'apply',
          },
        );
        await expect.poll(() => waitingAdvisoryLocks(h.db), LOCK_WAIT).toBe(1);
        save.release();
        await save.done;

        expect(await deploying).toEqual({ status: 'skipped', reason: 'untracked' });
        expect(await h.db.select().from(ticketEnvironmentStates)).toEqual([]);
        expect(await h.statusOf(ticket.key)).toBe('fix-merged');
      });
    },
  );
});
