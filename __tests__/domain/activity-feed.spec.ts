import { readdirSync, readFileSync } from 'node:fs';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import {
  type ActivityPage,
  type ActivityRequest,
  HISTORY_FIELD_SIDES,
  loadActivity,
} from '@desk/domain/activity-feed.ts';
import { ActivityCursorInput } from '@desk/domain/activity-input.ts';
import { attachTicket } from '@desk/domain/canonical-tickets.ts';
import { setFingerprintMuted } from '@desk/domain/fingerprints.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { linkPull, type PullLinkInput } from '@desk/domain/pr-links.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { addAttachment, removeAttachment } from '@desk/domain/ticket-attachments.ts';
import {
  createTicketEvents,
  GITHUB_MIRROR_ACTOR,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { liveFixes } from '@desk/domain/ticket-fixes.ts';
import { addTicketRelation } from '@desk/domain/ticket-relations.ts';
import { loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import {
  addComment,
  addLink,
  askPerson,
  createTicket,
  editComment,
  findTicketId,
  getTicketHistory,
  getTicketView,
  moveTicket,
  PATCHABLE_FIELDS,
  setTicketAssignees,
  updateFields,
} from '@desk/domain/tickets.ts';
import { loadWorkflow, replaceWorkflow } from '@desk/domain/workflow.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { createFakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertErrorSource, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { and, eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const REPO = 'acme/shop';
const START = Temporal.Instant.from('2026-11-20T12:00:00Z');
const HOUR = 3_600_000;
const PULL_URL = `https://github.com/${REPO}/pull/74321`;

type Person = 'alice' | 'bob';

type World = {
  deps: TicketDeps;
  clock: MutableClock;
  id: Record<Person, string>;
  actor(person: Person, via?: TicketActor['via']): TicketActor;
  file(title: string, person?: Person, project?: string): Promise<string>;
  move(key: string, to: string, actor?: TicketActor): Promise<void>;
  comment(key: string, body: string, actor?: TicketActor): Promise<string>;
  read(request?: Partial<ActivityRequest>, access?: ProjectAccess): Promise<ActivityPage>;
  result(request?: Partial<ActivityRequest>): ReturnType<typeof loadActivity>;
  report(naturalKey: string): Promise<void>;
  later(ms?: number): void;
  attach(key: string, fileName: string, person?: Person): Promise<string>;
  detach(key: string, attachmentId: string): Promise<void>;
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
    await insertErrorSource({ ...auth, clock }, 'dev');
    const id = {
      alice: await insertUser({ ...auth, clock }, { login: 'alice', role: 'admin', internalTeam: true }),
      bob: await insertUser({ ...auth, clock }, { login: 'bob', role: 'member', internalTeam: true }),
    };
    await auth.db.update(users).set({ displayName: 'Bob Miller' }).where(eq(users.id, id.bob));
    const actor = (person: Person, via: TicketActor['via'] = 'ui'): TicketActor => ({
      kind: 'user',
      userId: id[person],
      via,
      canForce: true,
    });
    const attachments = {
      db: auth.db,
      clock,
      ids: auth.ids,
      store: createFakeAttachmentStore(),
      limits: { maxBytes: 1_048_576, perTicket: 9 },
      redact,
      access: SYSTEM_ACCESS,
    };
    const ingestDeps = { ...deps, redact, fingerprint, sourceKinds: auth.sourceKinds };
    const result = (request: Partial<ActivityRequest> = {}, access: ProjectAccess = SYSTEM_ACCESS) =>
      loadActivity(
        { ...deps, access },
        {
          userId: id.alice,
          since: null,
          project: null,
          by: null,
          limit: 50,
          cursor: null,
          githubVisible: true,
          ...request,
        },
      );
    await run({
      deps,
      clock,
      id,
      actor,
      later: (ms = HOUR) => clock.advance(ms),
      result,
      read: async (request, access) => {
        const found = await result(request, access);
        if (found.status !== 'ok') throw new Error(`activity: ${found.status}`);
        return found.page;
      },
      file: async (title, person = 'alice', project) => {
        const made = await createTicket(deps, {
          source: 'desk',
          fields: { title },
          actor: actor(person),
          ...(project === undefined ? {} : { project: { key: project } }),
        });
        if (made.status !== 'created') throw new Error(`createTicket: ${made.status}`);
        return made.ticket.key;
      },
      move: async (key, to, by = actor('alice')) => {
        const moved = await moveTicket(deps, { key, to, force: true, comment: null, actor: by });
        if (moved.status !== 'moved') throw new Error(`move: ${moved.status}`);
      },
      comment: async (key, body, by = actor('alice')) => {
        const added = await addComment(deps, { key, body, kind: 'comment', actor: by });
        if (added.status !== 'created') throw new Error(`comment: ${added.status}`);
        return added.comment.id;
      },
      report: async (naturalKey) => {
        const reported = await ingestEvents(ingestDeps, {
          errorSourceKey: 'dev',
          events: [erroredSpanEvent({ naturalKey, occurredAt: clock.nowIso(), traceId: naturalKey.padEnd(32, '0') })],
        });
        if (reported.status !== 'ok') throw new Error(`ingest: ${reported.status}`);
      },
      attach: async (key, fileName, person = 'alice') => {
        const added = await addAttachment(attachments, {
          key,
          fileName,
          contentType: 'text/markdown',
          bytes: new TextEncoder().encode('# notes'),
          confirmNoPersonalData: true,
          actor: actor(person),
        });
        if (added.status !== 'created') throw new Error(`attach: ${added.status}`);
        return added.attachment.id;
      },
      detach: async (key, attachmentId) => {
        const removed = await removeAttachment(attachments, { key, attachmentId, actor: actor('alice') });
        if (removed.status !== 'removed') throw new Error(`detach: ${removed.status}`);
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function trackReleases(world: World): Promise<void> {
  const listed = await listReleaseEnvironments({ db: world.deps.db, clock: world.clock, access: SYSTEM_ACCESS });
  await holdRepos(world.deps.db, [REPO], { name: 'shop' });
  const saved = await saveEnvironments(
    { db: world.deps.db, clock: world.clock, ids: world.deps.ids, access: SYSTEM_ACCESS },
    listed.map((view) => ({
      ...inputOf(view),
      versionUrl: `https://${view.key}.example.test/api/config`,
      repo: REPO,
      enabled: true,
    })),
  );
  if (saved.status !== 'ok') throw new Error(`track releases: ${saved.status}`);
}

function pull(key: string, state: PullLinkInput['state'], merge: PullLinkInput['merge'] = null): PullLinkInput {
  return {
    repo: REPO,
    number: 74321,
    url: PULL_URL,
    headSha: 'a'.repeat(40),
    state,
    targets: [],
    ticketRefs: [{ key, fixing: true }],
    merge,
  };
}

const keys = (page: ActivityPage) => page.tickets.map((ticket) => ticket.key);

function changesOf(page: ActivityPage, key: string) {
  const found = page.tickets.find((ticket) => ticket.key === key);
  if (found === undefined) throw new Error(`${key} is not on the page`);
  return found.changes;
}

const fieldsOf = (page: ActivityPage, key: string) => changesOf(page, key).map((change) => change.field);

describe('the history fields', () => {
  test.concurrent('every field the desk writes is on one side: a change, or bookkeeping', () => {
    const folders = ['domain', 'github', 'agent', 'scan', 'http', 'mcp'];
    const written = folders.flatMap((folder) => {
      const root = new URL(`../../src/${folder}/`, import.meta.url);
      return readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.ts'))
        .flatMap((file) =>
          [
            ...readFileSync(new URL(file, root), 'utf8').matchAll(
              /(?:const [A-Z_]*FIELD = |\bfield: )'(?<name>[A-Za-z_]+)'(?:;|,\s*from:)/g,
            ),
          ].map((match) => match.groups?.name ?? ''),
        );
    });
    const every = new Set([...written, ...PATCHABLE_FIELDS, 'project']);

    expect([...every]).toEqual(expect.arrayContaining(['status', 'comment_edited', 'github_link', 'assignees']));
    expect([...every].filter((field) => !(field in HISTORY_FIELD_SIDES))).toEqual([]);
    expect(Object.keys(HISTORY_FIELD_SIDES).filter((field) => !every.has(field))).toEqual([]);
  });
});

describe('what happened on tickets', () => {
  test.concurrent('each thing somebody did is a change, with who did it, how and on what', async () => {
    await withWorld(async (world) => {
      const key = await world.file('Checkout fails', 'alice');
      const other = await world.file('Receipt is blank', 'alice');
      world.later(1000);
      await world.move(key, 'ready', world.actor('bob', 'mcp'));
      const note = await world.comment(key, 'I can reproduce it.', world.actor('bob', 'mcp'));
      await editComment(world.deps, {
        key,
        commentId: note,
        body: 'I can reproduce it twice.',
        actor: world.actor('bob', 'mcp'),
      });
      const file = await world.attach(key, 'steps.md', 'bob');
      await setTicketAssignees(world.deps, { key, assignees: [world.id.bob], actor: world.actor('alice') });
      await updateFields(world.deps, { key, patch: { severity: 'S1' }, actor: world.actor('alice', 'api') });
      await addLink(world.deps, {
        key,
        kind: 'commit',
        url: `https://github.com/${REPO}/commit/abc1234`,
        number: null,
        state: null,
        actor: world.actor('alice'),
      });
      await addTicketRelation(world.deps, { key, kind: 'blocked_by', relatedKey: other, actor: world.actor('alice') });

      const page = await world.read({ since: START });
      const changes = changesOf(page, key);

      expect(changes.map((change) => [change.field, change.via, change.actor.name])).toEqual([
        ['status', 'mcp', 'Bob Miller'],
        ['comment', 'mcp', 'Bob Miller'],
        ['comment_edited', 'mcp', 'Bob Miller'],
        ['attachment_added', 'ui', 'Bob Miller'],
        ['assignees', 'ui', 'alice'],
        ['severity', 'api', 'alice'],
        ['link', 'ui', 'alice'],
        ['relation', 'ui', 'alice'],
      ]);
      expect(changes[0]).toMatchObject({ from: 'backlog', to: 'ready', forced: false });
      expect(changes[0]?.actor).toEqual({ kind: 'user', userId: world.id.bob, name: 'Bob Miller' });
      expect(changes[0]?.at).toBe(START.add({ seconds: 1 }).toString());
      expect(changes[1]).toMatchObject({ text: 'I can reproduce it twice.', textCut: false, from: null });
      expect(changes[2]).toMatchObject({
        text: 'I can reproduce it twice.',
        from: { commentId: note },
        to: { commentId: note },
      });
      expect(changes[3]).toMatchObject({ fileName: 'steps.md', to: { id: file } });
      expect(page.tickets.find((ticket) => ticket.key === key)).toMatchObject({
        title: 'Checkout fails',
        project: { key: 'DESK' },
        severity: 'S1',
        status: { key: 'ready', name: 'To do' },
        source: 'desk',
        type: null,
        muted: false,
        omitted: 0,
        lastAt: START.add({ seconds: 1 }).toString(),
      });
    });
  });

  test.concurrent('a ticket in the feed is named as its page names it, also by the message of its error', async () => {
    await withWorld(async (world) => {
      await world.report('first');

      const [listed] = (await world.read({ since: START.subtract({ hours: 1 }) })).tickets;
      if (listed === undefined) throw new Error('no error ticket');
      const view = await getTicketView(world.deps, listed.key);
      if (view === null) throw new Error('the ticket is gone');
      const named = (await loadTitleFacts(world.deps, [view])).get(view.id);

      expect(listed.headline).toBe(named?.headline);
      expect(listed.headline).not.toBe(listed.title);
    });
  });

  test.concurrent('a person who replaces the words of the AI agent corrects the guess, nobody else does', async () => {
    await withWorld(async (world) => {
      const agent: TicketActor = { kind: 'agent', userId: null, via: 'job', canForce: false };
      const key = await world.file('Slow query');
      const write = async (patch: { suspectedRootCause?: string; suggestedFix?: string }, actor: TicketActor) => {
        world.later(1000);
        await updateFields(world.deps, { key, patch, actor });
      };
      await write({ suspectedRootCause: 'No index on the name.' }, agent);
      await write({ suspectedRootCause: 'The index is not used.' }, world.actor('bob'));
      await write({ suggestedFix: 'Add an index.' }, world.actor('bob'));
      await write({ suggestedFix: 'Use the index.' }, world.actor('alice'));

      const changes = changesOf(await world.read({ since: START.subtract({ seconds: 1 }) }), key);

      expect(changes.map((change) => [change.field, change.actor.kind, change.correctsGuess ?? false])).toEqual([
        ['created', 'user', false],
        ['suspectedRootCause', 'agent', false],
        ['suspectedRootCause', 'user', true],
        ['suggestedFix', 'user', false],
        ['suggestedFix', 'user', false],
      ]);
    });
  });

  test.concurrent('grouping, muting, an error that came back and a fix that went live are changes', async () => {
    await withWorld(async (world) => {
      await world.report('first');
      await world.report('second');
      const [error] = keys(await world.read({ since: START.subtract({ hours: 1 }) }));
      if (error === undefined) throw new Error('no error ticket');
      world.later();
      await setFingerprintMuted(world.deps, { key: error, muted: true, actor: world.actor('alice') });
      await setFingerprintMuted(world.deps, { key: error, muted: false, actor: world.actor('alice') });
      await world.move(error, 'closed');
      world.later();
      await world.report('third');

      const early = await world.read({ since: START.subtract({ hours: 1 }) });
      expect(fieldsOf(early, error)).toEqual([
        'created',
        'fingerprint_muted',
        'fingerprint_muted',
        'status',
        'status',
        'comment',
        'regressed_at',
      ]);
      expect(changesOf(early, error).find((change) => change.field === 'created')).toMatchObject({
        actor: { kind: 'system', userId: null, name: null },
        via: 'job',
      });

      world.later();
      const releases = world.clock.now();
      await trackReleases(world);
      world.later();
      await linkPull(world.deps, pull(error, 'open'));
      world.later();
      await linkPull(world.deps, pull(error, 'merged', { mergeSha: 'c'.repeat(40), mergedAt: world.clock.nowDate() }));
      const id = await findTicketId(world.deps, error);
      const environments = await listReleaseEnvironments({
        db: world.deps.db,
        clock: world.clock,
        access: SYSTEM_ACCESS,
      });
      if (id === null) throw new Error('no ticket');
      for (const environment of environments) {
        world.later();
        await recordDeployment(world.deps, {
          ticketId: id,
          environmentId: environment.id,
          version: '2.0.0',
          deployedAt: world.clock.nowDate(),
          fixIds: (await liveFixes(world.deps.db, id)).map((fix) => fix.id),
          mode: 'apply',
        });
      }

      const released = fieldsOf(await world.read({ since: releases }), error);
      expect(released).toEqual(
        expect.arrayContaining(['link', 'link_state', 'fixes', 'environment_state', 'release_completed', 'status']),
      );
      const everything = (await world.read({ since: START.subtract({ hours: 1 }) })).tickets;
      const all = everything.find((ticket) => ticket.key === error);
      expect(all?.changes).toHaveLength(20);
      expect(all?.omitted).toBeGreaterThan(0);
      const [regressed] = await world.deps.db
        .select({ labels: tickets.labels })
        .from(tickets)
        .where(eq(tickets.key, error));
      expect(regressed?.labels).toContain('regression');
      const written = await world.deps.db.select({ field: ticketHistory.field }).from(ticketHistory);
      expect(written.map((row) => row.field)).toContain('labels');
      expect(released).not.toContain('labels');
      expect(released).not.toContain('evidence');
    });
  });

  test.concurrent('grouping two errors is a change on both', async () => {
    await withWorld(async (world) => {
      await world.report('alpha');
      world.later();
      const made = await createTicket(world.deps, {
        source: 'error',
        fields: { title: 'Another report of it' },
        actor: SYSTEM_JOB_ACTOR,
      });
      if (made.status !== 'created') throw new Error('not filed');
      const [first] = keys(await world.read({ since: START.subtract({ hours: 1 }) })).filter(
        (key) => key !== made.ticket.key,
      );
      const firstId = first === undefined ? null : await findTicketId(world.deps, first);
      if (first === undefined || firstId === null) throw new Error('no error ticket');
      world.later();
      const grouped = await attachTicket(world.deps, {
        ticketId: made.ticket.id,
        canonicalTicketId: firstId,
        reason: 'same failure',
        actor: world.actor('bob', 'mcp'),
      });
      expect(grouped.status).toBe('attached');

      const page = await world.read({ since: START.add({ hours: 2 }).subtract({ seconds: 1 }) });

      expect(fieldsOf(page, made.ticket.key)).toEqual(['canonical_ticket']);
      expect(changesOf(page, made.ticket.key)[0]?.to).toEqual({ ticket: first, reason: 'same failure' });
    });
  });

  test.concurrent('bookkeeping is left out, and only changes are counted', async () => {
    await withWorld(async (world) => {
      const key = await world.file('Waits in a status');
      await world.move(key, 'in-progress');
      world.later();
      const workflow = await loadWorkflow(world.deps.db);
      await replaceWorkflow(world.deps, {
        revision: workflow.revision,
        statuses: workflow.statuses.map(
          ({ key: status, name, category, color, isInitial, isTerminal, lifecycleRole }) => ({
            key: status,
            name,
            category: status === 'in-progress' ? ('done' as const) : category,
            color,
            isInitial,
            isTerminal,
            lifecycleRole,
          }),
        ),
        transitions: workflow.transitions.map(({ from, to, name }) => ({ from, to, name })),
        actor: world.actor('alice'),
      });

      const page = await world.read({ since: START.subtract({ seconds: 1 }) });
      const history = await world.deps.db.select({ field: ticketHistory.field }).from(ticketHistory);

      expect(history.map((row) => row.field)).toContain('closedAt');
      expect(fieldsOf(page, key)).toEqual(['created', 'status']);
      expect(page.totals).toEqual({ changes: 2, throughClients: 0, tickets: 1 });
    });
  });

  test.concurrent('tickets come newest change first, their changes oldest first, at most the newest 20', async () => {
    await withWorld(async (world) => {
      const busy = await world.file('Busy');
      const quiet = await world.file('Quiet');
      for (let index = 1; index <= 24; index += 1) {
        world.later(60_000);
        await world.comment(busy, `note ${index}`);
      }
      world.later(60_000);
      await world.comment(quiet, 'one note');

      const page = await world.read({ since: START.subtract({ seconds: 1 }) });
      const changes = changesOf(page, busy);

      expect(keys(page)).toEqual([quiet, busy]);
      expect(changes.map((change) => change.text)).toEqual(
        Array.from({ length: 20 }, (_, index) => `note ${index + 5}`),
      );
      expect(page.tickets.map((ticket) => ticket.omitted)).toEqual([0, 5]);
      expect(page.totals).toEqual({ changes: 27, throughClients: 0, tickets: 2 });
    });
  });

  test.concurrent('a question is a change of its own kind, and its answer says which question', async () => {
    await withWorld(async (world) => {
      const key = await world.file('Checkout fails', 'alice');
      world.later(1000);
      const asked = await askPerson(
        { ...world.deps, accessOf: async () => SYSTEM_ACCESS },
        { key, question: 'May the old flag go?', person: world.id.bob, actor: world.actor('alice', 'mcp') },
      );
      if (asked.status !== 'asked') throw new Error(asked.status);
      world.later(1000);
      await addComment(world.deps, {
        key,
        body: 'Yes.',
        kind: 'comment',
        answers: asked.id,
        actor: world.actor('bob'),
      });

      const page = await world.read({ since: START });
      const [question, answer] = changesOf(page, key);
      const history = (await getTicketHistory(world.deps, key, { limit: 50, offset: 0 })) ?? [];

      expect(question).toMatchObject({
        field: 'question',
        via: 'mcp',
        text: 'May the old flag go?',
        to: { commentId: asked.id, kind: 'question', for: world.id.bob },
      });
      expect(answer).toMatchObject({ field: 'comment', text: 'Yes.', to: { kind: 'comment', answers: asked.id } });
      expect(history.map((entry) => entry.field)).toEqual(['created', 'question', 'comment']);
      expect(history.slice(1).map((entry) => entry.to)).toEqual([question?.to, answer?.to]);
      expect(page.totals).toMatchObject({ changes: 2, throughClients: 1 });
    });
  });

  test.concurrent('a long comment is cut after 300 characters and says so', async () => {
    await withWorld(async (world) => {
      const key = await world.file('Wordy');
      await world.comment(key, `${'x'.repeat(299)}😀 and much more`);
      await world.comment(key, 'y'.repeat(300));

      const changes = changesOf(await world.read({ since: START.subtract({ seconds: 1 }) }), key);

      expect(changes[1]?.text).toBe(`${'x'.repeat(299)}😀`);
      expect(changes[1]?.textCut).toBe(true);
      expect(changes[2]).toMatchObject({ text: 'y'.repeat(300), textCut: false });
    });
  });

  test.concurrent('pages stay as they were when changes arrive in between', async () => {
    await withWorld(async (world) => {
      const filed: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        world.later(60_000);
        filed.push(await world.file(`Ticket ${index}`));
      }
      world.later(60_000);
      const since = START;

      const first = await world.read({ since, limit: 2 });
      world.later(60_000);
      await world.comment(filed[0] ?? '', 'arrives in between, on a ticket not yet read');
      await world.comment(filed[4] ?? '', 'arrives in between, on a ticket already read');
      await world.file('Filed in between');
      const cursor = ActivityCursorInput.parse(first.nextCursor);
      const second = await world.read({ limit: 2, cursor });
      const third = await world.read({ limit: 2, cursor: ActivityCursorInput.parse(second.nextCursor) });

      expect([first, second, third].map(keys)).toEqual([[filed[4], filed[3]], [filed[2], filed[1]], [filed[0]]]);
      expect(third.nextCursor).toBeNull();
      expect(second.since).toBe(first.since);
      expect(second.until).toBe(first.until);
      expect(second.totals).toEqual(first.totals);
      expect(changesOf(third, filed[0] ?? '').map((change) => change.field)).toEqual(['created']);
    });
  });

  test.concurrent('pages over tickets that changed in the same instant, as a status deletion does', async () => {
    await withWorld(async (world) => {
      const filed: string[] = [];
      for (let index = 0; index < 7; index += 1) filed.push(await world.file(`Ticket ${index}`));
      const since = START.subtract({ seconds: 1 });
      const seen: string[] = [];
      let cursor: ActivityRequest['cursor'] = null;
      for (let page = 0; page < 4; page += 1) {
        const read: ActivityPage = await world.read({ since, limit: 3, cursor });
        seen.push(...keys(read));
        if (read.nextCursor === null) break;
        cursor = ActivityCursorInput.parse(read.nextCursor);
      }

      expect(seen).toHaveLength(7);
      expect([...seen].sort()).toEqual([...filed].sort());
    });
  });

  test.concurrent('a deleted ticket is in no page and no total', async () => {
    await withWorld(async (world) => {
      const kept = await world.file('Kept');
      const gone = await world.file('Removed');
      await world.comment(gone, 'about the removed one');
      await world.deps.db.update(tickets).set({ deletedAt: world.clock.nowDate() }).where(eq(tickets.key, gone));

      const page = await world.read({ since: START.subtract({ seconds: 1 }) });

      expect(keys(page)).toEqual([kept]);
      expect(page.totals).toEqual({ changes: 1, throughClients: 0, tickets: 1 });
    });
  });

  test.concurrent('a title taken from GitHub is masked once the ticket stands in a stricter project', async () => {
    await withWorld(async (world) => {
      await insertProjects(world.deps, [{ key: 'KIOSK', name: 'Kiosk', isDefault: false, repos: [] }]);
      await world.deps.db.update(projects).set({ privacy: 'off' }).where(eq(projects.key, 'DESK'));
      const mirrored = await createTicket(world.deps, {
        source: 'github',
        fields: { title: 'Mail to erika@example.com fails' },
        actor: GITHUB_MIRROR_ACTOR,
        github: {
          repo: REPO,
          issueNumber: 7,
          issueUrl: `https://github.com/${REPO}/issues/7`,
          labels: [],
          updatedAt: world.clock.nowDate(),
        },
      });
      if (mirrored.status !== 'created') throw new Error(mirrored.status);
      world.later();
      await updateFields(world.deps, {
        key: mirrored.ticket.key,
        patch: { project: 'KIOSK' },
        actor: world.actor('alice'),
      });

      const page = await world.read({ since: START.subtract({ seconds: 1 }) });

      expect(JSON.stringify(page)).not.toContain('erika@example.com');
      expect(changesOf(page, mirrored.ticket.key)[0]).toMatchObject({
        field: 'created',
        to: { title: 'Mail to <email> fails' },
      });
      expect(page.tickets[0]?.title).toBe('Mail to <email> fails');
    });
  });

  test.concurrent(
    'starts at the end of the last visit, else 24 hours ago, and never more than 35 days back',
    async () => {
      await withWorld(async (world) => {
        const old = await world.file('Old');
        world.later(30 * HOUR);
        const recent = await world.file('Recent');
        world.later(HOUR);

        expect((await world.read()).since).toBe(world.clock.now().subtract({ hours: 24 }).toString());
        expect(keys(await world.read())).toEqual([recent]);

        const visit = async (last: Temporal.Instant | null, previous: Temporal.Instant | null) =>
          world.deps.db
            .update(users)
            .set({
              visitLastAt: last === null ? null : world.clock.toDate(last),
              previousVisitAt: previous === null ? null : world.clock.toDate(previous),
            })
            .where(eq(users.id, world.id.alice));
        await visit(world.clock.now(), world.clock.now().subtract({ hours: 40 }));
        expect((await world.read()).since).toBe(world.clock.now().subtract({ hours: 40 }).toString());
        expect(keys(await world.read())).toEqual([recent, old]);

        await visit(world.clock.now().subtract({ hours: 5 }), world.clock.now().subtract({ hours: 300 }));
        expect((await world.read()).since).toBe(world.clock.now().subtract({ hours: 5 }).toString());

        await visit(world.clock.now().subtract({ hours: 24 * 60 }), null);
        expect((await world.read()).since).toBe(
          world.clock
            .now()
            .subtract({ hours: 24 * 35 })
            .toString(),
        );

        const edge = world.clock.now().subtract({ hours: 24 * 35 });
        expect((await world.result({ since: edge })).status).toBe('ok');
        expect((await world.result({ since: edge.subtract({ milliseconds: 1 }) })).status).toBe('since_too_old');
      });
    },
  );

  test.concurrent('lists what one person did, or what came through AI clients, and counts it all', async () => {
    await withWorld(async (world) => {
      const mine = await world.file('Mine', 'alice');
      const theirs = await world.file('Theirs', 'bob');
      world.later();
      await world.comment(mine, 'by my client', world.actor('alice', 'mcp'));
      await world.comment(theirs, 'by their client', world.actor('bob', 'mcp'));
      await world.comment(theirs, 'by their hand', world.actor('bob'));
      const since = START.add({ minutes: 1 });
      const listed = async (by: string | null) => {
        const page = await world.read({ since, by });
        expect(page.totals).toEqual({ changes: 3, throughClients: 2, tickets: 2 });
        return page.tickets.map((ticket) => [ticket.key, ticket.changes.map((change) => change.text)]);
      };

      expect(await listed('me')).toEqual([[mine, ['by my client']]]);
      expect(await listed(world.id.bob)).toEqual([[theirs, ['by their client', 'by their hand']]]);
      expect(await listed('clients')).toEqual(
        expect.arrayContaining([
          [mine, ['by my client']],
          [theirs, ['by their client']],
        ]),
      );
      expect(await listed(null)).toHaveLength(2);
    });
  });

  test.concurrent('a deleted comment and a removed file show nothing that was taken away', async () => {
    await withWorld(async (world) => {
      const key = await world.file('Tidied');
      const gone = await world.comment(key, 'secret words');
      await world.comment(key, 'kept words');
      const file = await world.attach(key, 'old-name.md');
      await world.detach(key, file);
      await world.deps.db
        .update(ticketComments)
        .set({ deletedAt: world.clock.nowDate() })
        .where(eq(ticketComments.id, gone));

      const page = await world.read({ since: START.subtract({ seconds: 1 }) });
      const changes = changesOf(page, key);

      expect(changes.map((change) => [change.field, change.text ?? change.fileName ?? null])).toEqual([
        ['created', null],
        ['comment', 'kept words'],
        ['attachment_added', null],
        ['attachment_removed', null],
      ]);
      expect(JSON.stringify(page)).not.toMatch(/secret words|old-name/);
      expect(page.totals.changes).toBe(4);
      const [row] = await world.deps.db
        .select({ name: ticketAttachments.fileName })
        .from(ticketAttachments)
        .where(and(eq(ticketAttachments.id, file)));
      expect(row?.name).toBeNull();
    });
  });

  test.concurrent(
    'a ticket that moved, and a person who sees one project, show only what that person may see',
    async () => {
      await withWorld(async (world) => {
        await insertProjects(world.deps, [{ key: 'KIOSK', name: 'Kiosk', isDefault: false, repos: [] }]);
        const moved = await world.file('Moves away', 'alice');
        const stays = await world.file('Stays', 'alice');
        const elsewhere = await world.file('Elsewhere', 'alice', 'KIOSK');
        await addTicketRelation(world.deps, {
          key: stays,
          kind: 'blocked_by',
          relatedKey: elsewhere,
          actor: world.actor('alice'),
        });
        world.later();
        await updateFields(world.deps, { key: moved, patch: { project: 'KIOSK' }, actor: world.actor('alice') });
        const onlyDesk: ProjectAccess = {
          kind: 'projects',
          projectIds: new Set([await defaultProjectId(world.deps.db)]),
        };
        const since = START.subtract({ seconds: 1 });

        const everything = await world.read({ since });
        expect(keys(await world.read({ since, project: 'KIOSK' }))).toEqual([moved, elsewhere]);
        expect(changesOf(everything, moved).at(-1)).toMatchObject({ field: 'project', from: 'DESK', to: 'KIOSK' });

        const limited = await world.read({ since }, onlyDesk);
        expect(keys(limited)).toEqual([stays]);
        expect(fieldsOf(limited, stays)).toEqual(['created']);
        expect(limited.totals).toEqual({ changes: 1, throughClients: 0, tickets: 1 });
        expect(JSON.stringify(limited)).not.toMatch(/KIOSK|Elsewhere/);
        expect((await world.result({ since, project: 'NONE' })).status).toBe('unknown_project');
        const hidden = await loadActivity(
          { ...world.deps, access: onlyDesk },
          { userId: world.id.alice, since, project: 'KIOSK', by: null, limit: 50, cursor: null, githubVisible: true },
        );
        expect(hidden.status).toBe('unknown_project');

        world.later();
        await updateFields(world.deps, { key: elsewhere, patch: { project: 'DESK' }, actor: world.actor('alice') });
        const arrived = await world.read({ since }, onlyDesk);
        expect(changesOf(arrived, elsewhere).at(-1)).toMatchObject({ field: 'project', from: null, to: 'DESK' });
        expect(JSON.stringify(arrived)).not.toContain('Kiosk');
      });
    },
  );

  test.concurrent('a person without GitHub rights gets no number, address or title of a pull request', async () => {
    await withWorld(async (world) => {
      await holdRepos(world.deps.db, [REPO], { name: 'shop' });
      const key = await world.file('Export fails');
      await trackReleases(world);
      world.later();
      await linkPull(world.deps, pull(key, 'open'));
      world.later();
      await linkPull(world.deps, pull(key, 'merged', { mergeSha: 'c'.repeat(40), mergedAt: world.clock.nowDate() }));
      const mirrored = await createTicket(world.deps, {
        source: 'github',
        fields: { title: 'Issue #86421' },
        actor: SYSTEM_JOB_ACTOR,
        github: {
          repo: REPO,
          issueNumber: 86421,
          issueUrl: `https://github.com/${REPO}/issues/86421`,
          labels: [],
          updatedAt: world.clock.nowDate(),
        },
      });
      expect(mirrored.status).toBe('created');
      const since = START.subtract({ seconds: 1 });

      const open = await world.read({ since });
      const closed = await world.read({ since, githubVisible: false });

      expect(JSON.stringify(open)).toMatch(/\b74321\b/);
      expect(JSON.stringify(closed)).not.toMatch(/\b(74321|86421)\b|github\.com\/acme/);
      expect(closed.totals).toEqual(open.totals);
      expect(fieldsOf(closed, key)).toEqual(fieldsOf(open, key));
      expect(changesOf(closed, key).find((change) => change.field === 'link')?.to).toEqual({
        kind: 'pr',
        state: 'open',
      });
    });
  });
});
