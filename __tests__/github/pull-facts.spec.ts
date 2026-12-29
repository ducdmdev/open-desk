import { projects } from '@desk/database/schemas/projects.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createProject, updateProject } from '@desk/domain/projects.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { createTicket, getTicket, listTickets, updateFields } from '@desk/domain/tickets.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { insertUser } from '@tests/foundation.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const REPO = 'acme/shop';
const NAME = 'Mustermann';
const NAMED = `fix: Herr ${NAME} cannot pay`;
const NAMED_CHECK = `smoke test for Herr ${NAME}`;
const MINUTE_MS = 60_000;
const NEWEST = { sort: 'created', direction: 'desc', limit: 50, offset: 0 } as const;

function ticketDeps(h: WatcherHarness): TicketDeps {
  return {
    db: h.db,
    clock: h.clock,
    ids: h.ids,
    events: createTicketEvents({ onListenerError: () => undefined }),
    access: SYSTEM_ACCESS,
  };
}

async function setUp(h: WatcherHarness, privacy: PrivacyProfile = 'standard'): Promise<void> {
  await h.db.update(projects).set({ privacy, repos: [REPO] });
}

async function ward(h: WatcherHarness, repos: string[] = []): Promise<void> {
  await insertProjects(h, [{ key: 'WARD', name: 'ward', isDefault: false, repos: [] }]);
  await h.db
    .update(projects)
    .set({ privacy: 'healthcare-de', repos, repoIssues: Object.fromEntries(repos.map((repo) => [repo, 'off'])) })
    .where(eq(projects.key, 'WARD'));
}

async function issueTicket(h: WatcherHarness, title = 'Checkout fails'): Promise<{ number: number; key: string }> {
  const issue = h.fake.seedIssue({ title, body: 'b' });
  await h.mirror().pass();
  const [row] = await h.db
    .select({ key: tickets.key })
    .from(tickets)
    .where(eq(tickets.githubIssueNumber, issue.number));
  if (row === undefined) throw new Error('the issue was not mirrored');
  h.clock.advance(MINUTE_MS);
  return { number: issue.number, key: row.key };
}

async function readAll(h: WatcherHarness): Promise<void> {
  await h.mirror().pass();
  await h.evidence().pass();
}

async function pullLink(h: WatcherHarness, key: string) {
  const detail = await getTicket(ticketDeps(h), key);
  const link = detail?.links.find((candidate) => candidate.kind === 'pr');
  if (link === undefined) throw new Error(`${key} links no pull request`);
  return link;
}

async function listedPull(h: WatcherHarness, key: string) {
  const { tickets: listed } = await listTickets(ticketDeps(h), NEWEST);
  return listed.find((ticket) => ticket.key === key)?.pullRequest ?? null;
}

async function storedPulls(h: WatcherHarness) {
  return h.db.select().from(pullEvidence).orderBy(pullEvidence.number);
}

function failing(names: readonly string[]) {
  return { runs: names.map((name) => ({ name, status: 'completed', conclusion: 'failure' })) };
}

describe('what the desk keeps of an open pull request', () => {
  test.concurrent('its title, its author and the names of the checks that failed', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const { number, key } = await issueTicket(h);
      const pull = h.fake.seedPull({
        title: 'fix: keep the basket',
        body: `Fixes #${number}`,
        files: [],
        merged: false,
        author: 'bob',
      });
      h.fake.setChecks(pull.headSha, {
        statuses: [
          { context: 'ci/build', state: 'failure' },
          { context: 'coverage', state: 'success' },
        ],
        runs: [
          { name: 'unit', status: 'completed', conclusion: 'failure' },
          { name: 'ci/build', status: 'completed', conclusion: 'failure' },
          { name: 'lint', status: 'completed', conclusion: 'success' },
        ],
      });

      await readAll(h);

      const link = await pullLink(h, key);
      const facts = { title: 'fix: keep the basket', author: { login: 'bob', person: null } };
      expect(link).toMatchObject({ ...facts, state: 'open' });
      expect(link.evidence).toMatchObject({
        ...facts,
        failing: ['ci/build', 'unit'],
        staleSince: null,
        staleReason: null,
        checks: { verdict: 'failure', failed: 3, passed: 2 },
      });
      expect(await listedPull(h, key)).toEqual(link.evidence);
    });
  });

  test.concurrent('at most 10 names of failed checks, each cut after 100 characters', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const { number, key } = await issueTicket(h);
      const pull = h.fake.seedPull({ title: 't'.repeat(260), body: `Fixes #${number}`, files: [], merged: false });
      h.fake.setChecks(pull.headSha, failing(Array.from({ length: 12 }, (_, i) => `job-${i} ${'x'.repeat(120)}`)));

      await readAll(h);

      const { evidence, title } = await pullLink(h, key);
      expect(title).toHaveLength(200);
      expect(evidence?.failing).toHaveLength(10);
      expect(evidence?.failing.map((name) => name.length)).toEqual(Array(10).fill(100));
      expect(evidence?.failing[0]).toMatch(/^job-0 x+\.\.\.$/);
      expect(evidence?.failing[9]).toMatch(/^job-9 /);
    });
  });

  test.concurrent('a name with personal data is hidden before it is stored under healthcare-de', async () => {
    await withWatcher(async (h) => {
      await setUp(h, 'healthcare-de');
      const { number, key } = await issueTicket(h);
      const pull = h.fake.seedPull({ title: NAMED, body: `Fixes #${number}`, files: [], merged: false });
      h.fake.setChecks(pull.headSha, failing([NAMED_CHECK]));

      await readAll(h);

      const [stored] = await storedPulls(h);
      expect(stored?.title).toContain('cannot pay');
      expect(JSON.stringify([stored?.title, stored?.failingChecks, await pullLink(h, key)])).not.toContain(NAME);
    });
  });

  test.concurrent(
    'a title and check names are kept and sent as the strictest profile of the projects of the repository leaves them',
    async () => {
      await withWatcher(async (h) => {
        await setUp(h, 'off');
        await ward(h, [REPO]);
        const { number, key } = await issueTicket(h);
        const pull = h.fake.seedPull({ title: NAMED, body: `Fixes #${number}`, files: [], merged: false });
        h.fake.setChecks(pull.headSha, failing([NAMED_CHECK]));

        await readAll(h);

        const [stored] = await storedPulls(h);
        const link = await pullLink(h, key);
        expect(JSON.stringify([stored?.title, stored?.failingChecks])).not.toContain(NAME);
        expect(JSON.stringify([link.title, link.evidence])).not.toContain(NAME);
        expect(link.evidence?.title).toContain('cannot pay');
        expect(link.evidence?.failing[0]).toContain('smoke test');
      });
    },
  );

  test.concurrent('a ticket is sent them through the rules of its own project once more', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      await ward(h);
      const made = await createTicket(ticketDeps(h), {
        source: 'desk',
        fields: { title: 'Payment' },
        actor: SYSTEM_JOB_ACTOR,
        project: { key: 'WARD' },
      });
      if (made.status !== 'created') throw new Error(made.status);
      const { key } = made.ticket;
      const pull = h.fake.seedPull({ title: `${key}: ${NAMED}`, files: [], merged: false });
      h.fake.setChecks(pull.headSha, failing([NAMED_CHECK]));

      await readAll(h);

      const [stored] = await storedPulls(h);
      const link = await pullLink(h, key);
      expect(stored?.title).toContain(NAME);
      expect(stored?.failingChecks).toEqual([NAMED_CHECK]);
      expect(JSON.stringify([link.title, link.evidence, await listedPull(h, key)])).not.toContain(NAME);
    });
  });

  test.concurrent('a project whose profile becomes stricter neither shows nor keeps the old ones', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const { number, key } = await issueTicket(h);
      const pull = h.fake.seedPull({ title: NAMED, body: `Fixes #${number}`, files: [], merged: false });
      h.fake.setChecks(pull.headSha, failing([NAMED_CHECK]));
      await readAll(h);
      expect((await storedPulls(h))[0]?.title).toContain(NAME);

      const [desk] = await h.db.select().from(projects).where(eq(projects.key, 'DESK'));
      const changed = await updateProject(
        { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS, log: h.log },
        { key: 'DESK', revision: desk?.revision ?? 0, privacy: 'healthcare-de' },
        SYSTEM_JOB_ACTOR,
      );

      expect(changed.status).toBe('updated');
      const [stored] = await storedPulls(h);
      expect(JSON.stringify([stored?.title, stored?.failingChecks])).not.toContain(NAME);
      const link = await pullLink(h, key);
      expect(JSON.stringify([link.title, link.evidence])).not.toContain(NAME);
    });
  });

  test.concurrent('a stricter project that joins the repository cleans what is kept of it', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const { number } = await issueTicket(h);
      h.fake.seedPull({ title: NAMED, body: `Fixes #${number}`, files: [], merged: false });
      await readAll(h);

      const created = await createProject(
        { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
        { key: 'WARD', name: 'ward', privacy: 'healthcare-de', repos: [{ repo: REPO, issues: 'off' }] },
        SYSTEM_JOB_ACTOR,
      );

      expect(created.status).toBe('created');
      expect((await storedPulls(h))[0]?.title).not.toContain(NAME);
    });
  });

  test.concurrent('a ticket that moves into a stricter project takes cleaned ones with it', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      await ward(h);
      const { number, key } = await issueTicket(h);
      const pull = h.fake.seedPull({ title: NAMED, body: `Fixes #${number}`, files: [], merged: false });
      h.fake.setChecks(pull.headSha, failing([NAMED_CHECK]));
      await readAll(h);
      const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });

      const moved = await updateFields(ticketDeps(h), {
        key,
        patch: { project: 'WARD' },
        actor: { kind: 'user', userId, via: 'ui', canForce: true },
      });

      expect(moved.status).toBe('updated');
      const [stored] = await storedPulls(h);
      expect(JSON.stringify([stored?.title, stored?.failingChecks])).not.toContain(NAME);
      expect(stored?.title).toContain('cannot pay');
    });
  });
});

describe('who opened a pull request', () => {
  test.concurrent('is a person of the desk only by a verified login, also of somebody locked out since', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const alice = await insertUser(h.auth, { login: 'alice', role: 'member', verified: true });
      await h.db.update(users).set({ displayName: 'Alice Liddell' }).where(eq(users.id, alice));
      const dana = await insertUser(h.auth, { login: 'dana', role: 'member', verified: true });
      await insertUser(h.auth, { login: 'bob', role: 'member' });
      const emil = await insertUser(h.auth, { login: 'emil', role: 'member', verified: true, disabled: true });
      const keys: string[] = [];
      for (const author of ['Alice', 'dana', 'bob', 'mallory', 'emil', 'dependabot[bot]']) {
        const { number, key } = await issueTicket(h, author);
        h.fake.seedPull({ title: author, body: `Fixes #${number}`, files: [], merged: false, author });
        keys.push(key);
      }

      await h.mirror().pass();

      const authors = await Promise.all(keys.map(async (key) => (await pullLink(h, key)).author));
      expect(authors).toEqual([
        { login: 'Alice', person: { id: alice, name: 'Alice Liddell' } },
        { login: 'dana', person: { id: dana, name: 'dana' } },
        { login: 'bob', person: null },
        { login: 'mallory', person: null },
        { login: 'emil', person: { id: emil, name: 'emil' } },
        { login: 'dependabot[bot]', person: null },
      ]);
    });
  });
});

describe('what the desk keeps of a pull request after it is over', () => {
  test.concurrent('title and author of one a ticket links, also when it was first seen merged or closed', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const merged = await issueTicket(h, 'merged');
      const closed = await issueTicket(h, 'closed');
      h.fake.seedPull({ title: 'the fix', body: `Fixes #${merged.number}`, files: [], author: 'bob' });
      h.fake.seedPull({
        title: 'given up',
        body: `Fixes #${closed.number}`,
        files: [],
        merged: false,
        state: 'closed',
        author: 'carol',
      });
      h.fake.seedPull({ title: 'nobody links it', files: [] });

      await h.mirror().pass();

      expect(await pullLink(h, merged.key)).toMatchObject({
        state: 'merged',
        title: 'the fix',
        author: { login: 'bob' },
        evidence: null,
      });
      expect(await pullLink(h, closed.key)).toMatchObject({
        state: 'closed',
        title: 'given up',
        author: { login: 'carol' },
        evidence: null,
      });
      expect((await storedPulls(h)).map((row) => row.title)).toEqual(['the fix', 'given up']);
    });
  });

  test.concurrent('an open one that is merged keeps them, and a new title of it replaces the old one', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const { number, key } = await issueTicket(h);
      const pull = h.fake.seedPull({ title: 'first', body: `Fixes #${number}`, files: [], merged: false });
      await readAll(h);
      h.clock.advance(MINUTE_MS);
      h.fake.humanUpdatePull(pull.number, { title: 'second', merged: true });

      await h.mirror().pass();

      expect(await pullLink(h, key)).toMatchObject({ state: 'merged', title: 'second' });
    });
  });
});

describe('a pull request the desk kept before it kept titles', () => {
  const reads = (h: WatcherHarness, number: number) =>
    h.fake.calls.filter((call) => call.method === 'GET' && call.path === `/repos/${REPO}/pulls/${number}`).length;
  const forgetTitles = (h: WatcherHarness) =>
    h.db.update(pullEvidence).set({ title: null, authorLogin: null, pullFetchedAt: null, failingChecks: [] });

  test.concurrent('gets title and author once, with its next refresh, without a change on GitHub', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const { number, key } = await issueTicket(h);
      const pull = h.fake.seedPull({
        title: 'old pull',
        body: `Fixes #${number}`,
        files: [],
        merged: false,
        author: 'bob',
      });
      h.fake.setChecks(pull.headSha, failing(['unit']));
      await h.mirror().pass();
      await forgetTitles(h);

      await h.evidence().pass();
      h.clock.advance(6 * MINUTE_MS);
      await h.evidence().pass();

      expect(await pullLink(h, key)).toMatchObject({
        title: 'old pull',
        author: { login: 'bob' },
        evidence: { failing: ['unit'] },
      });
      expect(reads(h, pull.number)).toBe(1);
    });
  });

  test.concurrent('a merged one that a ticket links gets them too, one that no ticket links is not read', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const { number, key } = await issueTicket(h);
      const linked = h.fake.seedPull({ title: 'merged long ago', body: `Fixes #${number}`, files: [], author: 'bob' });
      const loose = h.fake.seedPull({ title: 'unlinked', files: [], merged: false });
      await readAll(h);
      h.clock.advance(MINUTE_MS);
      h.fake.humanUpdatePull(loose.number, { merged: true });
      await h.mirror().pass();
      await forgetTitles(h);

      h.clock.advance(6 * MINUTE_MS);
      await h.evidence().pass();

      expect(await pullLink(h, key)).toMatchObject({ state: 'merged', title: 'merged long ago' });
      expect([reads(h, linked.number), reads(h, loose.number)]).toEqual([1, 0]);
    });
  });
});

describe('check and review results that are too old', () => {
  test.concurrent('stay unknown and say since when, and why the desk could not read them', async () => {
    await withWatcher(async (h) => {
      await setUp(h);
      const { number, key } = await issueTicket(h);
      const pull = h.fake.seedPull({ title: 'slow', body: `Fixes #${number}`, files: [], merged: false });
      h.fake.setChecks(pull.headSha, failing(['unit']));
      await readAll(h);
      const readAt = h.clock.now().toString();

      h.clock.advance(31 * MINUTE_MS);
      const old = (await pullLink(h, key)).evidence;
      h.fake.failWith(502, { match: `GET /repos/${REPO}/commits/${pull.headSha}/status` });
      await h.evidence().pass();
      const failed = (await pullLink(h, key)).evidence;

      expect(old).toMatchObject({
        failing: [],
        checks: { verdict: 'unknown' },
        staleSince: readAt,
        staleReason: null,
      });
      expect(failed).toMatchObject({
        checks: { verdict: 'unknown' },
        reviews: { decision: 'none' },
        staleSince: readAt,
        staleReason: 'checks_http_502',
      });
    });
  });
});
