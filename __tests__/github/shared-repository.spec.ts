import { githubMirrorCursors } from '@desk/database/schemas/github-mirror-cursors.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { createDeskTicket, type DeskTicketInput } from '@desk/domain/desk-tickets.ts';
import { privacyOfRepo } from '@desk/domain/privacy.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  createProject,
  listIssueRepos,
  listProjectRepos,
  type ProjectCreateInput,
  updateProject,
} from '@desk/domain/projects.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { getTicket, searchTickets, updateFields } from '@desk/domain/tickets.ts';
import { createIssueMirror } from '@desk/github/mirror.ts';
import { projectGithubRepos } from '@desk/github/repos.ts';
import { appTransports, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { asc, eq, isNull } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const REPO = 'acme/shop';
const MINUTE_MS = 60_000;
const BUG: DeskTicketInput = {
  type: 'bug',
  title: 'The till stops',
  summary: 'The till stops after a sale.',
  reproduction: '1. Open the till. 2. Sell one item.',
  expectedResult: 'The till is ready for the next sale.',
  environments: ['dev'],
  component: 'billing',
  severity: 'S3',
};

const SHOP: ProjectCreateInput = { key: 'SHOP', name: 'Online shop', repos: [REPO] };
const KIOSK: ProjectCreateInput = {
  key: 'KIOSK',
  name: 'Kiosk',
  repos: [{ repo: REPO, issues: 'labelled' }],
  issueLabels: ['kiosk'],
};
const BACK: ProjectCreateInput = {
  key: 'BACK',
  name: 'Back office',
  repos: [{ repo: REPO, issues: 'labelled' }],
  issueLabels: ['back office'],
};

const deps = (h: WatcherHarness, access: ProjectAccess = SYSTEM_ACCESS) => ({
  db: h.db,
  clock: h.clock,
  ids: h.ids,
  access,
  log: h.log,
});

const ticketDeps = (h: WatcherHarness, access: ProjectAccess = SYSTEM_ACCESS) => ({
  ...deps(h, access),
  events: createTicketEvents({ onListenerError: () => undefined }),
});

async function setUp(h: WatcherHarness, ...list: ProjectCreateInput[]): Promise<void> {
  await h.db.update(projects).set({ repos: [], privacy: 'standard' });
  for (const input of list) {
    const result = await createProject(deps(h), input, SYSTEM_JOB_ACTOR);
    if (result.status !== 'created') throw new Error(result.status);
  }
}

async function change(h: WatcherHarness, key: string, changes: Partial<ProjectCreateInput>): Promise<void> {
  const [row] = await h.db.select({ revision: projects.revision }).from(projects).where(eq(projects.key, key));
  const result = await updateProject(deps(h), { ...changes, key, revision: row?.revision ?? 0 }, SYSTEM_JOB_ACTOR);
  if (result.status !== 'updated') throw new Error(result.status);
}

function mirrorOf(h: WatcherHarness) {
  const repos = projectGithubRepos(h.db, appTransports(h.fake, h.clock));
  return createIssueMirror({ db: h.db, clock: h.clock, ids: h.ids, redact: h.redact, log: h.log, repos });
}

async function held(h: WatcherHarness): Promise<Record<string, string>> {
  const rows = await h.db
    .select({ number: tickets.githubIssueNumber, project: projects.key })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(eq(tickets.source, 'github'))
    .orderBy(asc(tickets.githubIssueNumber));
  return Object.fromEntries(rows.map((row) => [`#${row.number}`, row.project]));
}

async function ticketOf(h: WatcherHarness, number: number) {
  const [row] = await h.db.select().from(tickets).where(eq(tickets.githubIssueNumber, number));
  if (row === undefined) throw new Error(`no ticket for #${number}`);
  return row;
}

async function historyCount(h: WatcherHarness, ticketId: string): Promise<number> {
  return h.db.$count(ticketHistory, eq(ticketHistory.ticketId, ticketId));
}

const issueLists = (h: WatcherHarness, from: number) =>
  h.fake.calls.slice(from).filter((call) => call.method === 'GET' && call.path === `/repos/${REPO}/issues`).length;

const later = (h: WatcherHarness) => h.clock.advance(60 * MINUTE_MS);

describe('a repository that two or more projects share', () => {
  test.concurrent('each issue goes to one project by its labels, is read once and stays where it went', async () => {
    await withWatcher(async (h) => {
      await setUp(h, SHOP, KIOSK, BACK);
      const none = h.fake.seedIssue({ title: 'none', body: 'b' });
      const one = h.fake.seedIssue({ title: 'one', body: 'b', labels: ['Kiosk'] });
      const both = h.fake.seedIssue({ title: 'both', body: 'b', labels: ['kiosk', 'back office'] });
      const mirror = mirrorOf(h);
      const before = h.fake.calls.length;

      const first = await mirror.pass();
      const firstLists = issueLists(h, before);
      later(h);
      h.fake.humanUpdateIssue(none.number, { labels: ['kiosk'] });
      const again = h.fake.calls.length;
      const second = await mirror.pass();

      expect(first).toMatchObject({ tally: { created: 3 } });
      expect(second).toMatchObject({ tally: { created: 0, updated: 1 } });
      expect(await held(h)).toEqual({
        [`#${none.number}`]: 'SHOP',
        [`#${one.number}`]: 'KIOSK',
        [`#${both.number}`]: 'BACK',
      });
      expect([firstLists, issueLists(h, again)]).toEqual([2, 1]);
      expect(await h.db.$count(issuePublications)).toBe(3);
      expect(await h.db.$count(githubMirrorCursors, isNull(githubMirrorCursors.deletedAt))).toBe(2);
      expect((await ticketOf(h, none.number)).githubLabels).toEqual(['kiosk']);
    });
  });

  test.concurrent('an issue no project takes is imported when it gets the label later', async () => {
    await withWatcher(async (h) => {
      await setUp(h, KIOSK);
      const issue = h.fake.seedIssue({ title: 'later', body: 'b' });
      const mirror = mirrorOf(h);

      await mirror.pass();
      const before = await held(h);
      later(h);
      h.fake.humanUpdateIssue(issue.number, { labels: ['kiosk'] });
      await mirror.pass();

      expect(before).toEqual({});
      expect(await held(h)).toEqual({ [`#${issue.number}`]: 'KIOSK' });
    });
  });

  test.concurrent('a pull request read before the issue was imported is linked when the issue comes in', async () => {
    await withWatcher(async (h) => {
      await setUp(h, KIOSK);
      const issue = h.fake.seedIssue({ title: 'later', body: 'b' });
      h.fake.seedPull({ title: 'fix', body: `Fixes #${issue.number}`, files: [], merged: false });
      later(h);
      h.fake.seedPull({ title: 'something newer', files: [], merged: false });
      const mirror = mirrorOf(h);
      await mirror.pass();
      later(h);
      h.fake.humanUpdateIssue(issue.number, { labels: ['kiosk'] });

      await mirror.pass();

      const ticket = await ticketOf(h, issue.number);
      const seen = await getTicket(ticketDeps(h), ticket.key);
      expect(seen?.links.filter((link) => link.kind === 'pr')).toHaveLength(1);
    });
  });

  test.concurrent('a new ticket is cleaned with the profile of the project the labels send it to', async () => {
    await withWatcher(async (h) => {
      await setUp(h, SHOP, { ...KIOSK, privacy: 'healthcare-de' });
      const title = 'Login fails for Herr Mustermann born 1984-03-12';
      const plain = h.fake.seedIssue({ title, body: 'b' });
      const strict = h.fake.seedIssue({ title, body: 'b', labels: ['kiosk'] });

      await mirrorOf(h).pass();

      expect((await ticketOf(h, plain.number)).title).toContain('Mustermann');
      expect((await ticketOf(h, strict.number)).title).not.toContain('Mustermann');
      expect(await privacyOfRepo(h.db, REPO)).toBe('healthcare-de');
    });
  });

  test.concurrent(
    'text kept for the repository takes the strictest profile of every project that lists it',
    async () => {
      await withWatcher(async (h) => {
        await setUp(h, { ...SHOP, privacy: 'off' }, { ...KIOSK, privacy: 'standard' });
        const open = await privacyOfRepo(h.db, REPO);
        await change(h, 'KIOSK', { repos: [{ repo: REPO, issues: 'off' }], privacy: 'healthcare-de' });

        expect([open, await privacyOfRepo(h.db, REPO)]).toEqual(['standard', 'healthcare-de']);
        expect(await listProjectRepos(h.db, SYSTEM_ACCESS)).toEqual([REPO]);
        expect(await listIssueRepos(h.db, SYSTEM_ACCESS)).toEqual([REPO]);
      });
    },
  );
});

describe('a change that takes more issues in', () => {
  test.concurrent(
    'a new issue label and then all bring the skipped open issues in without a change on GitHub',
    async () => {
      await withWatcher(async (h) => {
        await setUp(h, KIOSK);
        const closed = h.fake.seedIssue({ title: 'closed', body: 'b', state: 'closed' });
        later(h);
        const taken = h.fake.seedIssue({ title: 'taken', body: 'b', labels: ['kiosk'] });
        const mobile = h.fake.seedIssue({ title: 'mobile', body: 'b', labels: ['mobile'] });
        const other = h.fake.seedIssue({ title: 'other', body: 'b' });
        const mirror = mirrorOf(h);
        await mirror.pass();
        const first = await ticketOf(h, taken.number);
        const history = await historyCount(h, first.id);
        later(h);
        await mirror.pass();
        later(h);

        await change(h, 'KIOSK', { issueLabels: ['kiosk', 'mobile'] });
        await mirror.pass();
        const afterLabel = await held(h);
        later(h);
        await change(h, 'KIOSK', { repos: [REPO] });
        await mirror.pass();

        expect(afterLabel).toEqual({ [`#${taken.number}`]: 'KIOSK', [`#${mobile.number}`]: 'KIOSK' });
        expect(Object.keys(await held(h))).toContain(`#${other.number}`);
        expect(await ticketOf(h, taken.number)).toEqual(first);
        expect(await historyCount(h, first.id)).toBe(history);
        expect(Object.keys(await held(h))).not.toContain(`#${closed.number}`);
      });
    },
  );

  test.concurrent('a new project that takes the repository brings the open issues in', async () => {
    await withWatcher(async (h) => {
      await setUp(h, KIOSK);
      const issue = h.fake.seedIssue({ title: 'till', body: 'b', labels: ['back office'] });
      const mirror = mirrorOf(h);
      await mirror.pass();
      later(h);
      await mirror.pass();
      later(h);

      const result = await createProject(deps(h), BACK, SYSTEM_JOB_ACTOR);
      await mirror.pass();

      expect(result.status).toBe('created');
      expect(await held(h)).toEqual({ [`#${issue.number}`]: 'BACK' });
    });
  });
});

describe('a repository whose issues nobody takes', () => {
  test.concurrent('is read for pull requests only, and its tickets stay as they are', async () => {
    await withWatcher(async (h) => {
      await setUp(h, SHOP);
      const issue = h.fake.seedIssue({ title: 'before', body: 'b' });
      const mirror = mirrorOf(h);
      await mirror.pass();
      const ticket = await ticketOf(h, issue.number);
      later(h);
      await change(h, 'SHOP', { repos: [{ repo: REPO, issues: 'off' }] });
      h.fake.humanUpdateIssue(issue.number, { title: 'after' });
      h.fake.seedPull({ title: `fix (${ticket.key})`, files: [] });
      const before = h.fake.calls.length;

      const outcome = await mirror.pass();

      expect(issueLists(h, before)).toBe(0);
      expect(outcome).toMatchObject({ tally: { pullsLinked: 1 } });
      expect((await ticketOf(h, issue.number)).title).toBe('before');
      expect(await listIssueRepos(h.db, SYSTEM_ACCESS)).toEqual([]);
    });
  });

  test.concurrent('is not searched for the words of its issues either', async () => {
    await withWatcher(async (h) => {
      await setUp(h, SHOP);
      h.fake.seedIssue({ title: 'before', body: 'b' });
      await mirrorOf(h).pass();
      const asked: (readonly string[])[] = [];
      const bodySearch = {
        search: async (request: { repos: readonly string[] }) => {
          asked.push(request.repos);
          return { coverage: 'complete' as const, hits: [] };
        },
      };
      const search = () =>
        searchTickets(
          { ...ticketDeps(h), bodySearch },
          { sort: 'created', direction: 'desc', limit: 10, offset: 0, githubVisible: true, text: 'till' },
        );

      await search();
      await change(h, 'SHOP', { repos: [{ repo: REPO, issues: 'off' }] });
      await search();

      expect(asked).toEqual([[REPO]]);
    });
  });
});

describe('a person restricted to one project', () => {
  async function idOf(h: WatcherHarness, key: string): Promise<string> {
    const [row] = await h.db.select({ id: projects.id }).from(projects).where(eq(projects.key, key));
    return row?.id ?? '';
  }

  test.concurrent('learns nothing of the other project from a refusal or from a shared pull request', async () => {
    await withWatcher(async (h) => {
      await setUp(h, { ...SHOP, issueLabels: ['shop'] }, KIOSK);
      const own: ProjectAccess = { kind: 'projects', projectIds: new Set([await idOf(h, 'KIOSK')]) };
      const file = async (key: string) => {
        const created = await createDeskTicket({ ...ticketDeps(h), redact: h.redact }, BUG, SYSTEM_JOB_ACTOR);
        if (created.status !== 'created') throw new Error(created.status);
        await updateFields(ticketDeps(h), {
          key: created.ticket.key,
          patch: { project: key },
          actor: SYSTEM_JOB_ACTOR,
        });
        return created.ticket.key;
      };
      const theirs = await file('SHOP');
      const mine = await file('KIOSK');
      h.fake.seedPull({ title: `fix both (${theirs}, ${mine})`, files: [] });
      await mirrorOf(h).pass();
      const [row] = await h.db.select({ revision: projects.revision }).from(projects).where(eq(projects.key, 'KIOSK'));
      const revision = row?.revision ?? 0;

      const all = await updateProject(deps(h, own), { key: 'KIOSK', revision, repos: [REPO] }, SYSTEM_JOB_ACTOR);
      const label = await updateProject(
        deps(h, own),
        { key: 'KIOSK', revision, issueLabels: ['shop'] },
        SYSTEM_JOB_ACTOR,
      );
      const seen = await getTicket(ticketDeps(h, own), mine);

      expect(all).toEqual({ status: 'repo_issues_taken', conflicts: [] });
      expect(label).toEqual({ status: 'label_in_other_project', conflicts: [] });
      expect(seen?.links).toHaveLength(1);
      expect(JSON.stringify(seen)).not.toContain(theirs);
      expect(await getTicket(ticketDeps(h, own), theirs)).toBeNull();
    });
  });
});
