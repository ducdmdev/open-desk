import { notifications } from '@desk/database/schemas/notifications.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { setFixRequired } from '@desk/domain/fix-requirements.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listPendingChecks } from '@desk/domain/release-rollout.ts';
import { moveTicket, setTicketAssignees } from '@desk/domain/tickets.ts';
import {
  addShopTwin,
  adminActor,
  closedAtOf,
  deployIn,
  FROM,
  type From,
  idIn,
  moveTo,
  observed,
  TARGETS,
  ticketIn,
  toldAbout,
  VERSION,
} from '@tests/fixtures/move-world.ts';
import { RELEASE_REPO, type ReleaseHarness, shaOf, withRelease } from '@tests/fixtures/release-harness.ts';
import { addReleasedStatus } from '@tests/fixtures/released-status.ts';
import { insertUser } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Target = keyof typeof TARGETS;

const CLOSED_THERE = (project: string) => `Moved to Closed. No environment of ${project} deploys its fix.`;
const WAITS_THERE = (project: string) => `Moved to Fix merged. Its fix does not run in ${project} yet.`;

const NAME_OF: Record<Target, string> = { SAME: 'same', KIOSK: 'kiosk', BARE: 'bare' };

const EXPECTED: Record<From, Record<Target, string>> = {
  backlog: { SAME: 'backlog', KIOSK: 'backlog', BARE: 'backlog' },
  'in-review': { SAME: 'in-review', KIOSK: 'in-review', BARE: 'in-review' },
  'fix-merged': { SAME: 'fix-merged', KIOSK: 'closed', BARE: 'closed' },
  'ready-on-dev': { SAME: 'fix-merged', KIOSK: 'closed', BARE: 'closed' },
  'ready-on-staging': { SAME: 'fix-merged', KIOSK: 'closed', BARE: 'closed' },
  released: { SAME: 'released', KIOSK: 'released', BARE: 'released' },
  closed: { SAME: 'closed', KIOSK: 'closed', BARE: 'closed' },
  archived: { SAME: 'archived', KIOSK: 'archived', BARE: 'archived' },
};

function commentFor(from: From, to: string, target: Target): string[] {
  if (from === to) return [];
  return [to === 'closed' ? CLOSED_THERE(NAME_OF[target]) : WAITS_THERE(NAME_OF[target])];
}

async function untrack(h: ReleaseHarness, ticketId: string): Promise<void> {
  await h.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, ticketId));
}

describe('a ticket that changes its project stands where it would stand there', () => {
  test.concurrent.each(['SAME', 'KIOSK', 'BARE'] as const)(
    'every status, tracked and not tracked, moved to %s',
    async (target) => {
      await withRelease(async (h) => {
        await h.configure();
        await addReleasedStatus(h);
        await TARGETS[target](h);
        const actor = await adminActor(h);
        const seeded = [];
        for (const [index, from] of FROM.entries()) {
          for (const tracked of [true, false]) {
            const ticket = await ticketIn(h, from, index * 2 + (tracked ? 1 : 2));
            if (!tracked) await untrack(h, ticket.id);
            seeded.push({ from, tracked, ticket, before: await observed(h, ticket.key) });
          }
        }
        h.events.length = 0;

        const rows = [];
        for (const { from, tracked, ticket, before } of seeded) {
          await moveTo(h, ticket.key, target, actor);
          const after = await observed(h, ticket.key);
          const projects = await h.historyOf(ticket.key, 'project');
          rows.push({
            from,
            tracked,
            started: before.status,
            status: after.status,
            comments: after.comments.slice(before.comments.length),
            moves: after.statusMoves.slice(before.statusMoves.length),
            projects: projects.map((change) => `${change.from} > ${change.to} by ${change.actorKind}`),
            events: h.events
              .filter((event) => event.ticketKey === ticket.key)
              .map((event) => `${event.from.key} > ${event.to.key} by ${event.actor.kind}`),
          });
        }

        expect(rows).toEqual(
          seeded.map(({ from, tracked }) => {
            const to = tracked ? EXPECTED[from][target] : from;
            const moved = from === to ? [] : [`${from} > ${to} by system`];
            return {
              from,
              tracked,
              started: from,
              status: to,
              comments: commentFor(from, to, target),
              moves: moved,
              projects: [`DESK > ${target} by user`],
              events: moved,
            };
          }),
        );
      });
    },
  );

  test.concurrent('the ticket closes as of its merge, and people who follow it are told once', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await TARGETS.BARE(h);
      const actor = await adminActor(h);
      const follower = await insertUser(h.auth, { login: 'bob', role: 'member' });
      const merged = h.clock.nowDate().toISOString();
      const ticket = await ticketIn(h, 'ready-on-dev', 1);
      await setTicketAssignees(h.ticketDeps, { key: ticket.key, assignees: ['bob'], actor });
      await h.db.delete(notifications);
      h.clock.advance(3 * 3_600_000);

      const moved = await moveTo(h, ticket.key, 'BARE', actor);

      expect(moved.status.key).toBe('closed');
      expect(await closedAtOf(h, ticket.key)).toBe(merged);
      expect(await toldAbout(h, ticket.id)).toEqual([
        { to: follower, by: actor.userId, kind: 'moved', status: 'Closed' },
      ]);
    });
  });

  test.concurrent('goes to what its recorded deployments in the new project give, and back again', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const twin = await addShopTwin(h);
      const actor = await adminActor(h);
      const ticket = await ticketIn(h, 'ready-on-dev', 1);

      await moveTo(h, ticket.key, 'SAME', actor);
      await deployIn(h, ticket, idIn(twin, 'dev'));
      await deployIn(h, ticket, idIn(twin, 'staging'));
      const there = await h.statusOf(ticket.key);
      await moveTo(h, ticket.key, 'DESK', actor);
      const back = await h.statusOf(ticket.key);
      await moveTo(h, ticket.key, 'SAME', actor);

      expect(there).toBe('ready-on-staging');
      expect(back).toBe('ready-on-dev');
      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
      expect((await h.commentsOf(ticket.key)).slice(-2)).toEqual([
        'Moved to Ready on dev. Its fix runs on Dev in Default.',
        'Moved to Ready on staging. Its fix runs on Dev and Staging in same.',
      ]);
    });
  });

  test.concurrent('a ticket whose closing environment has it already is released there', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await addReleasedStatus(h);
      const twin = await addShopTwin(h);
      const actor = await adminActor(h);
      const ticket = await ticketIn(h, 'fix-merged', 1);
      await moveTo(h, ticket.key, 'SAME', actor);
      for (const environment of ['dev', 'staging', 'production']) await deployIn(h, ticket, idIn(twin, environment));
      await h.db.update(tickets).set({ closedAt: null }).where(eq(tickets.id, ticket.id));
      await moveTicket(h.ticketDeps, { key: ticket.key, to: 'fix-merged', force: true, comment: null, actor });
      await moveTo(h, ticket.key, 'DESK', actor);
      const elsewhere = await h.statusOf(ticket.key);
      const completedBefore = await h.historyOf(ticket.key, 'release_completed');

      await moveTo(h, ticket.key, 'SAME', actor);

      expect(elsewhere).toBe('fix-merged');
      expect(await h.statusOf(ticket.key)).toBe('released');
      expect((await h.historyOf(ticket.key, 'release_completed')).slice(completedBefore.length)).toEqual([
        { from: null, to: { environment: 'production', version: VERSION }, actorKind: 'system', forced: false },
      ]);
      expect((await h.commentsOf(ticket.key)).at(-1)).toBe(
        'Moved to Released. Its fix runs on Dev, Staging, and Production in same.',
      );
    });
  });

  test.concurrent('with other environments it waits, and the release watch takes it further', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const twin = await addShopTwin(h, { environments: ['production'] });
      const actor = await adminActor(h);
      const ticket = await ticketIn(h, 'ready-on-dev', 1);
      const pending = () =>
        listPendingChecks(h.db, SYSTEM_ACCESS, {
          environmentId: idIn(twin, 'production'),
          repo: RELEASE_REPO,
          version: VERSION,
          limit: 10,
          scope: { kind: 'lifecycle' },
        });

      await moveTo(h, ticket.key, 'SAME', actor);
      const waiting = await h.statusOf(ticket.key);
      const checks = await pending();
      await deployIn(h, ticket, idIn(twin, 'production'));

      expect(waiting).toBe('fix-merged');
      expect(checks.map((check) => check.mergeSha)).toEqual([shaOf(1)]);
      expect(await h.statusOf(ticket.key)).toBe('closed');
    });
  });

  test.concurrent('a ticket with no live fix, or only an excluded one, keeps its status', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await TARGETS.BARE(h);
      const actor = await adminActor(h);
      const byHand = await h.ticket({ status: 'fix-merged' });
      const excluded = await h.ticket({
        status: 'fix-merged',
        fixes: [{ prNumber: 5, excludedReason: 'not part of it' }],
      });
      const half = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 6 }, { prNumber: 7 }] });
      await setFixRequired(h.ticketDeps, {
        key: half.key,
        url: `https://github.com/${RELEASE_REPO}/pull/7`,
        required: false,
        reason: 'a cleanup',
        actor,
      });

      for (const ticket of [byHand, excluded, half]) await moveTo(h, ticket.key, 'BARE', actor);

      expect([await h.statusOf(byHand.key), await h.statusOf(excluded.key), await h.statusOf(half.key)]).toEqual([
        'fix-merged',
        'fix-merged',
        'closed',
      ]);
    });
  });
});
