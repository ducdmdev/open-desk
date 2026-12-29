import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { type ReleaseTracking, type TicketSource, type TicketType, tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  loadTicketVerdict,
  loadTicketVerdicts,
  loadTrackingRules,
  loadTrackingSnapshot,
  lockRulesExclusive,
  releaseTrackingOf,
  ruleInWords,
  ruleSummary,
  rulesRevision,
  subjectOf,
  type TrackingRule,
  type TrackingSubject,
  trackedCondition,
  untrackedCondition,
} from '@desk/domain/release-tracking.ts';
import {
  closeOnTrackingInputsChanged,
  closeUntrackedInTx,
  closeUntrackedTicket,
  listUntrackedInLifecycle,
  RELEASE_TRACKING_CLOSE_FIELD,
} from '@desk/domain/release-tracking-close.ts';
import {
  createTicketEvents,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { createTicket, moveTicket, updateFields } from '@desk/domain/tickets.ts';
import {
  loadWorkflow,
  lockWorkflowExclusive,
  replaceStatuses,
  type StatusInput,
  type WorkflowView,
} from '@desk/domain/workflow.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { hold, LOCK_WAIT, waitingAdvisoryLocks } from '@tests/fixtures/lock-hold.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { draftsFromRules, ruleSentence } from '@web/release-tracking-model.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Harness = {
  deps: TicketDeps;
  events: StatusChangedEvent[];
  admin: TicketActor;
  member: TicketActor;
};

async function withTracking<T>(run: (harness: Harness) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const events: StatusChangedEvent[] = [];
    const ticketEvents = createTicketEvents({ onListenerError: () => undefined });
    ticketEvents.onStatusChanged((event) => {
      events.push(event);
    });
    const deps: TicketDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      events: ticketEvents,
      access: SYSTEM_ACCESS,
    };
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(auth, { login: 'bob', role: 'member' });
    return await run({
      deps,
      events,
      admin: { kind: 'user', userId: adminId, via: 'api', canForce: true },
      member: { kind: 'user', userId: memberId, via: 'ui', canForce: false },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

type RuleSeed = Partial<TrackingRule>;

async function setRules(deps: TicketDeps, rules: readonly RuleSeed[]): Promise<void> {
  await deps.db.delete(releaseTrackingRules);
  if (rules.length === 0) return;
  await deps.db.insert(releaseTrackingRules).values(
    rules.map((rule, index) => ({
      id: deps.ids.generate(),
      position: rule.position ?? index + 1,
      outcome: rule.outcome ?? 'untracked',
      labels: rule.labels ?? [],
      sources: rule.sources ?? [],
      types: rule.types ?? [],
      repos: rule.repos ?? [],
      note: rule.note ?? null,
      createdAt: deps.clock.nowDate(),
      createdBy: 'test',
    })),
  );
}

type SubjectSeed = {
  name: string;
  source: TicketSource;
  type: TicketType | null;
  labels: string[];
  githubLabels: string[];
  githubRepo: string | null;
  releaseTracking: ReleaseTracking;
};

function subject(name: string, changes: Partial<SubjectSeed> = {}): SubjectSeed {
  return {
    name,
    source: 'desk',
    type: null,
    labels: [],
    githubLabels: [],
    githubRepo: null,
    releaseTracking: 'auto',
    ...changes,
  };
}

async function seedTicket(
  deps: TicketDeps,
  actor: TicketActor,
  seed: SubjectSeed,
): Promise<{ id: string; key: string }> {
  const made = await createTicket(deps, {
    source: seed.source,
    fields: { title: seed.name, labels: seed.labels, type: seed.type },
    actor,
  });
  if (made.status !== 'created') throw new Error(made.status);
  await deps.db
    .update(tickets)
    .set({ githubLabels: seed.githubLabels, githubRepo: seed.githubRepo, releaseTracking: seed.releaseTracking })
    .where(eq(tickets.id, made.ticket.id));
  return { id: made.ticket.id, key: made.ticket.key };
}

async function inStatus(deps: TicketDeps, key: string, status: string): Promise<void> {
  const moved = await moveTicket(deps, { key, to: status, force: true, comment: null, actor: SYSTEM_JOB_ACTOR });
  if (moved.status !== 'moved') throw new Error(`move to ${status}: ${moved.status}`);
}

async function statusOf(deps: TicketDeps, key: string): Promise<string> {
  const [row] = await deps.db
    .select({ key: workflowStatuses.key })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.key;
}

async function historyOf(deps: TicketDeps, ticketId: string, field: string) {
  return deps.db
    .select()
    .from(ticketHistory)
    .where(eq(ticketHistory.ticketId, ticketId))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id))
    .then((rows) => rows.filter((row) => row.field === field));
}

async function commentsOf(deps: TicketDeps, ticketId: string): Promise<string[]> {
  const rows = await deps.db
    .select({ body: ticketComments.body })
    .from(ticketComments)
    .where(eq(ticketComments.ticketId, ticketId))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
  return rows.map((row) => row.body);
}

async function authorsOf(deps: TicketDeps, ticketId: string) {
  return deps.db
    .select({ kind: ticketComments.authorKind, userId: ticketComments.authorUserId })
    .from(ticketComments)
    .where(eq(ticketComments.ticketId, ticketId))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
}

function rule(changes: RuleSeed): TrackingRule {
  return {
    position: 1,
    outcome: 'untracked',
    labels: [],
    sources: [],
    types: [],
    repos: [],
    note: null,
    ...changes,
  };
}

function plain(changes: Partial<TrackingSubject> = {}): TrackingSubject {
  return {
    releaseTracking: 'auto',
    labels: [],
    githubLabels: [],
    source: 'desk',
    type: null,
    githubRepo: null,
    ...changes,
  };
}

describe('releaseTrackingOf', () => {
  test.concurrent('an override decides first, whatever the rules say', () => {
    const rules = [rule({ outcome: 'untracked' })];

    expect(releaseTrackingOf(plain({ releaseTracking: 'tracked' }), rules)).toEqual({ tracked: true, by: 'override' });
    expect(releaseTrackingOf(plain({ releaseTracking: 'untracked' }), [])).toEqual({ tracked: false, by: 'override' });
    expect(releaseTrackingOf(plain(), rules)).toMatchObject({ tracked: false, by: 'rule', position: 1 });
  });

  test.concurrent('no rule, or no matching rule, means tracked by default', () => {
    expect(releaseTrackingOf(plain(), [])).toEqual({ tracked: true, by: 'default' });
    expect(releaseTrackingOf(plain({ labels: ['bug'] }), [rule({ labels: ['no-release'] })])).toEqual({
      tracked: true,
      by: 'default',
    });
  });

  test.concurrent('rules run by position and the first match wins, whatever the array order', () => {
    const rules = [
      rule({ position: 2, outcome: 'untracked', labels: ['chore'] }),
      rule({ position: 1, outcome: 'tracked', labels: ['chore'], note: 'keep chores' }),
    ];

    expect(releaseTrackingOf(plain({ labels: ['chore'] }), rules)).toEqual({
      tracked: true,
      by: 'rule',
      position: 1,
      summary: 'label chore',
      note: 'keep chores',
    });
  });

  test.concurrent('every named dimension must match and any value inside a dimension is enough', () => {
    const rules = [rule({ labels: ['a', 'b'], sources: ['desk', 'github'], types: ['task'], repos: ['o/r'] })];
    const matching = plain({ labels: ['b'], source: 'github', type: 'task', githubRepo: 'o/r' });

    expect(releaseTrackingOf(matching, rules).tracked).toBe(false);
    expect(releaseTrackingOf({ ...matching, labels: ['c'] }, rules).tracked).toBe(true);
    expect(releaseTrackingOf({ ...matching, source: 'error' }, rules).tracked).toBe(true);
    expect(releaseTrackingOf({ ...matching, type: 'bug' }, rules).tracked).toBe(true);
    expect(releaseTrackingOf({ ...matching, githubRepo: 'o/other' }, rules).tracked).toBe(true);
  });

  test.concurrent('labels and repositories compare in lower case, over desk and GitHub labels together', () => {
    const byLabel = [rule({ labels: ['No-Release'] })];
    const byRepo = [rule({ repos: ['Acme/Shop'] })];

    expect(releaseTrackingOf(plain({ labels: ['NO-RELEASE'] }), byLabel).tracked).toBe(false);
    expect(releaseTrackingOf(plain({ githubLabels: ['no-release'] }), byLabel).tracked).toBe(false);
    expect(releaseTrackingOf(plain({ githubRepo: 'acme/shop' }), byRepo).tracked).toBe(false);
  });

  test.concurrent('a missing repository or type never matches a rule that names one', () => {
    expect(releaseTrackingOf(plain({ githubRepo: null }), [rule({ repos: ['o/r'] })]).tracked).toBe(true);
    expect(releaseTrackingOf(plain({ type: null }), [rule({ types: ['bug'] })]).tracked).toBe(true);
  });

  test.concurrent('a rule with four empty dimensions matches every ticket', () => {
    expect(releaseTrackingOf(plain(), [rule({})])).toMatchObject({ tracked: false, summary: 'every ticket' });
  });

  test.concurrent('the summary names each non-empty dimension', () => {
    expect(ruleSummary(rule({ labels: ['no-release'] }))).toBe('label no-release');
    expect(ruleSummary(rule({ sources: ['desk'], types: ['task'] }))).toBe('source desk, type task');
    expect(ruleSummary(rule({ labels: ['a', 'b'], repos: ['o/r', 'o/s'] }))).toBe('label a or b, repo o/r or o/s');
  });

  test.concurrent('the revision follows the ordered rules and nothing else', () => {
    const first = rule({ position: 1, labels: ['a'] });
    const second = rule({ position: 2, outcome: 'tracked', types: ['bug'] });

    expect(rulesRevision([first, second])).toMatch(/^[0-9a-f]{64}$/);
    expect(rulesRevision([second, first])).toBe(rulesRevision([first, second]));
    expect(rulesRevision([first])).not.toBe(rulesRevision([first, second]));
    expect(rulesRevision([{ ...first, note: 'why' }, second])).not.toBe(rulesRevision([first, second]));
    expect(rulesRevision([])).not.toBe(rulesRevision([first]));
  });
});

const PARITY_SUBJECTS: readonly SubjectSeed[] = [
  subject('plain desk'),
  subject('desk label', { labels: ['no-release'] }),
  subject('github label, upper case', {
    source: 'github',
    githubLabels: ['No-Release'],
    githubRepo: 'Acme/Shop',
  }),
  subject('desk task', { type: 'task' }),
  subject('error bug', { source: 'error', type: 'bug' }),
  subject('override untracked', { releaseTracking: 'untracked' }),
  subject('override tracked on a labelled ticket', { releaseTracking: 'tracked', labels: ['no-release'] }),
  subject('chore in another repository', { githubLabels: ['chore'], githubRepo: 'acme/other' }),
  subject('chore feature without repository', { labels: ['chore'], type: 'feature' }),
  subject('github source without labels', { source: 'github', githubRepo: 'acme/shop' }),
];

const PARITY_RULESETS: readonly (readonly [string, readonly RuleSeed[]])[] = [
  ['no rules', []],
  ['one label rule', [{ labels: ['no-release'] }]],
  ['label stored in upper case', [{ labels: ['No-Release'] }]],
  [
    'overlapping: a tracked repository first',
    [
      { outcome: 'tracked', repos: ['acme/shop'] },
      { outcome: 'untracked', labels: ['no-release'] },
    ],
  ],
  ['tracked label before an empty untracked rule', [{ outcome: 'tracked', labels: ['no-release'] }, {}]],
  ['empty untracked rule', [{}]],
  ['empty tracked rule before a label rule', [{ outcome: 'tracked' }, { labels: ['no-release'] }]],
  ['source and type together', [{ sources: ['desk'], types: ['task'] }]],
  ['types or a repository', [{ types: ['bug', 'task'] }, { repos: ['Acme/Other'] }]],
  [
    'sources and labels, then a tracked label',
    [
      { sources: ['github', 'error'], labels: ['chore'] },
      { outcome: 'tracked', labels: ['x'] },
    ],
  ],
  [
    'positions that differ from the insert order',
    [
      { position: 30, outcome: 'untracked', labels: ['no-release'] },
      { position: 10, outcome: 'tracked', repos: ['acme/shop'] },
      { position: 20, outcome: 'untracked', types: ['feature'] },
    ],
  ],
];

describe('ruleInWords', () => {
  test.concurrent.each([
    [rule({ labels: ['ui'] }), 'tickets with the label ui are not followed'],
    [
      rule({ types: ['bug', 'task'], sources: ['error', 'github'], repos: ['acme/web'] }),
      'bugs and tasks from errors or from GitHub in acme/web are not followed',
    ],
    [rule({ labels: ['a', 'b', 'c'] }), 'tickets with the label a, b or c are not followed'],
    [rule({ sources: ['error', 'github', 'desk'] }), 'no ticket is followed'],
    [rule({ position: 3 }), 'no other ticket is followed'],
  ])('says %o as the settings page does', (stated, words) => {
    const [drafted] = draftsFromRules([{ ...stated, summary: 'a rule' }]);
    const shown = drafted === undefined ? '' : ruleSentence(drafted, stated.position - 1);

    expect(ruleInWords(stated)).toBe(words);
    expect(shown.toLowerCase()).toBe(`${words.toLowerCase()}.`);
  });
});

describe('untrackedCondition', () => {
  test.concurrent(
    'selects exactly the tickets releaseTrackingOf calls untracked, for every fixture rule set',
    async () => {
      await withTracking(async ({ deps, admin }) => {
        const seeded = new Map<string, SubjectSeed>();
        for (const seed of PARITY_SUBJECTS) seeded.set((await seedTicket(deps, admin, seed)).id, seed);

        for (const [name, rules] of PARITY_RULESETS) {
          await setRules(deps, rules);
          const loaded = await loadTrackingRules(deps.db);
          const rows = await deps.db.select().from(tickets);
          const expectedUntracked = rows
            .filter((row) => !releaseTrackingOf(subjectOf(row), loaded).tracked)
            .map((row) => row.id)
            .sort();
          const sqlUntracked = (
            await deps.db.select({ id: tickets.id }).from(tickets).where(untrackedCondition(loaded))
          )
            .map((row) => row.id)
            .sort();
          const sqlTracked = (await deps.db.select({ id: tickets.id }).from(tickets).where(trackedCondition(loaded)))
            .map((row) => row.id)
            .sort();

          expect({ name, ids: sqlUntracked }).toEqual({ name, ids: expectedUntracked });
          expect([...sqlUntracked, ...sqlTracked].sort()).toEqual(rows.map((row) => row.id).sort());
          expect(sqlTracked).toEqual(
            rows
              .map((row) => row.id)
              .filter((id) => !sqlUntracked.includes(id))
              .sort(),
          );
        }
        expect(seeded.size).toBe(PARITY_SUBJECTS.length);
      });
    },
  );

  test.concurrent('the fixture table separates the outcomes it is meant to separate', async () => {
    await withTracking(async ({ deps, admin }) => {
      const byName = new Map<string, string>();
      for (const seed of PARITY_SUBJECTS) byName.set((await seedTicket(deps, admin, seed)).id, seed.name);
      const untrackedNames = async (rules: readonly RuleSeed[]): Promise<string[]> => {
        await setRules(deps, rules);
        const ids = await deps.db
          .select({ id: tickets.id })
          .from(tickets)
          .where(untrackedCondition(await loadTrackingRules(deps.db)));
        return ids.map((row) => byName.get(row.id) ?? '').sort();
      };

      expect(await untrackedNames([])).toEqual(['override untracked']);
      expect(await untrackedNames([{ labels: ['no-release'] }])).toEqual([
        'desk label',
        'github label, upper case',
        'override untracked',
      ]);
      expect(await untrackedNames([{ outcome: 'tracked', labels: ['no-release'] }, {}])).toEqual(
        PARITY_SUBJECTS.map((seed) => seed.name)
          .filter(
            (name) =>
              !['desk label', 'github label, upper case', 'override tracked on a labelled ticket'].includes(name),
          )
          .sort(),
      );
    });
  });
});

describe('the verdict loaders', () => {
  test.concurrent('loadTrackingRules returns the live rules by position and skips a deleted one', async () => {
    await withTracking(async ({ deps }) => {
      await setRules(deps, [
        { position: 2, outcome: 'tracked', types: ['bug'], note: 'bugs ship' },
        { position: 1, labels: ['no-release'], sources: ['desk'] },
        { position: 3, repos: ['o/r'] },
      ]);
      await deps.db
        .update(releaseTrackingRules)
        .set({ deletedAt: deps.clock.nowDate(), deletedBy: 'test' })
        .where(eq(releaseTrackingRules.position, 3));

      const snapshot = await loadTrackingSnapshot(deps.db);

      expect(snapshot.rules.map(({ id: _id, ...rest }) => rest)).toEqual([
        {
          position: 1,
          outcome: 'untracked',
          labels: ['no-release'],
          sources: ['desk'],
          types: [],
          repos: [],
          note: null,
        },
        { position: 2, outcome: 'tracked', labels: [], sources: [], types: ['bug'], repos: [], note: 'bugs ship' },
      ]);
      expect(snapshot.revision).toBe(rulesRevision(snapshot.rules));
    });
  });

  test.concurrent('loadTicketVerdicts reads each ticket against one snapshot and skips unknown ids', async () => {
    await withTracking(async ({ deps, admin }) => {
      const labelled = await seedTicket(deps, admin, subject('labelled', { labels: ['no-release'] }));
      const forced = await seedTicket(
        deps,
        admin,
        subject('forced', { releaseTracking: 'tracked', labels: ['no-release'] }),
      );
      const plainTicket = await seedTicket(deps, admin, subject('plain'));
      await setRules(deps, [{ labels: ['no-release'] }]);

      const verdicts = await loadTicketVerdicts(deps.db, [labelled.id, forced.id, plainTicket.id, 'missing']);

      expect(verdicts.get(labelled.id)).toMatchObject({ tracked: false, by: 'rule', position: 1 });
      expect(verdicts.get(forced.id)).toEqual({ tracked: true, by: 'override' });
      expect(verdicts.get(plainTicket.id)).toEqual({ tracked: true, by: 'default' });
      expect(verdicts.has('missing')).toBe(false);
      expect(await loadTicketVerdicts(deps.db, [])).toEqual(new Map());
      expect(await loadTicketVerdict(deps.db, labelled.id, [])).toEqual({ tracked: true, by: 'default' });
      expect(await loadTicketVerdict(deps.db, 'missing')).toBeNull();
    });
  });
});

describe('closeUntrackedTicket', () => {
  async function untrackedInFixMerged(deps: TicketDeps, admin: TicketActor): Promise<{ id: string; key: string }> {
    const made = await seedTicket(deps, admin, subject('No release for this', { labels: ['no-release'] }));
    await inStatus(deps, made.key, 'fix-merged');
    await setRules(deps, [{ labels: ['no-release'] }]);
    return made;
  }

  test.concurrent(
    'moves an untracked ticket out of the lifecycle with its provenance, and queues nothing for GitHub',
    async () => {
      await withTracking(async ({ deps, admin, events }) => {
        const made = await untrackedInFixMerged(deps, admin);
        events.length = 0;

        const result = await closeUntrackedTicket(deps, {
          ticketId: made.id,
          actor: SYSTEM_JOB_ACTOR,
          issueState: 'open',
        });

        expect(result).toMatchObject({ status: 'closed', from: 'fix-merged', to: 'closed' });
        expect(await statusOf(deps, made.key)).toBe('closed');
        const [row] = await deps.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.id, made.id));
        expect(row?.closedAt).toBeInstanceOf(Date);
        expect(await commentsOf(deps, made.id)).toEqual([
          'Nothing follows its release any more: tickets with the label no-release are not followed. Closed.',
        ]);
        const statusRows = (await historyOf(deps, made.id, 'status')).map((entry) => [
          entry.fromValue,
          entry.toValue,
          entry.actorKind,
        ]);
        expect(statusRows.at(-1)).toEqual(['fix-merged', 'closed', 'system']);
        const marks = await historyOf(deps, made.id, RELEASE_TRACKING_CLOSE_FIELD);
        expect(marks.map((entry) => [entry.fromValue, entry.toValue, entry.forced])).toEqual([
          ['fix-merged', { status: 'closed', by: 'rule', rulePosition: 1, issueState: 'open' }, true],
        ]);
        expect(events.map((event) => [event.ticketKey, event.from.key, event.to.key])).toEqual([
          [made.key, 'fix-merged', 'closed'],
        ]);
      });
    },
  );

  test.concurrent(
    'a second call finds nothing to do, and so does a ticket that is tracked, outside the lifecycle or gone',
    async () => {
      await withTracking(async ({ deps, admin, events }) => {
        const made = await untrackedInFixMerged(deps, admin);
        const tracked = await seedTicket(deps, admin, subject('Ships normally'));
        await inStatus(deps, tracked.key, 'fix-merged');
        const early = await seedTicket(deps, admin, subject('Still in backlog', { labels: ['no-release'] }));
        await closeUntrackedTicket(deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR });
        events.length = 0;

        const again = await closeUntrackedTicket(deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR });
        const trackedResult = await closeUntrackedTicket(deps, { ticketId: tracked.id, actor: SYSTEM_JOB_ACTOR });
        const earlyResult = await closeUntrackedTicket(deps, { ticketId: early.id, actor: SYSTEM_JOB_ACTOR });
        const gone = await closeUntrackedTicket(deps, { ticketId: 'no-such-ticket', actor: SYSTEM_JOB_ACTOR });

        expect(again).toEqual({ status: 'unchanged', reason: 'not_in_lifecycle' });
        expect(trackedResult).toEqual({ status: 'unchanged', reason: 'tracked' });
        expect(earlyResult).toEqual({ status: 'unchanged', reason: 'not_in_lifecycle' });
        expect(gone).toEqual({ status: 'unchanged', reason: 'not_found' });
        expect(events).toEqual([]);
        expect(await historyOf(deps, made.id, RELEASE_TRACKING_CLOSE_FIELD)).toHaveLength(1);
        expect(await statusOf(deps, tracked.key)).toBe('fix-merged');
      });
    },
  );

  test.concurrent("writes the desk's own comment with the reason of the rule", async ({ expect }) => {
    await withTracking(async ({ deps, admin }) => {
      const made = await seedTicket(deps, admin, subject('Screens', { labels: ['ui'] }));
      await inStatus(deps, made.key, 'fix-merged');
      await setRules(deps, [{ labels: ['ui'], note: 'Screens ship with the next release.' }]);

      await closeUntrackedTicket(deps, { ticketId: made.id, actor: admin });

      expect(await commentsOf(deps, made.id)).toEqual([
        'Nothing follows its release any more: screens ship with the next release. Closed.',
      ]);
      expect(await authorsOf(deps, made.id)).toEqual([{ kind: 'system', userId: null }]);
    });
  });

  test.concurrent('leaves the ticket where it is when the workflow has no close target', async () => {
    await withTracking(async ({ deps, admin, events }) => {
      const made = await untrackedInFixMerged(deps, admin);
      await deps.db
        .update(workflowStatuses)
        .set({ boardVisibility: 'archive' })
        .where(eq(workflowStatuses.key, 'closed'));
      events.length = 0;

      const result = await closeUntrackedTicket(deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR });

      expect(result).toEqual({ status: 'unchanged', reason: 'no_close_target' });
      expect(await statusOf(deps, made.key)).toBe('fix-merged');
      expect(events).toEqual([]);
    });
  });

  test.concurrent(
    'an override set by a person closes the ticket in the same request and names the person',
    async () => {
      await withTracking(async ({ deps, admin, member }) => {
        deps.events.onTrackingInputsChanged(closeOnTrackingInputsChanged(deps));
        const made = await seedTicket(deps, admin, subject('Shipped as chore'));
        await inStatus(deps, made.key, 'fix-merged');

        const patched = await updateFields(deps, {
          key: made.key,
          patch: { releaseTracking: 'untracked' },
          actor: member,
        });

        expect(patched).toMatchObject({ status: 'updated', changed: ['releaseTracking'] });
        expect(patched.status === 'updated' && patched.ticket.status.key).toBe('closed');
        expect(await commentsOf(deps, made.id)).toEqual([
          'Nothing follows its release any more: bob turned it off. Closed.',
        ]);
        expect(await authorsOf(deps, made.id)).toEqual([{ kind: 'system', userId: null }]);
        const [mark] = await historyOf(deps, made.id, RELEASE_TRACKING_CLOSE_FIELD);
        expect(mark).toMatchObject({
          actorKind: 'user',
          actorUserId: member.userId,
          toValue: { status: 'closed', by: 'override', rulePosition: null, issueState: null },
        });
      });
    },
  );

  test.concurrent('turning tracking on, or a ticket already in Closed, moves nothing', async () => {
    await withTracking(async ({ deps, admin }) => {
      deps.events.onTrackingInputsChanged(closeOnTrackingInputsChanged(deps));
      const closed = await seedTicket(deps, admin, subject('Closed by hand', { labels: ['no-release'] }));
      await inStatus(deps, closed.key, 'closed');
      await setRules(deps, [{ labels: ['no-release'] }]);

      const forced = await updateFields(deps, { key: closed.key, patch: { releaseTracking: 'tracked' }, actor: admin });
      const relabelled = await updateFields(deps, {
        key: closed.key,
        patch: { labels: ['no-release', 'x'] },
        actor: admin,
      });

      expect(forced.status === 'updated' && forced.ticket.status.key).toBe('closed');
      expect(relabelled.status === 'updated' && relabelled.ticket.status.key).toBe('closed');
      expect(await historyOf(deps, closed.id, RELEASE_TRACKING_CLOSE_FIELD)).toEqual([]);
    });
  });

  test.concurrent(
    'closeUntrackedInTx moves inside the caller transaction, leaves the event to the caller and rolls back with it',
    async () => {
      await withTracking(async ({ deps, admin, events }) => {
        const made = await seedTicket(deps, admin, subject('First chore', { labels: ['no-release'] }));
        const second = await seedTicket(deps, admin, subject('Second chore', { labels: ['no-release'] }));
        await inStatus(deps, made.key, 'fix-merged');
        await inStatus(deps, second.key, 'fix-merged');
        await setRules(deps, [{ labels: ['no-release'] }]);
        events.length = 0;

        await expect(
          deps.db.transaction(async (tx) => {
            const inside = await closeUntrackedInTx(tx, deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR });
            expect(inside).toMatchObject({ status: 'closed' });
            throw new Error('caller rolls back');
          }),
        ).rejects.toThrow('caller rolls back');
        const rolledBack = await statusOf(deps, made.key);
        const committed = await deps.db.transaction((tx) =>
          closeUntrackedInTx(tx, deps, { ticketId: second.id, actor: SYSTEM_JOB_ACTOR, issueState: 'closed' }),
        );

        expect(rolledBack).toBe('fix-merged');
        expect(committed).toMatchObject({ status: 'closed', to: 'closed', event: { ticketKey: second.key } });
        expect(events).toEqual([]);
        expect(await statusOf(deps, second.key)).toBe('closed');
        const [mark] = await historyOf(deps, second.id, RELEASE_TRACKING_CLOSE_FIELD);
        expect(mark?.toValue).toMatchObject({ issueState: 'closed' });
      });
    },
  );
});

describe('closeUntrackedTicket under concurrent writers', () => {
  async function untracked(deps: TicketDeps, admin: TicketActor): Promise<{ id: string; key: string }> {
    const made = await seedTicket(deps, admin, subject('Chore', { labels: ['no-release'] }));
    await inStatus(deps, made.key, 'fix-merged');
    await setRules(deps, [{ labels: ['no-release'] }]);
    return made;
  }

  test.concurrent('two closes of one ticket move it once', async () => {
    await withTracking(async ({ deps, admin, events }) => {
      const made = await untracked(deps, admin);
      events.length = 0;

      const results = await Promise.all([
        closeUntrackedTicket(deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR }),
        closeUntrackedTicket(deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR }),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['closed', 'unchanged']);
      expect(events).toHaveLength(1);
      expect(await historyOf(deps, made.id, RELEASE_TRACKING_CLOSE_FIELD)).toHaveLength(1);
    });
  });

  test.concurrent(
    'a rules save in progress is read after it commits, so a rule removed in it stops the close',
    async ({ expect }) => {
      await withTracking(async ({ deps, admin }) => {
        const made = await untracked(deps, admin);
        const save = hold(deps.db, async (tx) => {
          await lockRulesExclusive(tx);
          await tx.delete(releaseTrackingRules);
        });
        await save.ready;

        const closing = closeUntrackedTicket(deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR });
        await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
        save.release();
        await save.done;

        expect(await closing).toEqual({ status: 'unchanged', reason: 'tracked' });
        expect(await statusOf(deps, made.key)).toBe('fix-merged');
      });
    },
  );

  test.concurrent(
    'a workflow save in progress is read after it commits, so the close names the new status',
    async ({ expect }) => {
      await withTracking(async ({ deps, admin }) => {
        const made = await untracked(deps, admin);
        const save = hold(deps.db, async (tx) => {
          await lockWorkflowExclusive(tx);
          await tx.update(workflowStatuses).set({ name: 'Done' }).where(eq(workflowStatuses.key, 'closed'));
        });
        await save.ready;

        const closing = closeUntrackedTicket(deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR });
        await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
        save.release();
        await save.done;

        expect(await closing).toMatchObject({ status: 'closed', to: 'closed' });
        expect(await commentsOf(deps, made.id)).toEqual([
          'Nothing follows its release any more: tickets with the label no-release are not followed. Done.',
        ]);
      });
    },
  );

  test.concurrent('an override patch that commits first makes the waiting close a no-op', async ({ expect }) => {
    await withTracking(async ({ deps, admin }) => {
      const made = await untracked(deps, admin);
      const save = hold(deps.db, async (tx) => {
        await lockRulesExclusive(tx);
      });
      await save.ready;

      const closing = closeUntrackedTicket(deps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR });
      await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
      const patched = await updateFields(deps, { key: made.key, patch: { releaseTracking: 'tracked' }, actor: admin });
      save.release();
      await save.done;

      expect(patched.status).toBe('updated');
      expect(await closing).toEqual({ status: 'unchanged', reason: 'tracked' });
      expect(await statusOf(deps, made.key)).toBe('fix-merged');
    });
  });
});

describe('listUntrackedInLifecycle', () => {
  test.concurrent(
    'lists untracked tickets in Fix merged and Deployed statuses by number, one page at a time',
    async () => {
      await withTracking(async ({ deps, admin }) => {
        const seeds = [
          ['chore a', 'fix-merged', ['no-release']],
          ['ships', 'fix-merged', []],
          ['chore b', 'ready-on-dev', ['no-release']],
          ['chore in backlog', 'backlog', ['no-release']],
          ['chore closed', 'closed', ['no-release']],
          ['chore c', 'ready-on-staging', ['no-release']],
        ] as const;
        const keys: string[] = [];
        for (const [title, status, labels] of seeds) {
          const made = await seedTicket(deps, admin, subject(title, { labels: [...labels] }));
          if (status !== 'backlog') await inStatus(deps, made.key, status);
          keys.push(made.key);
        }
        await setRules(deps, [{ labels: ['no-release'] }]);

        const first = await listUntrackedInLifecycle(deps.db, SYSTEM_ACCESS, { afterId: '', limit: 2 });
        const second = await listUntrackedInLifecycle(deps.db, SYSTEM_ACCESS, {
          afterId: first.at(-1)?.id ?? '',
          limit: 2,
        });

        expect(first.map((entry) => entry.key)).toEqual([keys[0], keys[2]]);
        expect(second.map((entry) => entry.key)).toEqual([keys[5]]);
      });
    },
  );
});

function inputOf(workflow: WorkflowView): StatusInput[] {
  return workflow.statuses.map(
    ({ key, name, category, color, isInitial, isTerminal, lifecycleRole, boardVisibility }) => ({
      key,
      name,
      category,
      color,
      isInitial,
      isTerminal,
      lifecycleRole,
      boardVisibility,
    }),
  );
}

describe('binding a lifecycle role to a status that holds untracked tickets', () => {
  test.concurrent('is refused with the ticket keys, and allowed once the rules no longer exclude them', async () => {
    await withTracking(async ({ deps, admin }) => {
      const parked: StatusInput = {
        key: 'parked',
        name: 'Parked',
        category: 'active',
        color: '#94a3b8',
        isInitial: false,
        isTerminal: false,
        lifecycleRole: null,
      };
      const withParked = await replaceStatuses(deps, {
        statuses: [...inputOf(await loadWorkflow(deps.db)), parked],
        actor: admin,
      });
      if (withParked.status !== 'ok') throw new Error(withParked.status);
      const chore = await seedTicket(deps, admin, subject('Chore', { labels: ['no-release'] }));
      const ships = await seedTicket(deps, admin, subject('Ships'));
      await inStatus(deps, chore.key, 'parked');
      await inStatus(deps, ships.key, 'parked');
      await setRules(deps, [{ labels: ['no-release'] }]);
      const rebind = inputOf(withParked.workflow).map((status) => {
        if (status.key === 'fix-merged') return { ...status, lifecycleRole: null };
        return status.key === 'parked' ? { ...status, lifecycleRole: 'fix_merged' as const } : status;
      });

      const refused = await replaceStatuses(deps, { statuses: rebind, actor: admin });
      await setRules(deps, []);
      const allowed = await replaceStatuses(deps, { statuses: rebind, actor: admin });

      expect(refused).toEqual({ status: 'role_on_untracked_tickets', keys: [chore.key] });
      expect(allowed.status).toBe('ok');
    });
  });
});
