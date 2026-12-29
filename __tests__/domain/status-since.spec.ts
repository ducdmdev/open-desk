import type { DeskDb } from '@desk/database/schema.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { linkPull, type PullLinkInput } from '@desk/domain/pr-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { readTrackingRules, replaceTrackingRules } from '@desk/domain/release-tracking-rules.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { liveFixes } from '@desk/domain/ticket-fixes.ts';
import { addComment, createTicket, moveTicket, updateFields } from '@desk/domain/tickets.ts';
import { deleteStatus, loadWorkflow, replaceWorkflow } from '@desk/domain/workflow.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { adminActor, moveTo, TARGETS, ticketIn } from '@tests/fixtures/move-world.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { withRelease } from '@tests/fixtures/release-harness.ts';
import { createTestDatabase, insertErrorSource, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { withWatcher } from '@tests/github/harness.ts';
import { eq, sql } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, test } from 'vitest';

const REPO = 'acme/shop';
const START = Temporal.Instant.from('2026-11-13T10:00:00Z');
const HOUR_MS = 3_600_000;

type World = {
  db: DeskDb;
  clock: MutableClock;
  deps: TicketDeps;
  person: TicketActor;
  ingest(naturalKey: string): Promise<void>;
  later(): string;
};

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const clock = mutableClock(auth.clock, START);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    const userId = await insertUser(auth, { login: 'alice', role: 'admin' });
    await insertErrorSource({ ...auth, clock }, 'dev');
    const ingestDeps = { ...deps, redact, fingerprint, sourceKinds: auth.sourceKinds };
    await run({
      db: auth.db,
      clock,
      deps,
      person: { kind: 'user', userId, via: 'ui', canForce: true },
      ingest: async (naturalKey) => {
        const result = await ingestEvents(ingestDeps, {
          errorSourceKey: 'dev',
          events: [erroredSpanEvent({ naturalKey, occurredAt: clock.nowIso(), traceId: naturalKey.padEnd(32, '0') })],
        });
        if (result.status !== 'ok') throw new Error(`ingest: ${result.status}`);
      },
      later: () => {
        clock.advance(HOUR_MS);
        return clock.nowIso();
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function stored(world: Pick<World, 'db'>): Promise<Map<string, { since: string; history: string }>> {
  const rows = await world.db.execute<{ key: string; since: string; history: string }>(sql`
    SELECT t.key,
      t.status_since AS since,
      coalesce(
        (SELECT max(h.created_at) FROM ticket_history h WHERE h.ticket_id = t.id AND h.field = 'status'),
        t.created_at
      ) AS history
    FROM tickets t ORDER BY t.key`);
  const instant = (value: string) => Temporal.Instant.from(value.replace(' ', 'T')).toString();
  return new Map([...rows].map((row) => [row.key, { since: instant(row.since), history: instant(row.history) }]));
}

async function since(world: World, key: string): Promise<string> {
  const row = (await stored(world)).get(key);
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.since;
}

function mismatches(rows: Map<string, { since: string; history: string }>) {
  return [...rows].filter(([, row]) => row.since !== row.history);
}

async function statusKeyOf(world: Pick<World, 'db'>, key: string): Promise<string> {
  const [row] = await world.db.execute<{ status: string }>(
    sql`SELECT s.key AS status FROM tickets t JOIN workflow_statuses s ON s.id = t.status_id WHERE t.key = ${key}`,
  );
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.status;
}

async function trackReleases(world: World): Promise<void> {
  const listed = await listReleaseEnvironments({ db: world.db, clock: world.clock, access: SYSTEM_ACCESS });
  await holdRepos(world.db, [REPO], { name: 'shop' });
  const saved = await saveEnvironments(
    { db: world.db, clock: world.clock, ids: world.deps.ids, access: SYSTEM_ACCESS },
    listed.map((view) => ({
      ...inputOf(view),
      versionUrl: `https://${view.key}.example.test/api/config`,
      repo: REPO,
      enabled: true,
    })),
  );
  if (saved.status !== 'ok') throw new Error(`track releases: ${saved.status}`);
}

function pull(key: string, number: number, overrides: Partial<PullLinkInput> & { state: PullLinkInput['state'] }) {
  return {
    repo: REPO,
    number,
    url: `https://github.com/${REPO}/pull/${number}`,
    headSha: 'a'.repeat(40),
    targets: [],
    ticketRefs: [{ key, fixing: true }],
    merge: null,
    ...overrides,
  } satisfies PullLinkInput;
}

async function ticket(world: World, title: string): Promise<{ id: string; key: string }> {
  const made = await createTicket(world.deps, { source: 'desk', fields: { title }, actor: world.person });
  if (made.status !== 'created') throw new Error(`createTicket: ${made.status}`);
  return { id: made.ticket.id, key: made.ticket.key };
}

async function move(world: World, key: string, to: string, actor: TicketActor = world.person): Promise<void> {
  const moved = await moveTicket(world.deps, { key, to, force: true, comment: null, actor });
  if (moved.status !== 'moved') throw new Error(`move ${key} to ${to}: ${moved.status}`);
}

describe('statusSince', () => {
  test.concurrent(
    'is the time of the newest status change, however the status changed, and otherwise of the creation',
    async ({ expect }) => {
      await withWorld(async (world) => {
        const byHand = await ticket(world, 'moved by hand');
        const pulled = await ticket(world, 'moved by pull requests');
        const ruled = await ticket(world, 'closed by a tracking rule');
        const parked = await ticket(world, 'in a status that is deleted');
        await world.ingest('first');
        const erroring = 'DESK-5';
        expect(await since(world, byHand.key)).toBe(START.toString());
        expect(mismatches(await stored(world))).toEqual([]);

        const moved = world.later();
        await move(world, byHand.key, 'ready');
        expect(await since(world, byHand.key)).toBe(moved);

        world.later();
        const same = await moveTicket(world.deps, {
          key: byHand.key,
          to: 'ready',
          force: false,
          comment: 'still here',
          actor: world.person,
        });
        expect(same.status).toBe('unchanged');
        await updateFields(world.deps, { key: byHand.key, patch: { title: 'renamed' }, actor: world.person });
        await addComment(world.deps, { key: byHand.key, body: 'a note', kind: 'comment', actor: world.person });
        expect(await since(world, byHand.key)).toBe(moved);

        const opened = world.later();
        await linkPull(world.deps, pull(pulled.key, 9001, { state: 'open' }));
        expect(await statusKeyOf(world, pulled.key)).toBe('in-review');
        expect(await since(world, pulled.key)).toBe(opened);

        await trackReleases(world);
        const merged = world.later();
        await linkPull(
          world.deps,
          pull(pulled.key, 9001, {
            state: 'merged',
            merge: { mergeSha: 'c'.repeat(40), mergedAt: world.clock.nowDate() },
          }),
        );
        expect(await statusKeyOf(world, pulled.key)).toBe('fix-merged');
        expect(await since(world, pulled.key)).toBe(merged);

        const deployed = world.later();
        const [dev] = await listReleaseEnvironments({ db: world.db, clock: world.clock, access: SYSTEM_ACCESS });
        if (dev === undefined) throw new Error('no environment');
        await recordDeployment(world.deps, {
          ticketId: pulled.id,
          environmentId: dev.id,
          version: '1.2.0',
          deployedAt: world.clock.nowDate(),
          fixIds: (await liveFixes(world.db, pulled.id)).map((fix) => fix.id),
          mode: 'apply',
        });
        expect(await statusKeyOf(world, pulled.key)).toBe('ready-on-dev');
        expect(await since(world, pulled.key)).toBe(deployed);

        await move(world, ruled.key, 'fix-merged');
        const tracked = world.later();
        const rules = await readTrackingRules(world.deps);
        const saved = await replaceTrackingRules(world.deps, {
          revision: rules.revision,
          rules: [{ outcome: 'untracked', labels: [], sources: ['desk'], types: [], repos: [], note: null }],
          actor: world.person,
          closeTickets: true,
        });
        expect(saved.status).toBe('ok');
        expect(await statusKeyOf(world, ruled.key)).toBe('closed');
        expect(await since(world, ruled.key)).toBe(tracked);

        await move(world, erroring, 'closed');
        const seenAgain = world.later();
        await world.ingest('again');
        expect(await statusKeyOf(world, erroring)).toBe('backlog');
        expect(await since(world, erroring)).toBe(seenAgain);

        await move(world, parked.key, 'ready');
        const deleted = world.later();
        const removed = await deleteStatus(world.deps, { key: 'ready', moveTo: 'backlog', actor: world.person });
        expect(removed.status).toBe('deleted');
        expect(await statusKeyOf(world, parked.key)).toBe('backlog');
        expect(await since(world, parked.key)).toBe(deleted);

        expect(mismatches(await stored(world))).toEqual([]);
      });
    },
  );

  test.concurrent('moves when a ticket changes its project and has to stand elsewhere', async ({ expect }) => {
    await withRelease(async (h) => {
      await h.configure();
      await TARGETS.BARE(h);
      const actor = await adminActor(h);
      const held = await ticketIn(h, 'ready-on-dev', 1);
      h.clock.advance(HOUR_MS);
      const movedAt = h.clock.nowIso();

      await moveTo(h, held.key, 'BARE', actor);

      expect(await h.statusOf(held.key)).toBe('closed');
      const rows = await stored({ db: h.db });
      expect(rows.get(held.key)?.since).toBe(movedAt);
      expect(mismatches(rows)).toEqual([]);
    });
  });

  test.concurrent('moves when the GitHub issue of a ticket closes and opens again', async ({ expect }) => {
    await withWatcher(async (h) => {
      const watcher = h.watcher({ mirror: h.mirror(), options: { mirrorIntervalMs: 5_000, syncIntervalMs: 5_000 } });
      h.fake.seedIssue({ title: 'Checkout fails', body: 'steps', labels: ['bug'] });
      const pass = async () => {
        h.clock.advance(5 * 60_000);
        await watcher.tick();
        return h.clock.now();
      };
      await pass();
      await pass();
      const [key] = [...(await stored({ db: h.db })).keys()];
      if (key === undefined) throw new Error('the issue made no ticket');

      h.fake.humanSetState(1, 'closed');
      const closed = await pass();
      const afterClose = await stored({ db: h.db });
      expect(await statusKeyOf({ db: h.db }, key)).toBe('closed');
      expect(
        Temporal.Instant.compare(Temporal.Instant.from(afterClose.get(key)?.since ?? ''), closed),
      ).toBeLessThanOrEqual(0);
      expect(mismatches(afterClose)).toEqual([]);

      h.fake.humanSetState(1, 'open');
      await pass();
      const afterReopen = await stored({ db: h.db });
      expect(await statusKeyOf({ db: h.db }, key)).toBe('backlog');
      expect(mismatches(afterReopen)).toEqual([]);
      expect(afterReopen.get(key)?.since).not.toBe(afterClose.get(key)?.since);
    });
  });

  test.concurrent('does not move when the workflow changes what a status means', async ({ expect }) => {
    await withWorld(async (world) => {
      const held = await ticket(world, 'waits in a status that becomes done');
      const moved = world.later();
      await move(world, held.key, 'in-progress');
      world.later();
      const workflow = await loadWorkflow(world.db);
      const replaced = await replaceWorkflow(world.deps, {
        revision: workflow.revision,
        statuses: workflow.statuses.map(({ key, name, category, color, isInitial, isTerminal, lifecycleRole }) => ({
          key,
          name,
          category: key === 'in-progress' ? ('done' as const) : category,
          color,
          isInitial,
          isTerminal,
          lifecycleRole,
        })),
        transitions: workflow.transitions.map(({ from, to, name }) => ({ from, to, name })),
        actor: world.person,
      });
      expect(replaced.status).toBe('ok');
      const [closed] = await world.db
        .select({ category: workflowStatuses.category })
        .from(workflowStatuses)
        .where(eq(workflowStatuses.key, 'in-progress'));
      expect(closed?.category).toBe('done');
      expect(await since(world, held.key)).toBe(moved);
      expect(mismatches(await stored(world))).toEqual([]);
    });
  });
});
