import { lessons } from '@desk/database/schemas/lessons.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { moveMatchingTickets, previewMatchingMove } from '@desk/domain/project-move.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { addComment, getTicket, getTicketHistory, searchTickets, updateFields } from '@desk/domain/tickets.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { insertUser } from '@tests/foundation.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const NAME = 'Mustermann';
const BORN = '1984-03-12';
const TITLE = `Login fails for Herr ${NAME} born ${BORN}`;
const TYPED = 'Herr Mustermann called about it.';

const NEWEST = { sort: 'created', direction: 'desc', limit: 50, offset: 0 } as const;

type World = { deps: TicketDeps; actor: TicketActor; key: string; issue: number };

async function mirroredTicket(h: WatcherHarness): Promise<World> {
  await h.db.update(projects).set({ privacy: 'standard', repos: ['acme/shop'] });
  await insertProjects(h, [{ key: 'WARD', name: 'ward', isDefault: false, repos: [] }]);
  await h.db.update(projects).set({ privacy: 'healthcare-de' }).where(eq(projects.key, 'WARD'));
  const issue = h.fake.seedIssue({ title: TITLE, body: 'b', labels: ['bug', `born ${BORN}`] });
  await h.mirror().pass();
  const [ticket] = await h.db.select({ key: tickets.key }).from(tickets).where(eq(tickets.githubRepo, 'acme/shop'));
  if (ticket === undefined) throw new Error('the issue was not imported');
  const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
  const events = createTicketEvents({ onListenerError: () => undefined });
  return {
    deps: { db: h.db, clock: h.clock, ids: h.ids, events, access: SYSTEM_ACCESS },
    actor: { kind: 'user', userId, via: 'ui', canForce: true },
    key: ticket.key,
    issue: issue.number,
  };
}

async function held(h: WatcherHarness, key: string) {
  const [ticket] = await h.db.select().from(tickets).where(eq(tickets.key, key));
  if (ticket === undefined) throw new Error(`no ticket ${key}`);
  const comments = await h.db
    .select({ body: ticketComments.body })
    .from(ticketComments)
    .where(eq(ticketComments.ticketId, ticket.id));
  return {
    title: ticket.title,
    labels: ticket.githubLabels.join(' | '),
    comments: comments.map((comment) => comment.body),
  };
}

async function shownHistory(world: World): Promise<string> {
  const history = await getTicketHistory(world.deps, world.key, { limit: 100, offset: 0 });
  return JSON.stringify(history);
}

async function move(world: World, project: string) {
  const moved = await updateFields(world.deps, { key: world.key, patch: { project }, actor: world.actor });
  if (moved.status !== 'updated') throw new Error(`move: ${moved.status}`);
}

describe('a move to a stricter project cleans what the desk took from GitHub', () => {
  test.concurrent('the title, the labels, the history of the title and what search finds', async () => {
    await withWatcher(async (h) => {
      const world = await mirroredTicket(h);
      await addComment(world.deps, {
        key: world.key,
        body: TYPED,
        kind: 'comment',
        actor: world.actor,
      });
      const before = await held(h, world.key);
      expect(before.title).toBe(TITLE);
      expect(before.labels).toContain(BORN);
      expect(await shownHistory(world)).toContain(NAME);

      await move(world, 'WARD');

      const after = await held(h, world.key);
      expect(after.title).not.toContain(NAME);
      expect(after.title).not.toContain(BORN);
      expect(after.title).toContain('Login fails');
      expect(after.labels).not.toContain(BORN);
      expect(after.labels).toContain('bug');
      const history = await shownHistory(world);
      expect(history).not.toContain(NAME);
      expect(history).not.toContain(BORN);
      expect(after.comments).toContain(TYPED);
      const found = await searchTickets(world.deps, { ...NEWEST, text: NAME });
      expect(found.total).toBe(0);
      const detail = await getTicket(world.deps, world.key);
      expect(JSON.stringify([detail?.title, detail?.githubLabels, detail?.history])).not.toContain(NAME);
    });
  });

  test.concurrent('a title a person wrote stays; the GitHub title it replaced is cleaned', async () => {
    await withWatcher(async (h) => {
      const world = await mirroredTicket(h);
      const own = `Login of Herr ${NAME} is broken`;
      await updateFields(world.deps, { key: world.key, patch: { title: own }, actor: world.actor });

      await move(world, 'WARD');

      const after = await held(h, world.key);
      expect(after.title).toBe(own);
      const history = await shownHistory(world);
      expect(history).not.toContain(BORN);
      expect(history).toContain(own);
    });
  });

  test.concurrent('a move to a weaker or equal project rewrites nothing', async () => {
    await withWatcher(async (h) => {
      const world = await mirroredTicket(h);
      await h.db.update(projects).set({ privacy: 'off' }).where(eq(projects.key, 'WARD'));
      const before = await held(h, world.key);

      await move(world, 'WARD');

      const after = await held(h, world.key);
      expect(after.title).toBe(before.title);
      expect(after.labels).toBe(before.labels);
    });
  });
});

async function sharedWithStricter(h: WatcherHarness): Promise<World> {
  const world = await mirroredTicket(h);
  await h.db
    .update(projects)
    .set({ repos: ['acme/shop'], repoIssues: { 'acme/shop': 'labelled' }, issueLabels: ['bug'] })
    .where(eq(projects.key, 'WARD'));
  return world;
}

async function bulkMove(world: World) {
  const preview = await previewMatchingMove(world.deps, { project: 'WARD', includeFinished: false });
  if (preview.status !== 'ok') throw new Error(preview.status);
  const result = await moveMatchingTickets(world.deps, {
    project: 'WARD',
    includeFinished: false,
    closeTickets: false,
    digest: preview.preview.digest,
    actor: world.actor,
  });
  return { preview: preview.preview, result };
}

describe('moving the matching tickets to a stricter project', () => {
  test.concurrent('the preview says it is stricter and the move cleans title, labels, history and search', async () => {
    await withWatcher(async (h) => {
      const world = await sharedWithStricter(h);
      await addComment(world.deps, { key: world.key, body: TYPED, kind: 'comment', actor: world.actor });

      const { preview, result } = await bulkMove(world);

      expect(preview).toMatchObject({ count: 1, stricter: true });
      expect(result).toMatchObject({ status: 'moved', moved: 1 });
      const after = await held(h, world.key);
      expect(after.title).not.toContain(NAME);
      expect(after.title).not.toContain(BORN);
      expect(after.labels).not.toContain(BORN);
      expect(after.labels).toContain('bug');
      expect(after.comments).toContain(TYPED);
      const history = await shownHistory(world);
      expect(history).not.toContain(NAME);
      expect(history).not.toContain(BORN);
      expect((await searchTickets(world.deps, { ...NEWEST, text: NAME })).total).toBe(0);
      h.clock.advance(60_000);
      h.fake.humanUpdateIssue(world.issue, { body: 'edited' });
      await h.mirror().pass();
      expect((await held(h, world.key)).title).not.toContain(NAME);
    });
  });

  test.concurrent('the title of a harvested fix is kept only when the stricter profile allows it', async () => {
    await withWatcher(async (h) => {
      const world = await sharedWithStricter(h);
      const [ticket] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, world.key));
      if (ticket === undefined) throw new Error('no ticket');
      await h.db.insert(lessons).values({
        id: h.ids.generate(),
        ticketId: ticket.id,
        fingerprintRef: 'ed-0000000000000000',
        fixPrNumber: 9,
        fixPrTitle: `Fix ${TITLE}`,
        fixPaths: [],
        computedVerdict: 'no_prediction',
        verdict: 'no_prediction',
        closedAt: h.clock.nowDate(),
        createdAt: h.clock.nowDate(),
        createdBy: 'system',
      });

      await bulkMove(world);

      const [lesson] = await h.db.select({ title: lessons.fixPrTitle }).from(lessons);
      expect(lesson?.title).toBeNull();
      expect(lesson?.title ?? '').not.toContain(NAME);
      expect(lesson?.title ?? '').not.toContain(BORN);
    });
  });
});
