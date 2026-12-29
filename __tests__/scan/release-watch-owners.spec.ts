import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import {
  createBackportFinder,
  createContainmentCheck,
  createLinkedPullClassifier,
} from '@desk/github/fix-containment.ts';
import { createReleaseWatch } from '@desk/scan/release-watch.ts';
import { inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import type { FakeGithubApi, FakeGithubRepo } from '@tests/fixtures/fake-github-api.ts';
import { createFakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import {
  DEV_URL,
  type FakeVersions,
  fakeVersions,
  type ReleaseHarness,
  type SeededTicket,
  STAGING_URL,
  type TicketSeed,
  withRelease,
} from '@tests/fixtures/release-harness.ts';
import { appTransports } from '@tests/github/harness.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const PORTAL = 'umbrella/portal';
const PORTAL_DEV_URL = 'https://portal-dev.example.test/api/config';
const SHOP_REPO = { owner: 'acme', name: 'shop' };
const HOUR_MS = 3_600_000;

type Owners = {
  fake: FakeGithubApi;
  portal: FakeGithubRepo;
  transports: ReturnType<typeof appTransports>;
  portalTicket(seed: TicketSeed): Promise<SeededTicket>;
  linkMerged(ticket: SeededTicket, repo: string, number: number): Promise<void>;
  tick(): ReturnType<ReturnType<typeof createReleaseWatch>['tick']>;
};

type Break = {
  name: string;
  stoppedBy: 'http_error' | 'rate_limited';
  state: 'app_not_installed' | 'rate_limited';
  apply(fake: FakeGithubApi): void;
};

const BREAKS: Break[] = [
  {
    name: 'the app is removed from one owner',
    stoppedBy: 'http_error',
    state: 'app_not_installed',
    apply: (fake) => fake.uninstall('acme'),
  },
  {
    name: 'one owner is rate limited',
    stoppedBy: 'rate_limited',
    state: 'rate_limited',
    apply: (fake) => fake.rateLimitOwner('acme', 600),
  },
];

function watchOf(
  h: ReleaseHarness,
  transports: ReturnType<typeof appTransports>,
  versions: FakeVersions,
  maxComparesPerTick = 50,
) {
  return createReleaseWatch(
    {
      db: h.db,
      clock: h.clock,
      ids: h.auth.ids,
      log: silentLog,
      timer: { after: () => () => undefined },
      events: createTicketEvents({ onListenerError: () => undefined }),
      versions,
      containment: createContainmentCheck({ db: h.db, clock: h.clock, ids: h.auth.ids, transports }),
      backports: createBackportFinder({ transports, clock: h.clock }),
      linkedPulls: createLinkedPullClassifier({ transports, clock: h.clock }),
      repos: { paused: transports.paused },
    },
    {
      intervalMs: 60_000,
      maxComparesPerTick,
      maxBackportChecksPerTick: 5,
      maxLinkedReadsPerTick: 10,
      backportRecheckMs: HOUR_MS,
    },
  );
}

async function twoOwners(h: ReleaseHarness): Promise<Owners> {
  await insertProjects(h.ticketDeps, [{ key: 'UMB', name: 'portal', isDefault: false, repos: [PORTAL] }]);
  const shop = await h.configure();
  const saved = await saveEnvironments(
    { ...h.fixDeps, access: SYSTEM_ACCESS },
    shop.map((view) => ({
      ...inputOf(view),
      versionUrl: view.key === 'dev' ? PORTAL_DEV_URL : `https://portal-${view.key}.example.test/api/config`,
      repo: PORTAL,
    })),
    { project: 'UMB' },
  );
  if (saved.status !== 'ok') throw new Error(`portal environments: ${saved.status}`);
  const fake = createFakeGithubApi(h.clock);
  const portal = fake.addRepo(PORTAL);
  const transports = appTransports(fake, h.clock);
  const versions = fakeVersions();
  versions.set(DEV_URL, '1.116.0');
  versions.set(PORTAL_DEV_URL, '1.116.0');
  const watch = watchOf(h, transports, versions);
  return {
    fake,
    portal,
    transports,
    tick: watch.tick,
    portalTicket: async (seed) => {
      const created = await createTicket(h.ticketDeps, {
        source: 'desk',
        fields: { title: 'Portal ticket' },
        actor: SYSTEM_JOB_ACTOR,
        project: { key: 'UMB' },
      });
      if (created.status !== 'created') throw new Error(`ticket: ${created.status}`);
      return h.adopt(created.ticket.key, {
        ...seed,
        fixes: (seed.fixes ?? []).map((fix) => ({ repo: PORTAL, ...fix })),
      });
    },
    linkMerged: async (ticket, repo, number) => {
      await h.db.insert(ticketLinks).values({
        id: h.auth.ids.generate(),
        ticketId: ticket.id,
        kind: 'pr',
        url: `https://github.com/${repo}/pull/${number}`,
        number,
        state: 'merged',
        createdAt: h.clock.nowDate(),
        createdBy: 'github',
      });
    },
  };
}

async function fixesOf(h: ReleaseHarness, ticket: SeededTicket) {
  return h.db
    .select({ prNumber: ticketFixes.prNumber, source: ticketFixes.source })
    .from(ticketFixes)
    .where(eq(ticketFixes.ticketId, ticket.id))
    .orderBy(asc(ticketFixes.prNumber));
}

async function fixedTickets(h: ReleaseHarness, owners: Owners) {
  const shopPull = owners.fake.seedPull({ title: 'fix the shop', files: [] });
  const portalPull = owners.portal.seedPull({ title: 'fix the portal', files: [] });
  const fixOf = (pull: typeof shopPull): TicketSeed => ({
    status: 'fix-merged',
    fixes: [{ prNumber: pull.number, mergeSha: pull.mergeCommitSha }],
  });
  return {
    shopPull,
    portalPull,
    shop: await h.ticket(fixOf(shopPull)),
    portal: await owners.portalTicket(fixOf(portalPull)),
  };
}

describe('release watch over two owners', () => {
  test.concurrent.each(BREAKS)('containment moves the ticket of the other owner when $name', async (broken) => {
    await withRelease(async (h) => {
      const owners = await twoOwners(h);
      const seeded = await fixedTickets(h, owners);
      owners.fake.setTag('v1.116.0', { contains: [seeded.shopPull.mergeCommitSha ?? ''] });
      owners.portal.setTag('v1.116.0', { contains: [seeded.portalPull.mergeCommitSha ?? ''] });
      broken.apply(owners.fake);

      const report = await owners.tick();

      expect(report).toMatchObject({ status: 'ran', statesRecorded: 1, moved: 1, stoppedBy: broken.stoppedBy });
      expect(await h.statusOf(seeded.portal.key)).toBe('ready-on-dev');
      expect(await h.statusOf(seeded.shop.key)).toBe('fix-merged');
      expect(owners.transports.statusOf(SHOP_REPO).state).toBe(broken.state);
      expect(owners.fake.foreignTokenCalls).toEqual([]);
    });
  });

  test.concurrent.each(BREAKS)('the backport search of the other owner goes on when $name', async (broken) => {
    await withRelease(async (h) => {
      const owners = await twoOwners(h);
      const seeded = await fixedTickets(h, owners);
      const backportOf = (number: number) => ({
        title: 'backport',
        files: [],
        body: `Backport of #${number} (url) to release/1.115.x`,
      });
      const shopBackport = owners.fake.seedPull(backportOf(seeded.shopPull.number));
      const portalBackport = owners.portal.seedPull(backportOf(seeded.portalPull.number));
      h.clock.advance(HOUR_MS + 1);
      broken.apply(owners.fake);

      const report = await owners.tick();

      expect(report).toMatchObject({ status: 'ran', backportsRecorded: 1, backportStoppedBy: broken.stoppedBy });
      expect(await fixesOf(h, seeded.portal)).toContainEqual({ prNumber: portalBackport.number, source: 'backport' });
      expect(await fixesOf(h, seeded.shop)).not.toContainEqual({ prNumber: shopBackport.number, source: 'backport' });
      expect(owners.fake.foreignTokenCalls).toEqual([]);
    });
  });

  test.concurrent.each(BREAKS)('the linked pull requests of the other owner are read when $name', async (broken) => {
    await withRelease(async (h) => {
      const owners = await twoOwners(h);
      const seeded = await fixedTickets(h, owners);
      const shopSecond = owners.fake.seedPull({ title: 'second shop fix', files: [] });
      const portalSecond = owners.portal.seedPull({ title: 'second portal fix', files: [] });
      await owners.linkMerged(seeded.shop, 'acme/shop', shopSecond.number);
      await owners.linkMerged(seeded.portal, PORTAL, portalSecond.number);
      broken.apply(owners.fake);

      const report = await owners.tick();

      expect(report).toMatchObject({ status: 'ran', linkedRecorded: 1, linkedStoppedBy: broken.stoppedBy });
      expect(await fixesOf(h, seeded.portal)).toContainEqual({ prNumber: portalSecond.number, source: 'pr_link' });
      expect(await fixesOf(h, seeded.shop)).not.toContainEqual({ prNumber: shopSecond.number, source: 'pr_link' });
      expect(owners.fake.foreignTokenCalls).toEqual([]);
    });
  });

  test.concurrent('a backlog in one repository leaves comparisons for another of the same project', async () => {
    await withRelease(async (h) => {
      await h.configure({ staging: { repo: PORTAL } });
      const fake = createFakeGithubApi(h.clock);
      const portal = fake.addRepo(PORTAL);
      const versions = fakeVersions();
      versions.set(DEV_URL, '1.116.0');
      versions.set(STAGING_URL, '1.116.0');
      const watch = watchOf(h, appTransports(fake, h.clock), versions, 2);
      const waiting = [1, 2, 3, 4].map((number) => fake.seedPull({ title: `shop fix ${number}`, files: [] }));
      for (const pull of waiting) {
        await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: pull.number, mergeSha: pull.mergeCommitSha }] });
      }
      const released = portal.seedPull({ title: 'portal fix', files: [] });
      await h.ticket({
        status: 'fix-merged',
        fixes: [{ repo: PORTAL, prNumber: released.number, mergeSha: released.mergeCommitSha }],
      });
      fake.setTag('v1.116.0', { contains: [] });
      portal.setTag('v1.116.0', { contains: [released.mergeCommitSha ?? ''] });

      const report = await watch.tick();

      expect(report).toMatchObject({ status: 'ran', compares: 2, statesRecorded: 1 });
      const compared = fake.calls.flatMap((call) => call.path.match(/^\/repos\/([^/]+\/[^/]+)\/compare\//)?.[1] ?? []);
      expect([...compared].sort()).toEqual(['acme/shop', PORTAL]);
    });
  });
});
