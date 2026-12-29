import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { setFixRequired } from '@desk/domain/fix-requirements.ts';
import { linkPull } from '@desk/domain/pr-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listPendingChecks, recordDeployment } from '@desk/domain/release-rollout.ts';
import { SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { liveFixes, recordFixes } from '@desk/domain/ticket-fixes.ts';
import { lifecycleSummaries, ticketLifecycle } from '@desk/domain/ticket-lifecycle.ts';
import { createTicket, moveTicket, updateFields } from '@desk/domain/tickets.ts';
import { loadWorkContext } from '@desk/domain/work-context.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import {
  RELEASE_REPO,
  type ReleaseHarness,
  recordedOf,
  type SeededTicket,
  shaOf,
  withRelease,
} from '@tests/fixtures/release-harness.ts';
import { addReleasedStatus } from '@tests/fixtures/released-status.ts';
import { addKiosk, idOf, KIOSK_REPO } from '@tests/fixtures/two-projects.ts';
import { insertUser } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SEEDED_AT = '2026-11-25T06:00:00.000Z';
const SEEN_AGAIN_AT = '2026-11-25T09:00:00.000Z';
const VERSION = '1.1.0';

function deploy(
  h: ReleaseHarness,
  ticket: Pick<SeededTicket, 'id' | 'fixIds'>,
  environmentId: string,
  mode: 'apply' | 'record_only' = 'apply',
  fixIds: readonly string[] = ticket.fixIds,
) {
  return recordDeployment(
    { ...h.fixDeps, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId,
      version: VERSION,
      deployedAt: h.clock.nowDate(),
      fixIds,
      mode,
    },
  );
}

function merge(h: ReleaseHarness, key: string, repo: string, number: number) {
  return linkPull(h.ticketDeps, {
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    state: 'merged',
    headSha: 'a'.repeat(40),
    targets: [],
    ticketRefs: [{ key, fixing: true }],
    merge: { mergeSha: shaOf(number), mergedAt: h.clock.nowDate() },
  });
}

async function pendingTickets(h: ReleaseHarness, environmentId: string, repo: string): Promise<string[]> {
  const checks = await listPendingChecks(h.db, SYSTEM_ACCESS, {
    environmentId,
    repo,
    version: VERSION,
    limit: 50,
    scope: { kind: 'lifecycle' },
  });
  return checks.map((check) => check.ticketId);
}

async function filedTickets(h: ReleaseHarness): Promise<{ id: string; key: string; project: string }[]> {
  return h.db
    .select({ id: tickets.id, key: tickets.key, project: projects.key })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .orderBy(asc(tickets.id));
}

async function admin(h: ReleaseHarness): Promise<TicketActor> {
  const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
  return { kind: 'user', userId, via: 'api', canForce: true };
}

async function shownOf(h: ReleaseHarness, ticketId: string) {
  const lifecycle = await ticketLifecycle(h.ticketDeps, ticketId);
  return lifecycle.environments.map((environment) => ({
    key: environment.key,
    fixed: environment.fixed?.version ?? null,
    coverage: environment.coverage,
  }));
}

describe('two projects with the same environment names and the same statuses', () => {
  test.concurrent('a deployment in one project moves only the tickets of that project', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const kiosk = await addKiosk(h);
      const shop = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 11 }] });
      const other = await kiosk.ticket({ status: 'fix-merged', fixes: [{ prNumber: 11 }] });
      const stray = await kiosk.ticket({ status: 'fix-merged', fixes: [{ prNumber: 12, repo: RELEASE_REPO }] });
      const shopDev = idOf(h.environmentIds, 'dev');
      const kioskDev = idOf(kiosk.environmentIds, 'dev');
      const pending = [await pendingTickets(h, shopDev, RELEASE_REPO), await pendingTickets(h, kioskDev, KIOSK_REPO)];

      const refused = await deploy(h, stray, shopDev);
      const inShop = await deploy(h, shop, shopDev);
      const afterShop = [await h.statusOf(shop.key), await h.statusOf(other.key), await h.statusOf(stray.key)];
      const inKiosk = await deploy(h, other, kioskDev);

      expect(pending).toEqual([[shop.id], [other.id]]);
      expect(refused).toEqual({ status: 'skipped', reason: 'environment_unknown' });
      expect(inShop).toMatchObject({ status: 'recorded', movedTo: 'ready-on-dev' });
      expect(afterShop).toEqual(['ready-on-dev', 'fix-merged', 'fix-merged']);
      expect(inKiosk).toMatchObject({ status: 'recorded', movedTo: 'ready-on-dev' });
    });
  });

  test.concurrent('a regression on the production of one project reopens only its own ticket', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const kiosk = await addKiosk(h);
      await h.addErrorSource('production-source', { environmentTag: 'production' });
      await h.addErrorSource('kiosk-source', { environmentTag: 'production', project: 'KIOSK' });
      await h.occurrence('production-source', SEEDED_AT, 'shop-first');
      await h.occurrence('kiosk-source', SEEDED_AT, 'kiosk-first', { service: 'kiosk' });
      const filed = await filedTickets(h);
      const [shop, other] = filed;
      if (shop === undefined || other === undefined) throw new Error('two tickets are expected');
      const shopTicket = await h.adopt(shop.key, { status: 'closed', fixes: [{ prNumber: 21 }] });
      const kioskTicket = await h.adopt(other.key, { status: 'closed', fixes: [{ prNumber: 22, repo: KIOSK_REPO }] });
      await deploy(h, shopTicket, idOf(h.environmentIds, 'production'), 'record_only');
      await deploy(h, kioskTicket, idOf(kiosk.environmentIds, 'production'), 'record_only');

      await h.occurrence('production-source', SEEN_AGAIN_AT, 'shop-again');
      const afterShop = [await h.statusOf(shop.key), await h.statusOf(other.key)];
      await h.occurrence('kiosk-source', SEEN_AGAIN_AT, 'kiosk-again', { service: 'kiosk' });
      const afterKiosk = [await h.statusOf(shop.key), await h.statusOf(other.key)];

      expect(filed.map((ticket) => ticket.project)).toEqual(['DESK', 'KIOSK']);
      expect(afterShop).toEqual(['backlog', 'closed']);
      expect(afterKiosk).toEqual(['backlog', 'backlog']);
    });
  });

  test.concurrent('release evidence and the work context come from the project of the ticket', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await addReleasedStatus(h);
      const kiosk = await addKiosk(h);
      const ticket = await kiosk.ticket({ status: 'fix-merged', fixes: [{ prNumber: 23 }] });
      const release = () =>
        moveTicket(h.ticketDeps, {
          key: ticket.key,
          to: 'released',
          force: true,
          comment: null,
          actor: SYSTEM_JOB_ACTOR,
        });

      const without = await release();
      const elsewhere = await deploy(h, ticket, idOf(h.environmentIds, 'production'), 'record_only');
      const stillWithout = await release();
      await deploy(h, ticket, idOf(kiosk.environmentIds, 'production'), 'record_only');
      const work = await loadWorkContext(h.ticketDeps, { key: ticket.key });
      const released = await release();

      expect(without).toEqual({ status: 'release_evidence_missing' });
      expect(elsewhere).toEqual({ status: 'skipped', reason: 'environment_unknown' });
      expect(stillWithout).toEqual({ status: 'release_evidence_missing' });
      expect(released).toMatchObject({ status: 'moved' });
      if (work.status !== 'ok') throw new Error(work.status);
      expect(work.context.release.environments.map((environment) => [environment.key, environment.repo])).toEqual([
        ['dev', KIOSK_REPO],
        ['staging', KIOSK_REPO],
        ['production', KIOSK_REPO],
      ]);
    });
  });
});

describe('what a project runs decides where a merged fix goes', () => {
  test.concurrent(
    'with production only, the ticket waits as Fix merged and closes when production has it',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        const kiosk = await addKiosk(h, { environments: ['production'] });
        const ticket = await kiosk.ticket({ status: 'in-progress' });

        await merge(h, ticket.key, KIOSK_REPO, 41);
        const merged = await h.statusOf(ticket.key);
        const fixIds = (await liveFixes(h.db, ticket.id)).map((fix) => fix.id);
        await deploy(h, ticket, idOf(kiosk.environmentIds, 'production'), 'apply', fixIds);

        expect(merged).toBe('fix-merged');
        expect(await h.statusOf(ticket.key)).toBe('closed');
      });
    },
  );

  test.concurrent(
    'without environments a merged fix closes the ticket, even in a repository another project deploys',
    async () => {
      await withRelease(async (h) => {
        await h.configure();
        await insertProjects(h.ticketDeps, [{ key: 'BARE', name: 'bare', isDefault: false, repos: ['acme/bare'] }]);
        const created = await createTicket(h.ticketDeps, {
          source: 'desk',
          fields: { title: 'Nothing is deployed' },
          actor: SYSTEM_JOB_ACTOR,
          project: { key: 'BARE' },
        });
        if (created.status !== 'created') throw new Error(created.status);
        const deployed = await h.ticket({ status: 'in-progress' });

        await merge(h, created.ticket.key, RELEASE_REPO, 51);
        await merge(h, deployed.key, RELEASE_REPO, 52);

        expect(await h.statusOf(created.ticket.key)).toBe('closed');
        expect(await h.statusOf(deployed.key)).toBe('fix-merged');
        expect((await ticketLifecycle(h.ticketDeps, created.ticket.id)).environments).toEqual([]);
      });
    },
  );

  test.concurrent('two environments on one status move the ticket there once', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { statusKey: 'ready-on-dev' } });
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 61 }] });

      const inDev = await deploy(h, ticket, idOf(h.environmentIds, 'dev'));
      const inStaging = await deploy(h, ticket, idOf(h.environmentIds, 'staging'));
      const waiting = await h.statusOf(ticket.key);
      const moves = await h.historyOf(ticket.key, 'status');
      const inProduction = await deploy(h, ticket, idOf(h.environmentIds, 'production'));

      expect(inDev).toMatchObject({ movedTo: 'ready-on-dev' });
      expect(inStaging).toMatchObject({ movedTo: null, newlyFixed: true, commented: true });
      expect(waiting).toBe('ready-on-dev');
      expect(moves.map((move) => move.to)).toEqual(['fix-merged', 'ready-on-dev']);
      expect(inProduction).toMatchObject({ movedTo: 'closed' });
    });
  });

  test.concurrent('an environment without a status records the fix and leaves the ticket where it is', async () => {
    await withRelease(async (h) => {
      await h.configure({ dev: { statusKey: null } });
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 62 }] });

      const inDev = await deploy(h, ticket, idOf(h.environmentIds, 'dev'));
      const waiting = await h.statusOf(ticket.key);
      const inStaging = await deploy(h, ticket, idOf(h.environmentIds, 'staging'));

      expect(inDev).toMatchObject({ statesRecorded: 1, newlyFixed: true, movedTo: null, commented: true });
      expect(waiting).toBe('fix-merged');
      expect((await shownOf(h, ticket.id)).map((environment) => [environment.key, environment.fixed])).toEqual([
        ['dev', VERSION],
        ['staging', VERSION],
        ['production', null],
      ]);
      expect(inStaging).toMatchObject({ movedTo: 'ready-on-staging' });
    });
  });
});

describe('a ticket that moves to another project in the middle of its rollout', () => {
  test.concurrent('waits as Fix merged and follows the new project from then on', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const kiosk = await addKiosk(h);
      const actor = await admin(h);
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 31 }] });
      await deploy(h, ticket, idOf(h.environmentIds, 'dev'));
      const inShopDev = await h.statusOf(ticket.key);
      const added = recordedOf(
        await recordFixes(h.fixDeps, {
          ticketId: ticket.id,
          repo: KIOSK_REPO,
          fixes: [
            { prNumber: 32, mergeSha: shaOf(32), mergedAt: h.clock.nowDate(), source: 'pr_link', backportOfPr: null },
          ],
          actor: SYSTEM_JOB_ACTOR,
        }),
      ).added.map((fix) => fix.id);
      const before = await shownOf(h, ticket.id);
      const summaryBefore = (await lifecycleSummaries(h.ticketDeps, [ticket.id])).get(ticket.id);

      const moved = await updateFields(h.ticketDeps, { key: ticket.key, patch: { project: 'KIOSK' }, actor });
      const status = await h.statusOf(ticket.key);
      const after = await shownOf(h, ticket.id);
      const summaryAfter = (await lifecycleSummaries(h.ticketDeps, [ticket.id])).get(ticket.id);
      const oldDeployment = await deploy(h, ticket, idOf(h.environmentIds, 'staging'));
      const oldPending = await pendingTickets(h, idOf(h.environmentIds, 'staging'), RELEASE_REPO);

      expect(before).toEqual([
        { key: 'dev', fixed: null, coverage: { covered: 1, total: 2 } },
        { key: 'staging', fixed: null, coverage: { covered: 0, total: 2 } },
        { key: 'production', fixed: null, coverage: { covered: 0, total: 2 } },
      ]);
      expect(summaryBefore?.environments.map((environment) => environment.fixed)).toEqual([false, false, false]);
      expect(inShopDev).toBe('ready-on-dev');
      expect(moved.status).toBe('updated');
      expect(status).toBe('fix-merged');
      expect(after).toEqual([
        { key: 'dev', fixed: null, coverage: { covered: 0, total: 2 } },
        { key: 'staging', fixed: null, coverage: { covered: 0, total: 2 } },
        { key: 'production', fixed: null, coverage: { covered: 0, total: 2 } },
      ]);
      expect(summaryAfter?.environments.map((environment) => environment.fixed)).toEqual([false, false, false]);
      expect(oldDeployment).toEqual({ status: 'skipped', reason: 'environment_unknown' });
      expect(oldPending).toEqual([]);
      expect(await h.historyOf(ticket.key, 'environment_state')).toEqual([
        expect.objectContaining({ to: expect.objectContaining({ environment: 'dev', version: VERSION }) }),
      ]);

      const excluded = await setFixRequired(h.ticketDeps, {
        key: ticket.key,
        url: `https://github.com/${RELEASE_REPO}/pull/31`,
        required: false,
        reason: 'the kiosk does not run the shop',
        actor,
      });
      const inKioskDev = await deploy(h, ticket, idOf(kiosk.environmentIds, 'dev'), 'apply', added);
      const inKioskStaging = await deploy(h, ticket, idOf(kiosk.environmentIds, 'staging'), 'apply', added);

      expect(excluded.status).toBe('updated');
      expect(inKioskDev).toMatchObject({ newlyFixed: true, movedTo: 'ready-on-dev' });
      expect(inKioskStaging).toMatchObject({ newlyFixed: true, movedTo: 'ready-on-staging' });
    });
  });
});
