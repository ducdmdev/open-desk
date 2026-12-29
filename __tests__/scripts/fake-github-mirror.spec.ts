import { projects } from '@desk/database/schemas/projects.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { createIssueMirror } from '@desk/github/mirror.ts';
import { createPullEvidenceRefresher } from '@desk/github/pull-evidence.ts';
import type { GithubRepos } from '@desk/github/repos.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createGithubAppTransport, type GithubAppTransport } from '@desk/resources/github-app-transport.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeGithubApi, generateFakeGithubAppKey } from '@scripts/fake-github-api.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const REPO = { owner: 'acme', name: 'shop' };
const KEY = generateFakeGithubAppKey();
const BULK_IMPORT_TIMEOUT_MS = 90_000;

const reposOf = (transport: GithubAppTransport): GithubRepos => ({
  list: async () => [REPO],
  paused: () => false,
  transport: () => transport,
});

describe('the mirror over the local fake GitHub API', () => {
  test.concurrent(
    'imports open and recently closed issues across pages, skips pull requests, and follows a later change',
    { timeout: BULK_IMPORT_TIMEOUT_MS },
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        await auth.db.update(projects).set({ repos: ['acme/shop'] });
        const clock = mutableClock(auth.clock, Temporal.Instant.from('2026-11-13T10:00:00Z'));
        const fake = createFakeGithubApi(clock, {
          appId: '4242',
          installationId: '77',
          appPublicKeyPem: KEY.publicKeyPem,
          repo: 'acme/shop',
        });
        const transport = createGithubAppTransport(
          {
            apiBaseUrl: 'http://fake-github.test',
            appId: '4242',
            privateKey: KEY.privateKeyPem,
            repo: REPO,
          },
          (url, init) => fake.request(url, init),
          clock,
        );
        const open = Array.from({ length: 120 }, (_, index) =>
          fake.insertIssue({ title: `open ${index + 1}`, body: 'b' }),
        );
        const closed = fake.insertIssue({ title: 'closed', body: 'b' });
        fake.closeIssue(closed.number);
        fake.insertPull({ title: 'a pull request', files: [] });
        const mirror = createIssueMirror({
          db: auth.db,
          clock,
          ids: auth.ids,
          redact: await scope.resolve(redactUtility),
          log: silentLog,
          repos: reposOf(transport),
        });

        const first = await mirror.pass();

        expect(first).toMatchObject({ status: 'ok', tally: { created: 121 } });
        expect(await auth.db.$count(tickets, eq(tickets.source, 'github'))).toBe(open.length + 1);

        clock.advance(10 * 60_000);
        fake.humanUpdateIssue(open[0]?.number ?? 0, { title: 'renamed', labels: ['hotfix'] });
        const second = await mirror.pass();

        expect(second).toMatchObject({ status: 'ok', tally: { created: 0, updated: 1 } });
        const [renamed] = await auth.db
          .select()
          .from(tickets)
          .where(eq(tickets.githubIssueNumber, open[0]?.number ?? 0));
        expect(renamed).toMatchObject({ title: 'renamed', githubLabels: ['hotfix'] });
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent(
    'a pull request that closes an issue moves its ticket to in review once it is ready, and follows a later close',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        await auth.db.update(projects).set({ repos: ['acme/shop'] });
        const clock = mutableClock(auth.clock, Temporal.Instant.from('2026-11-13T10:00:00Z'));
        const fake = createFakeGithubApi(clock, {
          appId: '4242',
          installationId: '77',
          appPublicKeyPem: KEY.publicKeyPem,
          repo: 'acme/shop',
        });
        const transport = createGithubAppTransport(
          {
            apiBaseUrl: 'http://fake-github.test',
            appId: '4242',
            privateKey: KEY.privateKeyPem,
            repo: REPO,
          },
          (url, init) => fake.request(url, init),
          clock,
        );
        const mirror = createIssueMirror({
          db: auth.db,
          clock,
          ids: auth.ids,
          redact: await scope.resolve(redactUtility),
          log: silentLog,
          repos: reposOf(transport),
        });
        const issue = fake.insertIssue({ title: 'Checkout fails', body: 'b' });
        const pull = fake.insertPull({
          title: 'fix: checkout',
          merged: false,
          draft: true,
          body: `Closes #${issue.number}`,
          headRef: 'fix/checkout',
        });

        const first = await mirror.pass();
        const statusOf = async () => {
          const [row] = await auth.db
            .select({ status: workflowStatuses.key })
            .from(tickets)
            .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
            .where(eq(tickets.githubIssueNumber, issue.number));
          return row?.status;
        };

        expect(first).toMatchObject({ status: 'ok', tally: { created: 1, pullsLinked: 1, movedToReview: 0 } });
        expect(await statusOf()).toBe('backlog');

        clock.advance(60_000);
        fake.humanUpdatePull(pull.number, { draft: false });
        const second = await mirror.pass();

        expect(second).toMatchObject({ status: 'ok', tally: { pullsRestated: 1, movedToReview: 1 } });
        expect(await statusOf()).toBe('in-review');
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent(
    'the evidence pass reads CI, reviews and GitHub closing issues from the fake, a push clears CI, and a sidebar link makes the ticket link',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        await auth.db.update(projects).set({ repos: ['acme/shop'] });
        const clock = mutableClock(auth.clock, Temporal.Instant.from('2026-11-13T10:00:00Z'));
        const fake = createFakeGithubApi(clock, {
          appId: '4242',
          installationId: '77',
          appPublicKeyPem: KEY.publicKeyPem,
          repo: 'acme/shop',
        });
        const transport = createGithubAppTransport(
          {
            apiBaseUrl: 'http://fake-github.test',
            appId: '4242',
            privateKey: KEY.privateKeyPem,
            repo: REPO,
          },
          (url, init) => fake.request(url, init),
          clock,
        );
        const repos = reposOf(transport);
        const mirror = createIssueMirror({
          db: auth.db,
          clock,
          ids: auth.ids,
          redact: await scope.resolve(redactUtility),
          log: silentLog,
          repos,
        });
        const evidence = createPullEvidenceRefresher({ db: auth.db, clock, ids: auth.ids, log: silentLog, repos });
        const issue = fake.insertIssue({ title: 'Checkout fails', body: 'b' });
        const pull = fake.insertPull({ title: 'fix: checkout', merged: false, body: 'No keyword' });
        fake.setChecks(pull.number, { runs: [{ status: 'completed', conclusion: 'success' }] });
        fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
        fake.setClosingIssues(pull.number, [{ number: issue.number }]);
        const rowOf = async () => {
          const [row] = await auth.db.select().from(pullEvidence).where(eq(pullEvidence.number, pull.number));
          return row;
        };
        const statusOf = async () => {
          const [row] = await auth.db
            .select({ status: workflowStatuses.key })
            .from(tickets)
            .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
            .where(eq(tickets.githubIssueNumber, issue.number));
          return row?.status;
        };

        await mirror.pass();
        const first = await evidence.pass();
        const second = await evidence.pass();

        expect(first).toMatchObject({ status: 'ok', tally: { refreshed: 1, relinked: 1, movedToReview: 1 } });
        expect(second).toMatchObject({ status: 'ok', tally: { refreshed: 1 } });
        expect(await statusOf()).toBe('in-review');
        expect(await rowOf()).toMatchObject({
          ciVerdict: 'success',
          ciPassed: 1,
          reviewDecision: 'approved',
          closingIssues: [{ repo: 'acme/shop', number: issue.number }],
          lastError: null,
        });

        clock.advance(60_000);
        fake.humanUpdatePull(pull.number, { push: true });
        await mirror.pass();

        expect(await rowOf()).toMatchObject({ ciVerdict: null, ciFetchedAt: null, reviewDecision: 'approved' });
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});
