import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { recordPoll } from '@desk/domain/environment-polling.ts';
import { listBackportCandidates } from '@desk/domain/fix-backports.ts';
import { setFixRequired } from '@desk/domain/fix-requirements.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { judgeRelease } from '@desk/domain/release-regression.ts';
import { listPendingChecks, recordDeployment } from '@desk/domain/release-rollout.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { recordFixes } from '@desk/domain/ticket-fixes.ts';
import { defaultProjectId } from '@tests/fixtures/projects.ts';
import {
  RELEASE_REPO,
  type ReleaseHarness,
  recordedOf,
  type SeededTicket,
  shaOf,
  withRelease,
} from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const DAY_MS = 86_400_000;

async function untrack(h: ReleaseHarness, ticket: SeededTicket): Promise<void> {
  await h.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, ticket.id));
}

function deploy(h: ReleaseHarness, ticket: SeededTicket, environment: string, mode: 'apply' | 'record_only') {
  return recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId: h.environmentIds[environment] ?? '',
      version: '1.116.0',
      deployedAt: h.clock.nowDate(),
      fixIds: ticket.fixIds,
      mode,
    },
  );
}

async function running(h: ReleaseHarness): Promise<void> {
  await h.configure();
  await recordPoll(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    { environmentId: h.environmentIds.dev ?? '', result: { version: '1.115.0', error: null } },
  );
  h.clock.advance(1_000);
}

async function statesOf(h: ReleaseHarness, ticket: SeededTicket) {
  return h.db.select().from(ticketEnvironmentStates).where(eq(ticketEnvironmentStates.ticketId, ticket.id));
}

describe('a ticket the rules leave untracked takes no part in the release lifecycle', () => {
  test.concurrent('its fixes are not recorded', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const kept = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 100 }] });
      const fresh = await h.ticket({ status: 'fix-merged', fixes: [] });
      await untrack(h, kept);
      const input = (ticket: SeededTicket, prNumber: number) => ({
        ticketId: ticket.id,
        repo: RELEASE_REPO,
        fixes: [
          { prNumber, mergeSha: shaOf(prNumber), mergedAt: null, source: 'close_commit' as const, backportOfPr: null },
        ],
        actor: SYSTEM_JOB_ACTOR,
      });

      const refused = await recordFixes(h.fixDeps, input(kept, 101));
      const recorded = recordedOf(await recordFixes(h.fixDeps, input(fresh, 102)));

      expect(refused).toEqual({ status: 'untracked' });
      expect(recorded.added).toHaveLength(1);
      expect(await h.db.select().from(ticketFixes).where(eq(ticketFixes.ticketId, kept.id))).toHaveLength(1);
      expect(await h.historyOf(kept.key, 'fixes')).toHaveLength(1);
    });
  });

  test.concurrent('a deployment is skipped, whether it applies or only records, and writes nothing', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 110 }] });
      await untrack(h, ticket);

      const applied = await deploy(h, ticket, 'dev', 'apply');
      const recordedOnly = await deploy(h, ticket, 'dev', 'record_only');

      expect(applied).toEqual({ status: 'skipped', reason: 'untracked' });
      expect(recordedOnly).toEqual({ status: 'skipped', reason: 'untracked' });
      expect(await statesOf(h, ticket)).toEqual([]);
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');
      expect(await h.commentsOf(ticket.key)).toEqual([]);
    });
  });

  test.concurrent('a fix requirement change does not advance it', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 120 }, { prNumber: 121 }] });
      const [first = ''] = ticket.fixIds;
      expect(await deploy(h, ticket, 'dev', 'apply')).toMatchObject({ status: 'recorded' });
      expect(await deploy(h, { ...ticket, fixIds: [first] }, 'staging', 'apply')).toMatchObject({ status: 'recorded' });
      expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
      await untrack(h, ticket);

      const result = await setFixRequired(h.ticketDeps, {
        key: ticket.key,
        url: `https://github.com/${RELEASE_REPO}/pull/121`,
        required: false,
        reason: 'only mentions the issue',
        actor: SYSTEM_JOB_ACTOR,
      });

      expect(result).toMatchObject({ status: 'updated', advance: { completed: [], movedTo: null } });
      expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
    });
  });

  test.concurrent('a regression is not judged, even with the coverage it kept', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { graceMs: 60_000 } });
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 130 }] });
      expect(await deploy(h, ticket, 'dev', 'apply')).toMatchObject({ status: 'recorded', newlyFixed: true });
      h.clock.advance(DAY_MS);
      const projectId = await defaultProjectId(h.db);
      const input = { ticketId: ticket.id, projectId, environment: 'dev', occurredAt: h.clock.nowDate() };
      const tracked = await judgeRelease({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, input);
      await untrack(h, ticket);

      const untracked = await judgeRelease({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, input);

      expect(tracked).toMatchObject({ kind: 'regression', prNumber: 130 });
      expect(untracked).toEqual({ kind: 'not_applicable' });
    });
  });
});

describe('the lists the watchers work through leave untracked tickets out before they count', () => {
  test.concurrent('pending version checks and backport candidates', async () => {
    await withRelease(async (h) => {
      await running(h);
      const hidden = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 140 }] });
      const shown = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 141 }] });
      await untrack(h, hidden);

      const pending = await listPendingChecks(h.db, SYSTEM_ACCESS, {
        environmentId: h.environmentIds.dev ?? '',
        repo: RELEASE_REPO,
        version: '1.116.0',
        limit: 1,
        scope: { kind: 'lifecycle' },
      });
      const backports = await listBackportCandidates(h.db, SYSTEM_ACCESS, {
        checkedBefore: h.clock.nowDate(),
        limit: 1,
      });

      expect(pending.map((check) => check.ticketId)).toEqual([shown.id]);
      expect(backports.map((candidate) => candidate.ticketId)).toEqual([shown.id]);
    });
  });
});
