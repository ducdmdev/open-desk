import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { lessons } from '@desk/database/schemas/lessons.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { updateProject } from '@desk/domain/projects.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { recordFixes } from '@desk/domain/ticket-fixes.ts';
import { moveTicket } from '@desk/domain/tickets.ts';
import { createIssueBodySearch } from '@desk/github/issue-body-search.ts';
import { createIssueWatcher, type IssueWatcher } from '@desk/github/issue-watcher.ts';
import { createLessonHarvester } from '@desk/github/lessons-harvest.ts';
import { createIssueMirror, type IssueMirror, type IssueMirrorOptions } from '@desk/github/mirror.ts';
import {
  createPullEvidenceRefresher,
  type PullEvidenceOptions,
  type PullEvidenceRefresher,
} from '@desk/github/pull-evidence.ts';
import { type GithubRepos, projectGithubRepos } from '@desk/github/repos.ts';
import type { GithubAppTransports } from '@desk/resources/github-app-transport.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import type { FakeGithubRepo } from '@tests/fixtures/fake-github-api.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { AREA_LABELS, appTransports, immediateTimer, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SHOP = 'acme/shop';
const PORTAL = 'umbrella/portal';
const SHOP_REPO = { owner: 'acme', name: 'shop' };
const PORTAL_REPO = { owner: 'umbrella', name: 'portal' };
const RETRY_AFTER_S = 600;
const DAY_MS = 86_400_000;

type Owners = {
  portal: FakeGithubRepo;
  transports: GithubAppTransports;
  repos: GithubRepos;
  mirror(options?: Partial<IssueMirrorOptions>): IssueMirror;
  evidence(options?: Partial<PullEvidenceOptions>): PullEvidenceRefresher;
  syncer(maxSyncPerTick?: number): IssueWatcher;
};

type Break = {
  name: string;
  state: 'app_not_installed' | 'rate_limited';
  apply(h: WatcherHarness): void;
};

const BREAKS: Break[] = [
  { name: 'the app is removed from one owner', state: 'app_not_installed', apply: (h) => h.fake.uninstall('acme') },
  {
    name: 'one owner is rate limited',
    state: 'rate_limited',
    apply: (h) => h.fake.rateLimitOwner('acme', RETRY_AFTER_S),
  },
];

async function twoOwners(h: WatcherHarness, listed: readonly string[] = [SHOP, PORTAL]): Promise<Owners> {
  const portal = h.fake.addRepo(PORTAL);
  await h.db
    .update(projects)
    .set({ repos: listed.includes(SHOP) ? [SHOP] : [] })
    .where(eq(projects.key, 'DESK'));
  await insertProjects(h, [
    {
      key: 'UMB',
      name: 'portal',
      isDefault: false,
      repos: listed.includes(PORTAL) ? [PORTAL] : [],
      areaLabels: AREA_LABELS,
    },
  ]);
  const transports = appTransports(h.fake, h.clock);
  const repos = projectGithubRepos(h.db, transports);
  const deps = { db: h.db, clock: h.clock, ids: h.ids, log: h.log, repos };
  return {
    portal,
    transports,
    repos,
    mirror: (options) => createIssueMirror({ ...deps, redact: h.redact }, options),
    evidence: (options) => createPullEvidenceRefresher(deps, options),
    syncer: (maxSyncPerTick = 100) =>
      createIssueWatcher(
        { ...deps, redact: h.redact, timer: immediateTimer(h.clock) },
        { tickMs: 5_000, syncIntervalMs: 60_000, maxSyncPerTick },
      ),
  };
}

function seedIssues(h: WatcherHarness, owners: Owners, title: string) {
  return {
    shop: h.fake.seedIssue({ title: `Shop ${title}`, body: `The shop: ${title}` }),
    portal: owners.portal.seedIssue({ title: `Portal ${title}`, body: `The portal: ${title}` }),
  };
}

function seedClosingPulls(
  h: WatcherHarness,
  owners: Owners,
  issues: { shop: { number: number }; portal: { number: number } },
  merged: boolean,
) {
  const input = (number: number) => ({ title: 'fix', files: ['src/a.ts'], merged, body: `Closes #${number}` });
  return {
    shop: h.fake.seedPull(input(issues.shop.number)),
    portal: owners.portal.seedPull(input(issues.portal.number)),
  };
}

async function mirrored(h: WatcherHarness) {
  return h.db
    .select({ repo: tickets.githubRepo, title: tickets.title, project: projects.key })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(eq(tickets.source, 'github'))
    .orderBy(asc(tickets.githubRepo), asc(tickets.githubIssueNumber));
}

async function mirroredTitles(h: WatcherHarness): Promise<string[]> {
  return (await mirrored(h)).map((ticket) => ticket.title);
}

async function linkedPulls(h: WatcherHarness): Promise<string[]> {
  const rows = await h.db
    .select({ url: ticketLinks.url })
    .from(ticketLinks)
    .where(eq(ticketLinks.kind, 'pr'))
    .orderBy(asc(ticketLinks.url));
  return rows.map((row) => row.url);
}

async function publications(h: WatcherHarness) {
  return h.db
    .select({ repo: issuePublications.repo, lastError: issuePublications.lastError })
    .from(issuePublications)
    .orderBy(asc(issuePublications.repo), asc(issuePublications.issueNumber));
}

async function verdicts(h: WatcherHarness) {
  return h.db
    .select({ repo: pullEvidence.repo, ci: pullEvidence.ciVerdict })
    .from(pullEvidence)
    .orderBy(asc(pullEvidence.repo), asc(pullEvidence.number));
}

async function seenIssueStates(h: WatcherHarness) {
  return h.db
    .select({ repo: issuePublications.repo, seen: githubSyncState.lastSeenIssueState })
    .from(issuePublications)
    .leftJoin(githubSyncState, eq(githubSyncState.ticketId, issuePublications.ticketId))
    .orderBy(asc(issuePublications.repo), asc(issuePublications.issueNumber));
}

function errorEvent(label: string) {
  const spanId = Buffer.from(label).toString('hex').padStart(16, '0').slice(-16);
  return erroredSpanEvent({
    naturalKey: `6bf92f3577b34da6a3ce929d0e0e4738|${spanId}`,
    rawDigest: spanId.repeat(4),
    spanId,
    operation: `flow.${label}`,
    frames: [{ file: 'src/a.ts', line: 3 }],
  });
}

async function closedErrorTicket(
  h: WatcherHarness,
  errorSource: string,
  repo: string,
  pull: { number: number; mergeCommitSha: string | null },
): Promise<string> {
  const [key] = await h.ingestInto(errorSource, [errorEvent(errorSource === 'dev' ? 'shop' : 'portal')]);
  const [ticket] = await h.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(eq(tickets.key, key ?? ''));
  if (key === undefined || ticket === undefined) throw new Error(`no error ticket for ${errorSource}`);
  const recorded = await recordFixes(h, {
    ticketId: ticket.id,
    repo,
    fixes: [
      {
        prNumber: pull.number,
        mergeSha: pull.mergeCommitSha,
        mergedAt: h.clock.nowDate(),
        source: 'cross_reference',
        backportOfPr: null,
      },
    ],
    actor: SYSTEM_JOB_ACTOR,
  });
  if (recorded.status !== 'recorded') throw new Error(`recordFixes: ${recorded.status}`);
  h.clock.advance(60_000);
  const events = createTicketEvents({ onListenerError: () => undefined });
  const moved = await moveTicket(
    { db: h.db, clock: h.clock, ids: h.ids, events, access: SYSTEM_ACCESS },
    { key, to: 'closed', force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
  );
  if (moved.status !== 'moved') throw new Error(`close: ${moved.status}`);
  return key;
}

describe('one desk reads repositories of two owners', () => {
  test.concurrent(
    'one pass mirrors the issues and links the pull requests of both, each with its own token',
    async () => {
      await withWatcher(async (h) => {
        const owners = await twoOwners(h);
        const issues = seedIssues(h, owners, 'checkout fails');
        const pulls = seedClosingPulls(h, owners, issues, false);

        const outcome = await owners.mirror().pass();

        expect(outcome.tally).toMatchObject({ created: 2, pullsLinked: 2 });
        expect(await mirrored(h)).toEqual([
          { repo: SHOP, title: 'Shop checkout fails', project: 'DESK' },
          { repo: PORTAL, title: 'Portal checkout fails', project: 'UMB' },
        ]);
        expect(await linkedPulls(h)).toEqual([
          `https://github.com/${SHOP}/pull/${pulls.shop.number}`,
          `https://github.com/${PORTAL}/pull/${pulls.portal.number}`,
        ]);
        expect([h.fake.installationIdOf('acme'), h.fake.installationIdOf('umbrella')]).toEqual(['1', '2']);
        const paths = h.fake.calls.map((call) => call.path);
        expect(paths).toContain('/app/installations/1/access_tokens');
        expect(paths).toContain('/app/installations/2/access_tokens');
        const tokensFor = (slug: string) =>
          new Set(
            h.fake.calls
              .filter((call) => call.path.startsWith(`/repos/${slug}/`) && !call.path.endsWith('/installation'))
              .map((call) => call.authorization),
          );
        expect(tokensFor(SHOP).size).toBe(1);
        expect(tokensFor(PORTAL).size).toBe(1);
        expect([...tokensFor(SHOP)]).not.toEqual([...tokensFor(PORTAL)]);
        expect(h.fake.foreignTokenCalls).toEqual([]);
      });
    },
  );

  test.concurrent.each(BREAKS)(
    'the issue mirror reads the new issues of the other owner when $name',
    async (broken) => {
      await withWatcher(async (h) => {
        const owners = await twoOwners(h);
        const mirror = owners.mirror();
        await mirror.pass();
        h.clock.advance(60_000);
        seedIssues(h, owners, 'search fails');
        broken.apply(h);

        const outcome = await mirror.pass();

        expect(outcome.tally).toMatchObject({ created: 1 });
        expect(await mirroredTitles(h)).toEqual(['Portal search fails']);
        expect(owners.transports.statusOf(SHOP_REPO).state).toBe(broken.state);
        expect(owners.transports.statusOf(PORTAL_REPO).state).toBe('connected');
      });
    },
  );

  test.concurrent.each(BREAKS)('the mirror links the pull requests of the other owner when $name', async (broken) => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h);
      const issues = seedIssues(h, owners, 'login fails');
      const mirror = owners.mirror();
      await mirror.pass();
      h.clock.advance(60_000);
      const pulls = seedClosingPulls(h, owners, issues, false);
      broken.apply(h);

      const outcome = await mirror.pass();

      expect(outcome.tally).toMatchObject({ pullsLinked: 1 });
      expect(await linkedPulls(h)).toEqual([`https://github.com/${PORTAL}/pull/${pulls.portal.number}`]);
      expect(owners.transports.statusOf(SHOP_REPO).state).toBe(broken.state);
    });
  });

  test.concurrent.each(BREAKS)('the reconcile re-reads the issues of the other owner when $name', async (broken) => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h);
      const issues = seedIssues(h, owners, 'export fails');
      const mirror = owners.mirror();
      await mirror.pass();
      h.clock.advance(DAY_MS + 60_000);
      h.fake.deleteIssue(issues.shop.number);
      owners.portal.deleteIssue(issues.portal.number);
      broken.apply(h);

      const outcome = await mirror.pass();

      expect(outcome.tally).toMatchObject({ stale: 1 });
      expect(await publications(h)).toEqual([
        { repo: SHOP, lastError: null },
        { repo: PORTAL, lastError: 'issue_gone' },
      ]);
    });
  });

  test.concurrent.each(BREAKS)('the evidence pass reads the checks of the other owner when $name', async (broken) => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h);
      const issues = seedIssues(h, owners, 'upload fails');
      const pulls = seedClosingPulls(h, owners, issues, false);
      await owners.mirror().pass();
      const green = { runs: [{ status: 'completed', conclusion: 'success' }] };
      h.fake.setChecks(pulls.shop.headSha, green);
      owners.portal.setChecks(pulls.portal.headSha, green);
      broken.apply(h);

      const outcome = await owners.evidence().pass();

      expect(outcome.status).toBe('ok');
      expect(await verdicts(h)).toEqual([
        { repo: SHOP, ci: null },
        { repo: PORTAL, ci: 'success' },
      ]);
      expect(owners.transports.statusOf(SHOP_REPO).state).toBe(broken.state);
    });
  });

  test.concurrent.each(BREAKS)('the issue sync reads the issues of the other owner when $name', async (broken) => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h);
      const issues = seedIssues(h, owners, 'sync fails');
      await owners.mirror().pass();
      h.clock.advance(60_000);
      h.fake.humanSetState(issues.shop.number, 'closed');
      owners.portal.humanSetState(issues.portal.number, 'closed');
      broken.apply(h);
      const syncer = owners.syncer();

      await syncer.tick();

      expect(syncer.metrics().synced).toBe(1);
      const seen = await seenIssueStates(h);
      expect(seen.map((row) => row.repo)).toEqual([SHOP, PORTAL]);
      expect(seen[0]?.seen).not.toBe('closed');
      expect(seen[1]?.seen).toBe('closed');
      expect(owners.transports.statusOf(SHOP_REPO).state).toBe(broken.state);
    });
  });

  test.concurrent.each(BREAKS)('the lessons pass harvests the ticket of the other owner when $name', async (broken) => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h);
      await h.addErrorSource('portal', { project: 'UMB' });
      const shopPull = h.fake.seedPull({ title: 'fix the shop', files: ['src/a.ts'] });
      const portalPull = owners.portal.seedPull({ title: 'fix the portal', files: ['src/a.ts'] });
      await closedErrorTicket(h, 'dev', SHOP, shopPull);
      const portalKey = await closedErrorTicket(h, 'portal', PORTAL, portalPull);
      broken.apply(h);
      const harvester = createLessonHarvester({
        db: h.db,
        clock: h.clock,
        ids: h.ids,
        redact: h.redact,
        repos: owners.repos,
        log: h.log,
      });

      await harvester.pass();

      const harvested = await h.db
        .select({ key: tickets.key, paths: lessons.fixPaths })
        .from(lessons)
        .innerJoin(tickets, eq(tickets.id, lessons.ticketId));
      expect(harvested).toEqual([{ key: portalKey, paths: ['src/a.ts'] }]);
      expect(owners.transports.statusOf(SHOP_REPO).state).toBe(broken.state);
    });
  });

  test.concurrent.each(BREAKS)('the body search finds the issues of the other owner when $name', async (broken) => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h);
      const issues = seedIssues(h, owners, 'nightly export stalls');
      const search = createIssueBodySearch({
        privacyOf: async () => 'healthcare-de',
        transports: owners.transports,
        listRepos: owners.repos.list,
        clock: h.clock,
        redact: h.redact,
        log: h.log,
      });
      broken.apply(h);

      const found = await search.search({ text: 'nightly export', repos: [SHOP, PORTAL] });

      expect(found.hits.map((hit) => [hit.repo, hit.number])).toEqual([[PORTAL, issues.portal.number]]);
      expect(found.coverage).toBe(broken.state === 'rate_limited' ? 'rate_limited' : 'partial');
    });
  });
});

describe('the repositories of the desk are those of its projects', () => {
  test.concurrent('an added repository is read in the next pass, a removed one is not read any more', async () => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h, [SHOP]);
      const mirror = owners.mirror();
      const evidence = owners.evidence();
      const syncer = owners.syncer();
      const listPortal = async (repos: string[], revision: number) => {
        const saved = await updateProject(
          { ...h, access: SYSTEM_ACCESS },
          { key: 'UMB', revision, repos },
          SYSTEM_JOB_ACTOR,
        );
        if (saved.status !== 'updated') throw new Error(`update UMB: ${saved.status}`);
        return saved.project.revision;
      };
      const portalCalls = () => h.fake.calls.filter((call) => call.path.startsWith(`/repos/${PORTAL}/`)).length;
      const issue = owners.portal.seedIssue({ title: 'Portal before', body: 'b' });
      owners.portal.seedPull({ title: 'open work', files: [], merged: false, body: `Closes #${issue.number}` });

      await mirror.pass();

      expect(await mirroredTitles(h)).toEqual([]);
      expect(portalCalls()).toBe(0);

      const revision = await listPortal([PORTAL], 1);
      h.clock.advance(60_000);
      await mirror.pass();

      expect(await mirroredTitles(h)).toEqual(['Portal before']);
      expect(portalCalls()).toBeGreaterThan(0);

      await listPortal([], revision);
      h.clock.advance(DAY_MS + 60_000);
      owners.portal.seedIssue({ title: 'Portal after', body: 'b' });
      h.fake.calls.length = 0;
      await mirror.pass();
      await evidence.pass();
      await syncer.tick();

      expect(await mirroredTitles(h)).toEqual(['Portal before']);
      expect(portalCalls()).toBe(0);
      expect(await syncer.syncNow(SYSTEM_ACCESS, 'UMB-1')).toEqual({ status: 'not_found' });
    });
  });
});

describe('a budget per tick is shared between the repositories', () => {
  test.concurrent('a small page budget of the mirror reaches both repositories', async () => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h);
      seedIssues(h, owners, 'fair');

      await owners.mirror({ maxPagesPerTick: 2 }).pass();

      expect(await mirroredTitles(h)).toEqual(['Shop fair', 'Portal fair']);
    });
  });

  test.concurrent('a repository with much to sync or refresh does not starve the other', async () => {
    await withWatcher(async (h) => {
      const owners = await twoOwners(h);
      const issues = [1, 2, 3].map((index) => h.fake.seedIssue({ title: `shop ${index}`, body: 'b' }));
      for (const issue of issues) {
        h.fake.seedPull({ title: 'work', files: [], merged: false, body: `Closes #${issue.number}` });
      }
      const portalIssue = owners.portal.seedIssue({ title: 'portal', body: 'b' });
      const portalPull = owners.portal.seedPull({
        title: 'work',
        files: [],
        merged: false,
        body: `Closes #${portalIssue.number}`,
      });
      await owners.mirror().pass();
      h.clock.advance(60_000);
      owners.portal.setChecks(portalPull.headSha, { runs: [{ status: 'completed', conclusion: 'success' }] });
      owners.portal.humanSetState(portalIssue.number, 'closed');

      await owners.evidence({ maxPullsPerTick: 2 }).pass();
      await owners.syncer(2).tick();

      expect((await verdicts(h)).filter((row) => row.repo === PORTAL)).toEqual([{ repo: PORTAL, ci: 'success' }]);
      expect((await seenIssueStates(h)).filter((row) => row.repo === PORTAL)).toEqual([
        { repo: PORTAL, seen: 'closed' },
      ]);
    });
  });
});
