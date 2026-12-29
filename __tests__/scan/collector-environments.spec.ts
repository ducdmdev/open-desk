import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { createIssueWatcher } from '@desk/github/issue-watcher.ts';
import { createGithubAppTransport } from '@desk/resources/github-app-transport.ts';
import { type CollectorHarness, withCollector } from '@tests/fixtures/collector-harness.ts';
import { createFakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import { immediateTimer, REPO } from '@tests/github/harness.ts';
import { describe, expect, test } from 'vitest';

const STAGING = { environmentTag: 'development', environment: 'staging', payload: 'redacted' } as const;
const PRODUCTION = {
  key: 'production',
  environmentTag: 'development',
  environment: 'production',
  payload: 'structured',
} as const;

function watcherOver(h: CollectorHarness) {
  const github = createFakeGithubApi(h.clock);
  const transport = createGithubAppTransport(
    {
      apiBaseUrl: 'http://fake-github.test',
      appId: '1',
      privateKey: github.privateKeyPem,
      repo: REPO,
    },
    (url, init) => github.request(url, init),
    h.clock,
  );
  const watcher = createIssueWatcher(
    {
      db: h.desk.db,
      clock: h.clock,
      ids: h.desk.ids,
      redact: h.desk.redact,
      repos: { list: async () => [REPO], paused: () => false, transport: () => transport },
      timer: immediateTimer(h.clock),
      log: recordingLog().log,
    },
    { tickMs: 5_000 },
  );
  return { github, watcher };
}

describe('two collectors reporting the same failures', () => {
  test.concurrent(
    'every ticket carries the environment of both, and the desk files nothing on GitHub for them',
    async () => {
      await withCollector(
        async (h) => {
          const staging = h.build({ errorSourceKey: 'staging', payload: 'redacted' });
          const production = h.build({ errorSourceKey: 'production', payload: 'structured' });

          await staging.collector.tick();
          await production.collector.tick();

          expect(h.eventsRequests().every((request) => request.status === 200)).toBe(true);
          const rows = await h.rows();
          expect(rows.tickets.length).toBeGreaterThan(0);
          expect(rows.tickets.map((ticket) => ticket.environments.join())).toEqual(
            Array(rows.tickets.length).fill('production,staging'),
          );

          h.clock.advance(600_000);
          const { github, watcher } = watcherOver(h);
          for (let round = 0; round < 6; round += 1) await watcher.tick();

          expect(github.issues.size).toBe(0);
          expect(github.calls).toEqual([]);
          expect(await h.desk.db.select().from(issuePublications)).toEqual([]);
        },
        STAGING,
        [PRODUCTION],
      );
    },
  );
});
