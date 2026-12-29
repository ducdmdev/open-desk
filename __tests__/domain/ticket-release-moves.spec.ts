import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { GITHUB_MIRROR_ACTOR, SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { moveTicket } from '@desk/domain/tickets.ts';
import { loadWorkflow, replaceStatuses, type StatusInput } from '@desk/domain/workflow.ts';
import { type ReleaseHarness, type SeededTicket, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const RELEASED_STATUS: StatusInput = {
  key: 'released',
  name: 'Released',
  category: 'done',
  color: '#0f766e',
  isInitial: false,
  isTerminal: true,
  lifecycleRole: 'released',
  boardVisibility: 'archive',
};

const AGENT_ACTOR: TicketActor = { kind: 'agent', userId: null, via: 'job', canForce: true };

type People = { admin: TicketActor; member: TicketActor };

async function people(h: ReleaseHarness): Promise<People> {
  const adminId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
  const memberId = await insertUser(h.auth, { login: 'bob', role: 'member' });
  return {
    admin: { kind: 'user', userId: adminId, via: 'api', canForce: true },
    member: { kind: 'user', userId: memberId, via: 'ui', canForce: false },
  };
}

async function excludeLabel(h: ReleaseHarness, label: string): Promise<void> {
  await h.db.insert(releaseTrackingRules).values({
    id: h.auth.ids.generate(),
    position: 1,
    outcome: 'untracked',
    labels: [label],
    createdAt: h.clock.nowDate(),
    createdBy: 'test',
  });
}

async function labelled(h: ReleaseHarness, ticket: SeededTicket, label: string): Promise<void> {
  await h.db
    .update(tickets)
    .set({ labels: [label] })
    .where(eq(tickets.id, ticket.id));
}

function move(h: ReleaseHarness, key: string, to: string, actor: TicketActor, force = true) {
  return moveTicket(h.ticketDeps, { key, to, force, comment: null, actor });
}

async function overrideOf(h: ReleaseHarness, ticket: SeededTicket): Promise<string | undefined> {
  const [row] = await h.db.select({ value: tickets.releaseTracking }).from(tickets).where(eq(tickets.id, ticket.id));
  return row?.value;
}

describe('a person moving an untracked ticket into the release lifecycle', () => {
  test.concurrent('succeeds, turns the override to tracked and says who and why', async () => {
    await withRelease(async (h) => {
      const { member } = await people(h);
      const ticket = await h.ticket({ status: 'in-review' });
      await labelled(h, ticket, 'no-release');
      await excludeLabel(h, 'no-release');

      const moved = await move(h, ticket.key, 'fix-merged', member, false);

      expect(moved).toMatchObject({ status: 'moved', forced: false });
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');
      expect(await overrideOf(h, ticket)).toBe('tracked');
      const history = await h.historyOf(ticket.key, 'releaseTracking');
      expect(history).toEqual([{ from: 'auto', to: 'tracked', actorKind: 'user', forced: false }]);
      expect(await h.commentsOf(ticket.key)).toEqual(['Moved to Fix merged, so its release is followed.']);
      expect(moved.status === 'moved' && moved.ticket.releaseTracked).toEqual({
        tracked: true,
        by: 'override',
        rulePosition: null,
        ruleSummary: null,
        note: null,
      });
      expect(moved.status === 'moved' && moved.ticket.releaseTrackingBy?.handle).toBe('bob');
    });
  });

  test.concurrent(
    'records an untracked override as the value it replaces, also for a forced move into a Deployed status',
    async () => {
      await withRelease(async (h) => {
        const { admin } = await people(h);
        const ticket = await h.ticket({ status: 'in-progress' });
        await h.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, ticket.id));

        const moved = await move(h, ticket.key, 'ready-on-dev', admin);

        expect(moved).toMatchObject({ status: 'moved', forced: true });
        expect(await overrideOf(h, ticket)).toBe('tracked');
        expect((await h.historyOf(ticket.key, 'releaseTracking')).map((entry) => [entry.from, entry.to])).toEqual([
          ['untracked', 'tracked'],
        ]);
      });
    },
  );

  test.concurrent('a system, GitHub or agent move is refused and changes nothing', async () => {
    await withRelease(async (h) => {
      const ticket = await h.ticket({ status: 'in-progress' });
      await labelled(h, ticket, 'no-release');
      await excludeLabel(h, 'no-release');

      const results = [];
      for (const actor of [SYSTEM_JOB_ACTOR, GITHUB_MIRROR_ACTOR, AGENT_ACTOR]) {
        results.push(await move(h, ticket.key, 'fix-merged', actor));
      }

      expect(results).toEqual([
        { status: 'not_release_tracked' },
        { status: 'not_release_tracked' },
        { status: 'not_release_tracked' },
      ]);
      expect(await h.statusOf(ticket.key)).toBe('in-progress');
      expect(await overrideOf(h, ticket)).toBe('auto');
      expect(await h.historyOf(ticket.key, 'releaseTracking')).toEqual([]);
    });
  });

  test.concurrent(
    'does not touch moves outside Fix merged and Deployed, and never an already tracked ticket',
    async () => {
      await withRelease(async (h) => {
        const { admin } = await people(h);
        const untracked = await h.ticket({ status: 'backlog' });
        const tracked = await h.ticket({ status: 'in-progress' });
        await labelled(h, untracked, 'no-release');
        await excludeLabel(h, 'no-release');

        const inReview = await move(h, untracked.key, 'in-review', SYSTEM_JOB_ACTOR);
        const back = await move(h, untracked.key, 'in-progress', GITHUB_MIRROR_ACTOR);
        const trackedMove = await move(h, tracked.key, 'fix-merged', SYSTEM_JOB_ACTOR);
        const trackedByPerson = await move(h, tracked.key, 'ready-on-dev', admin);

        expect([inReview.status, back.status, trackedMove.status, trackedByPerson.status]).toEqual([
          'moved',
          'moved',
          'moved',
          'moved',
        ]);
        expect(await overrideOf(h, untracked)).toBe('auto');
        expect(await overrideOf(h, tracked)).toBe('auto');
        expect(await h.historyOf(tracked.key, 'releaseTracking')).toEqual([]);
      });
    },
  );
});

describe('a move into the Released status', () => {
  async function withReleasedStatus(h: ReleaseHarness, admin: TicketActor): Promise<void> {
    const workflow = await loadWorkflow(h.db);
    const statuses = workflow.statuses.map(
      ({ key, name, category, color, isInitial, isTerminal, lifecycleRole, boardVisibility }) => ({
        key,
        name,
        category,
        color,
        isInitial,
        isTerminal,
        lifecycleRole,
        boardVisibility,
      }),
    );
    const saved = await replaceStatuses(h.ticketDeps, { statuses: [...statuses, RELEASED_STATUS], actor: admin });
    if (saved.status !== 'ok') throw new Error(saved.status);
  }

  async function record(h: ReleaseHarness, ticket: SeededTicket, environment: string, fixIds = ticket.fixIds) {
    const outcome = await recordDeployment(
      { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
      {
        ticketId: ticket.id,
        environmentId: h.environmentIds[environment] ?? '',
        version: '1.130.0',
        deployedAt: h.clock.nowDate(),
        fixIds,
        mode: 'record_only',
      },
    );
    if (outcome.status !== 'recorded') throw new Error(outcome.reason);
  }

  test.concurrent(
    'is refused, force included and for every actor, until the closing environment holds every required fix',
    async () => {
      await withRelease(async (h) => {
        const { admin } = await people(h);
        await h.configure();
        await withReleasedStatus(h, admin);
        const ticket = await h.ticket({
          status: 'fix-merged',
          fixes: [{ prNumber: 201 }, { prNumber: 202 }],
        });
        const [first = '', second = ''] = ticket.fixIds;

        const noEvidence = await move(h, ticket.key, 'released', admin);
        const bySystem = await move(h, ticket.key, 'released', SYSTEM_JOB_ACTOR);
        await record(h, ticket, 'dev');
        const devOnly = await move(h, ticket.key, 'released', admin);
        await record(h, ticket, 'production', [first]);
        const oneFix = await move(h, ticket.key, 'released', admin);
        await record(h, ticket, 'production', [second]);
        const complete = await move(h, ticket.key, 'released', admin);

        expect([noEvidence, bySystem, devOnly, oneFix]).toEqual([
          { status: 'release_evidence_missing' },
          { status: 'release_evidence_missing' },
          { status: 'release_evidence_missing' },
          { status: 'release_evidence_missing' },
        ]);
        expect(complete).toMatchObject({ status: 'moved' });
        expect(await h.statusOf(ticket.key)).toBe('released');
      });
    },
  );

  test.concurrent('needs a ticket with fixes and an enabled closing environment', async () => {
    await withRelease(async (h) => {
      const { admin } = await people(h);
      await h.configure();
      await withReleasedStatus(h, admin);
      const fixless = await h.ticket({ status: 'fix-merged' });
      const fixed = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
      await record(h, fixed, 'production');

      const withoutFixes = await move(h, fixless.key, 'released', admin);
      await h.configure({ dev: { enabled: false }, staging: { enabled: false }, production: { enabled: false } });
      const closingDisabled = await move(h, fixed.key, 'released', admin);
      await h.configure();
      const enabled = await move(h, fixed.key, 'released', admin);

      expect(withoutFixes).toEqual({ status: 'release_evidence_missing' });
      expect(closingDisabled).toEqual({ status: 'release_evidence_missing' });
      expect(enabled.status).toBe('moved');
    });
  });

  test.concurrent('does not apply to a plain done status', async () => {
    await withRelease(async (h) => {
      const { admin } = await people(h);
      await h.configure();
      await withReleasedStatus(h, admin);
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 204 }] });

      const closed = await move(h, ticket.key, 'closed', admin, false);

      expect(closed.status).toBe('moved');
      expect(await h.statusOf(ticket.key)).toBe('closed');
    });
  });
});
