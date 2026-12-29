import type { DeskDb } from '@desk/database/schema.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { type IngestDeps, ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { type RepoRef, repoSlug } from '@desk/domain/repo-routing.ts';
import type { PayloadProfile } from '@desk/domain/source-kinds.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createIssueWatcher, type IssueWatcher, type IssueWatcherOptions } from '@desk/github/issue-watcher.ts';
import type { LessonHarvester } from '@desk/github/lessons-harvest.ts';
import { createIssueMirror, type IssueMirror, type IssueMirrorOptions } from '@desk/github/mirror.ts';
import {
  createPullEvidenceRefresher,
  type PullEvidenceOptions,
  type PullEvidenceRefresher,
} from '@desk/github/pull-evidence.ts';
import type { GithubRepos } from '@desk/github/repos.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import {
  createGithubAppTransports,
  type GithubAppTransport,
  type GithubAppTransports,
} from '@desk/resources/github-app-transport.ts';
import type { IssueTimer } from '@desk/resources/issue-timer.ts';
import {
  type AgentRunSweepPort,
  CORRELATE_BATCH,
  CORRELATE_RECHECK_MS,
  createDeskSweep,
  type DeskSweep,
  type DeskSweepOptions,
} from '@desk/scan/desk-sweep.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import {
  createFakeGithubApi,
  type FakeGithubAccounts,
  type FakeGithubApi,
  type FakeGithubCall,
} from '@tests/fixtures/fake-github-api.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import {
  createTestDatabase,
  type ErrorSourceOptions,
  insertErrorSource,
  resolveAuthDeps,
  type TestDeps,
} from '@tests/foundation.ts';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';

export const WATCHER_START = Temporal.Instant.from('2026-11-13T10:00:00Z');
export const AREA_LABELS = ['backend', 'frontend', 'e2e-failure'];
export const REPO = { owner: 'acme', name: 'shop' };
export const KIOSK_REPO = { owner: 'acme', name: 'kiosk' };
export const SHOP_AND_KIOSK_REPOS = [REPO, KIOSK_REPO];

export type WatcherHarness = {
  auth: TestDeps;
  db: DeskDb;
  clock: MutableClock;
  ids: IdUtility;
  redact: RedactUtility;
  log: LogUtility;
  fake: FakeGithubApi;
  kiosk: FakeGithubApi;
  transport: GithubAppTransport;
  ingestDeps: IngestDeps;
  logs: LoggedLine[];
  watcher(overrides?: Partial<WatcherOverrides>): IssueWatcher;
  deskSweep(overrides?: Partial<DeskSweepOverrides>): DeskSweep;
  mirror(overrides?: Partial<MirrorOverrides>): IssueMirror;
  evidence(overrides?: Partial<EvidenceOverrides>): PullEvidenceRefresher;
  ingest(events: Record<string, unknown>[]): Promise<string[]>;
  ingestInto(errorSourceKey: string, events: readonly unknown[], payload?: PayloadProfile): Promise<string[]>;
  addErrorSource(key: string, environment?: ErrorSourceOptions): Promise<void>;
  issueCreates(): FakeGithubCall[];
  kioskCreates(): FakeGithubCall[];
};

export type MirrorOverrides = {
  repos: readonly RepoRef[];
  options: Partial<IssueMirrorOptions>;
  wrapTransport: (repo: RepoRef, transport: GithubAppTransport) => GithubAppTransport;
};

export type EvidenceOverrides = {
  repos: readonly RepoRef[];
  options: Partial<PullEvidenceOptions>;
  wrapTransport: (repo: RepoRef, transport: GithubAppTransport) => GithubAppTransport;
};

export type WatcherOverrides = {
  mirror: IssueMirror;
  evidence: PullEvidenceRefresher;
  options: Partial<IssueWatcherOptions>;
  lessons: LessonHarvester;
  repos: readonly RepoRef[];
  wrapTransport: (repo: RepoRef, transport: GithubAppTransport) => GithubAppTransport;
};

export type DeskSweepOverrides = {
  agentRunSweep: AgentRunSweepPort;
  options: Partial<DeskSweepOptions>;
};

function nodeIdOf(repo: RepoRef, number: number): string {
  const isDefault = repoSlug(repo).toLowerCase() === repoSlug(REPO).toLowerCase();
  return isDefault ? `I_fake_${number}` : `I_fake_${repo.owner}_${repo.name}_${number}`;
}

export type HeldIssue = { number: number; url: string; repo: string };

export type HeldIssueOptions = {
  repo?: RepoRef;
  labels?: string[];
  state?: 'open' | 'closed';
};

export async function seedHeldIssue(
  h: WatcherHarness,
  key: string,
  options: HeldIssueOptions = {},
): Promise<HeldIssue> {
  const repo = repoSlug(options.repo ?? REPO);
  const hosted = repo.toLowerCase() === repoSlug(KIOSK_REPO).toLowerCase() ? h.kiosk : h.fake;
  const seeded = hosted.seedIssue({
    title: `Desk ticket ${key}`,
    body: `Reported on GitHub for ${key}.`,
    labels: options.labels ?? ['bug', 'env:dev'],
    ...(options.state === undefined ? {} : { state: options.state }),
  });
  const [ticket] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (ticket === undefined) throw new Error(`no ticket ${key}`);
  const url = `https://github.com/${repo}/issues/${seeded.number}`;
  const now = h.clock.nowDate();
  await h.db
    .update(tickets)
    .set({ githubIssueNumber: seeded.number, githubIssueUrl: url, githubRepo: repo })
    .where(eq(tickets.id, ticket.id));
  await h.db.insert(issuePublications).values({
    id: h.ids.generate(),
    ticketId: ticket.id,
    issueNumber: seeded.number,
    issueNodeId: nodeIdOf(options.repo ?? REPO, seeded.number),
    repo,
    createdAt: now,
    createdBy: 'test',
  });
  return { number: seeded.number, url, repo };
}

export function appTransports(hosted: FakeGithubApi, clock: MutableClock): GithubAppTransports {
  return createGithubAppTransports(
    { apiBaseUrl: 'http://fake-github.test', appId: '1', privateKey: hosted.privateKeyPem },
    (url, init) => hosted.request(url, init),
    clock,
  );
}

export function githubWrites(h: Pick<WatcherHarness, 'fake' | 'kiosk'>): FakeGithubCall[] {
  return [...h.fake.calls, ...h.kiosk.calls].filter(
    (call) => call.method !== 'GET' && call.path !== '/graphql' && !call.path.startsWith('/app/'),
  );
}

export function saidToGithub(calls: readonly FakeGithubCall[]): string {
  return JSON.stringify(calls.map(({ authorization, ...said }) => said));
}

export const immediateTimer = (clock: MutableClock): IssueTimer => ({
  after: (ms, run) => {
    clock.advance(ms);
    queueMicrotask(run);
    return () => undefined;
  },
});

async function ingestInto(
  deps: IngestDeps,
  errorSourceKey: string,
  events: readonly unknown[],
  payload?: PayloadProfile,
): Promise<string[]> {
  const result = await ingestEvents(deps, { errorSourceKey, events, ...(payload === undefined ? {} : { payload }) });
  if (result.status !== 'ok') throw new Error(result.status);
  if (result.failed > 0) throw new Error(`ingest failed for ${result.failed} event(s)`);
  return result.needsTriage.map((request) => request.ticketKey);
}

export async function withWatcher(run: (harness: WatcherHarness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  let foreign: readonly FakeGithubCall[] = [];
  try {
    const auth = await resolveAuthDeps(scope);
    await auth.db.update(projects).set({ areaLabels: AREA_LABELS, repos: ['acme/shop', 'acme/kiosk'] });
    const clock = mutableClock(auth.clock, WATCHER_START);
    const redact = await scope.resolve(redactUtility);
    const accounts: FakeGithubAccounts = {
      loginOf: async (accountId) => {
        const [row] = await auth.db
          .select({ login: users.githubLogin })
          .from(users)
          .where(eq(users.githubId, accountId))
          .limit(1);
        return row?.login ?? null;
      },
      idOf: async (login) => {
        const [row] = await auth.db
          .select({ githubId: users.githubId })
          .from(users)
          .where(and(isNotNull(users.githubId), eq(sql`lower(${users.githubLogin})`, login.toLowerCase())))
          .limit(1);
        return row?.githubId ?? null;
      },
    };
    const fake = createFakeGithubApi(clock, { accounts });
    const kiosk = createFakeGithubApi(clock, { repo: KIOSK_REPO.name, labels: ['bug'], accounts });
    foreign = fake.foreignTokenCalls;
    const shopApp = appTransports(fake, clock);
    const kioskApp = appTransports(kiosk, clock);
    const appOf = (repo: RepoRef): GithubAppTransports =>
      repoSlug(repo).toLowerCase() === repoSlug(KIOSK_REPO).toLowerCase() ? kioskApp : shopApp;
    const recorded = recordingLog();
    const transport = shopApp.forRepo(REPO);
    const reposOf = (overrides: {
      repos?: readonly RepoRef[] | undefined;
      wrapTransport?: ((repo: RepoRef, transport: GithubAppTransport) => GithubAppTransport) | undefined;
    }): GithubRepos => ({
      list: async () => [...(overrides.repos ?? [REPO])],
      paused: (repo) => appOf(repo).paused(repo),
      transport: (repo) => {
        const bound = appOf(repo).forRepo(repo);
        return overrides.wrapTransport?.(repo, bound) ?? bound;
      },
    });
    await insertErrorSource(auth, 'dev');
    const ingestDeps: IngestDeps = {
      db: auth.db,
      clock,
      ids: auth.ids,
      sourceKinds: auth.sourceKinds,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact,
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
    };
    await run({
      auth,
      db: auth.db,
      clock,
      ids: auth.ids,
      redact,
      fake,
      kiosk,
      transport,
      ingestDeps,
      log: recorded.log,
      logs: recorded.lines,
      watcher: (overrides = {}) =>
        createIssueWatcher(
          {
            db: auth.db,
            clock,
            ids: auth.ids,
            redact,
            repos: reposOf(overrides),
            timer: immediateTimer(clock),
            log: recorded.log,
            ...(overrides.lessons === undefined ? {} : { lessons: overrides.lessons }),
            ...(overrides.mirror === undefined ? {} : { mirror: overrides.mirror }),
            ...(overrides.evidence === undefined ? {} : { evidence: overrides.evidence }),
          },
          { tickMs: 5_000, ...overrides.options },
        ),
      deskSweep: (overrides = {}) =>
        createDeskSweep(
          {
            db: auth.db,
            clock,
            ids: auth.ids,
            log: recorded.log,
            timer: immediateTimer(clock),
            agentRunSweep: overrides.agentRunSweep ?? { sweep: async () => undefined },
          },
          {
            intervalMs: 5_000,
            maxCorrelatePerTick: CORRELATE_BATCH,
            correlateRecheckMs: CORRELATE_RECHECK_MS,
            ...overrides.options,
          },
        ),
      mirror: (overrides = {}) =>
        createIssueMirror(
          {
            db: auth.db,
            clock,
            ids: auth.ids,
            redact,
            log: recorded.log,
            repos: reposOf(overrides),
          },
          overrides.options,
        ),
      evidence: (overrides = {}) =>
        createPullEvidenceRefresher(
          {
            db: auth.db,
            clock,
            ids: auth.ids,
            log: recorded.log,
            repos: reposOf(overrides),
          },
          overrides.options,
        ),
      ingest: (events) => ingestInto(ingestDeps, 'dev', events),
      ingestInto: (errorSourceKey, events, payload) => ingestInto(ingestDeps, errorSourceKey, events, payload),
      addErrorSource: async (key, environment) => {
        await insertErrorSource(auth, key, environment);
      },
      issueCreates: () =>
        fake.calls.filter((call) => call.method === 'POST' && call.path === '/repos/acme/shop/issues'),
      kioskCreates: () =>
        kiosk.calls.filter((call) => call.method === 'POST' && call.path === '/repos/acme/kiosk/issues'),
    });
    if (foreign.length > 0) throw new Error(`a token reached another owner: ${foreign[0]?.path}`);
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}
