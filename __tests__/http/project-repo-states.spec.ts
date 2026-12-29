import { createIssueMirror } from '@desk/github/mirror.ts';
import { projectGithubRepos } from '@desk/github/repos.ts';
import type { GithubAppTransports } from '@desk/resources/github-app-transport.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { createFakeGithubApi, type FakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import type { ReleaseHarness } from '@tests/fixtures/release-harness.ts';
import { appTransports } from '@tests/github/harness.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PORTAL = 'umbrella/portal';
const INSTALL_URL = 'https://github.com/apps/desk-fake/installations/new';
const NOT_INSTALLED_WAIT_MS = 5 * 60_000 + 1_000;

const RepoState = z.looseObject({
  repo: z.string(),
  state: z.string(),
  lastReadAt: z.string().nullable(),
  installUrl: z.string().nullable(),
});

const One = z.object({ project: z.object({ repoStates: z.array(RepoState).nullable() }) });
const Listed = z.object({
  projects: z.array(z.object({ key: z.string(), repoStates: z.array(RepoState).nullable() })),
});

type Github = { fake: FakeGithubApi; transports: GithubAppTransports; pass(): Promise<void> };

async function withApp(run: (desk: DeskPair, github: Github) => Promise<void>): Promise<void> {
  let github: Github | null = null;
  const connect = (h: ReleaseHarness): GithubAppTransports => {
    const fake = createFakeGithubApi(h.clock);
    fake.addRepo(PORTAL);
    const transports = appTransports(fake, h.clock);
    const mirror = createIssueMirror({
      db: h.db,
      clock: h.clock,
      ids: h.auth.ids,
      redact: h.redact,
      log: silentLog,
      repos: projectGithubRepos(h.db, transports),
    });
    github = {
      fake,
      transports,
      pass: async () => {
        await mirror.pass();
      },
    };
    return transports;
  };
  await withDeskPair(
    async (desk) => {
      if (github === null) throw new Error('the app was not connected');
      await run(desk, github);
    },
    { github: connect },
  );
}

async function createPortal(desk: DeskPair): Promise<void> {
  const created = await desk.json('/api/projects', {
    method: 'POST',
    bearer: desk.adminToken,
    body: { key: 'UMB', name: 'portal', repos: [PORTAL] },
  });
  expect(created.status).toBe(201);
}

async function overRest(desk: DeskPair, key: string) {
  const read = await desk.json(`/api/projects/${key}`, { bearer: desk.memberToken });
  return One.parse(read.body).project.repoStates;
}

async function overMcp(desk: DeskPair, key: string) {
  const answer = await desk.tool(desk.memberToken, 'list_projects');
  return Listed.parse(answer.data).projects.find((project) => project.key === key)?.repoStates;
}

describe('the state of a repository', () => {
  test.concurrent('goes from app_not_installed to connected once the app is installed, without a restart', async () => {
    await withApp(async (desk, github) => {
      await createPortal(desk);
      const never = { repo: PORTAL, state: 'not_read_yet', lastReadAt: null, installUrl: null };
      expect(await overRest(desk, 'UMB')).toEqual([never]);

      github.fake.uninstall('umbrella');
      await github.pass();

      const missing = { repo: PORTAL, state: 'app_not_installed', lastReadAt: null, installUrl: INSTALL_URL };
      expect(await overRest(desk, 'UMB')).toEqual([missing]);
      expect(await overMcp(desk, 'UMB')).toEqual([missing]);

      github.fake.install('umbrella');
      desk.h.clock.advance(NOT_INSTALLED_WAIT_MS);
      await github.pass();

      const connected = {
        repo: PORTAL,
        state: 'connected',
        lastReadAt: desk.h.clock.nowIso(),
        installUrl: null,
      };
      expect(await overRest(desk, 'UMB')).toEqual([connected]);
      expect(await overMcp(desk, 'UMB')).toEqual([connected]);
    });
  });

  test.concurrent('names until when a rate limit lasts, and keeps when the repository was last read', async () => {
    await withApp(async (desk, github) => {
      await createPortal(desk);
      await github.pass();
      const readAt = desk.h.clock.nowIso();
      desk.h.clock.advance(60_000);
      github.fake.rateLimitOwner('umbrella', 600);

      await github.pass();

      const limited = {
        repo: PORTAL,
        state: 'rate_limited',
        until: desk.h.clock.now().add({ seconds: 600 }).toString(),
        lastReadAt: readAt,
        installUrl: null,
      };
      expect(await overRest(desk, 'UMB')).toEqual([limited]);
      expect(await overMcp(desk, 'UMB')).toEqual([limited]);
    });
  });

  test.concurrent('is absent when the desk has no GitHub App', async () => {
    await withDeskPair(async (desk) => {
      await createPortal(desk);

      expect(await overRest(desk, 'UMB')).toBeNull();
      expect(await overMcp(desk, 'UMB')).toBeNull();
    });
  });
});
