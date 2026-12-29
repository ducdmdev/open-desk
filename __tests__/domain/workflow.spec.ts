import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { workflowTransitions } from '@desk/database/schemas/workflow-transitions.ts';
import { seedDefaultProject } from '@desk/database/seed.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import {
  createTicketEvents,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { createTicket, listTickets, moveTicket } from '@desk/domain/tickets.ts';
import {
  allowedTargets,
  canTransition,
  deleteStatus,
  doneStatusOf,
  hasResolvedRole,
  isResolved,
  lifecycleOf,
  loadWorkflow,
  lockWorkflowExclusive,
  replaceStatuses,
  replaceTransitions,
  replaceWorkflow,
  type StatusInput,
  type TransitionInput,
  type UntrackedTicketLookup,
  type WorkflowDeps,
  type WorkflowStatusView,
  type WorkflowView,
  workflowRevision,
} from '@desk/domain/workflow.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { LOCK_WAIT, waitingAdvisoryLocks } from '@tests/fixtures/lock-hold.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const DESIGN_TRANSITIONS: readonly (readonly [string, string])[] = [
  ['backlog', 'ready'],
  ['ready', 'in-progress'],
  ['in-progress', 'in-review'],
  ['in-review', 'fix-merged'],
  ['in-progress', 'fix-merged'],
  ['fix-merged', 'ready-on-dev'],
  ['ready-on-dev', 'ready-on-staging'],
  ['ready-on-staging', 'closed'],
  ['ready', 'backlog'],
  ['in-progress', 'ready'],
  ['in-review', 'in-progress'],
  ['fix-merged', 'in-review'],
  ['fix-merged', 'in-progress'],
  ['ready-on-dev', 'fix-merged'],
  ['ready-on-staging', 'ready-on-dev'],
  ['backlog', 'closed'],
  ['ready', 'closed'],
  ['in-progress', 'closed'],
  ['in-review', 'closed'],
  ['fix-merged', 'closed'],
  ['ready-on-dev', 'closed'],
  ['closed', 'backlog'],
  ['closed', 'archived'],
  ['archived', 'closed'],
];

const STATUS_KEYS = [
  'backlog',
  'ready',
  'in-progress',
  'in-review',
  'fix-merged',
  'ready-on-dev',
  'ready-on-staging',
  'closed',
  'archived',
];

type Harness = { deps: TicketDeps; events: StatusChangedEvent[]; adminId: string; admin: TicketActor };

async function withWorkflow<T>(run: (harness: Harness) => Promise<T>): Promise<T> {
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
    const admin: TicketActor = { kind: 'user', userId: adminId, via: 'api', canForce: true };
    return await run({ deps, events, adminId, admin });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function asInput(workflow: WorkflowView): StatusInput[] {
  return workflow.statuses.map(({ key, name, category, color, isInitial, isTerminal, lifecycleRole }) => ({
    key,
    name,
    category,
    color,
    isInitial,
    isTerminal,
    lifecycleRole,
  }));
}

function patched(statuses: readonly StatusInput[], changes: Record<string, Partial<StatusInput>>): StatusInput[] {
  return statuses.map((status) => ({ ...status, ...changes[status.key] }));
}

function bindings(workflow: WorkflowView): (string | null)[][] {
  return workflow.statuses.map((status) => [status.key, status.lifecycleRole]);
}

async function pointNowhere(deps: TicketDeps): Promise<void> {
  await deps.db.update(releaseEnvironments).set({ statusId: null });
}

async function pointings(deps: TicketDeps): Promise<(string | null)[][]> {
  const listed = await listReleaseEnvironments(deps);
  return listed.map((environment) => [environment.project, environment.key, environment.statusKey]);
}

function viewOf(key: string, position: number, changes: Partial<WorkflowStatusView> = {}): WorkflowStatusView {
  return {
    id: `id-${key}`,
    key,
    name: key,
    position,
    category: 'active',
    color: '#000000',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: null,
    boardVisibility: 'column',
    ...changes,
  };
}

const RELEASED_STATUS: StatusInput = {
  key: 'released',
  name: 'Released',
  category: 'done',
  color: '#0f766e',
  isInitial: false,
  isTerminal: true,
  lifecycleRole: 'released',
  boardVisibility: 'archive',
};

const WONT_FIX_STATUS: StatusInput = {
  key: 'wont-fix',
  name: 'Wont fix',
  category: 'done',
  color: '#94a3b8',
  isInitial: false,
  isTerminal: true,
  lifecycleRole: null,
};

describe('canTransition over the seeded workflow', () => {
  test.concurrent('allows every seeded transition and nothing else', async () => {
    await withWorkflow(async ({ deps }) => {
      const workflow = await loadWorkflow(deps.db);
      const allowed = new Set(DESIGN_TRANSITIONS.map(([from, to]) => `${from} -> ${to}`));

      const verdicts = STATUS_KEYS.flatMap((from) =>
        STATUS_KEYS.filter((to) => to !== from).map((to) => ({
          pair: `${from} -> ${to}`,
          allowed: canTransition(workflow.statuses, workflow.transitions, from, to).allowed,
        })),
      );

      expect(workflow.statuses.map((status) => status.key)).toEqual(STATUS_KEYS);
      expect(
        verdicts
          .filter((verdict) => verdict.allowed)
          .map((verdict) => verdict.pair)
          .sort(),
      ).toEqual([...allowed].sort());
      expect(verdicts).toHaveLength(72);
    });
  });

  test.concurrent('names the reason a move is refused', async () => {
    await withWorkflow(async ({ deps }) => {
      const { statuses, transitions } = await loadWorkflow(deps.db);

      expect(canTransition(statuses, transitions, 'backlog', 'in-progress')).toEqual({
        allowed: false,
        reason: 'no_transition',
      });
      expect(canTransition(statuses, transitions, 'backlog', 'backlog')).toEqual({
        allowed: false,
        reason: 'same_status',
      });
      expect(canTransition(statuses, transitions, 'backlog', 'nope')).toEqual({
        allowed: false,
        reason: 'unknown_status',
      });
      expect(canTransition(statuses, transitions, 'backlog', 'ready')).toMatchObject({
        allowed: true,
        transition: { from: 'backlog', to: 'ready', name: 'To do' },
      });
    });
  });

  test.concurrent('lists the allowed targets of a status in workflow order', async () => {
    await withWorkflow(async ({ deps }) => {
      const workflow = await loadWorkflow(deps.db);

      expect(allowedTargets(workflow, 'backlog')).toEqual(['ready', 'closed']);
      expect(allowedTargets(workflow, 'closed')).toEqual(['backlog', 'archived']);
    });
  });
});

describe('replaceStatuses', () => {
  test.concurrent('renames, reorders and adds statuses as data', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const current = asInput(await loadWorkflow(deps.db));
      const [first, ...rest] = current;
      if (first === undefined) throw new Error('seeded workflow is empty');
      const next: StatusInput[] = [
        { ...first, name: 'Inbox' },
        {
          key: 'needs-info',
          name: 'Needs info',
          category: 'open',
          color: '#123abc',
          isInitial: false,
          isTerminal: false,
          lifecycleRole: null,
        },
        ...rest,
      ];

      const result = await replaceStatuses(deps, { statuses: next, actor: admin });

      expect(result.status).toBe('ok');
      const workflow = await loadWorkflow(deps.db);
      expect(workflow.statuses.map((status) => [status.key, status.name, status.position])).toEqual(
        next.map((status, position) => [status.key, status.name, position]),
      );
    });
  });

  test.concurrent(
    'refuses to drop a status (deletion goes through deleteStatus) and needs exactly one initial',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const current = asInput(await loadWorkflow(deps.db));

        const dropped = await replaceStatuses(deps, {
          statuses: current.filter((status) => status.key !== 'in-progress'),
          actor: admin,
        });
        const twoInitials = await replaceStatuses(deps, {
          statuses: current.map((status) => ({ ...status, isInitial: true })),
          actor: admin,
        });
        const duplicate = await replaceStatuses(deps, {
          statuses: [
            ...current,
            {
              key: 'backlog',
              name: 'Again',
              category: 'open',
              color: '#000000',
              isInitial: false,
              isTerminal: false,
              lifecycleRole: null,
            },
          ],
          actor: admin,
        });

        expect(dropped).toEqual({ status: 'status_removed', keys: ['in-progress'] });
        expect(twoInitials).toEqual({ status: 'invalid', reason: 'initial_count' });
        expect(duplicate).toEqual({ status: 'invalid', reason: 'duplicate_key' });
        expect((await loadWorkflow(deps.db)).statuses.map((status) => status.key)).toEqual(STATUS_KEYS);
      });
    },
  );
  test.concurrent('a category change into or out of done reconciles closed_at and audits each ticket', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const made = await createTicket(deps, { source: 'desk', fields: { title: 'Was closed' }, actor: admin });
      if (made.status !== 'created') throw new Error(made.status);
      await moveTicket(deps, { key: made.ticket.key, to: 'closed', force: false, comment: null, actor: admin });
      const current = [...asInput(await loadWorkflow(deps.db)), WONT_FIX_STATUS];
      const reopenedCategory = current.map((status) =>
        status.key === 'closed' ? { ...status, category: 'active' as const } : status,
      );

      const demoted = await replaceStatuses(deps, { statuses: reopenedCategory, actor: admin });
      const [afterDemote] = await deps.db.select().from(tickets).where(eq(tickets.id, made.ticket.id));
      const restored = await replaceStatuses(deps, { statuses: current, actor: admin });
      const [afterRestore] = await deps.db.select().from(tickets).where(eq(tickets.id, made.ticket.id));

      expect(demoted.status).toBe('ok');
      expect(afterDemote?.closedAt).toBeNull();
      expect(restored.status).toBe('ok');
      expect(afterRestore?.closedAt).toBeInstanceOf(Date);
      const history = await deps.db
        .select()
        .from(ticketHistory)
        .where(eq(ticketHistory.ticketId, made.ticket.id))
        .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
      expect(history.slice(2).map((row) => [row.field, row.fromValue === null, row.toValue === null])).toEqual([
        ['closedAt', false, true],
        ['closedAt', true, false],
      ]);
    });
  });
});

describe('replaceStatuses lifecycle bindings', () => {
  test.concurrent(
    'loadWorkflow reports the seeded in_review, fix_merged and deployed roles, and the environments point to them',
    async () => {
      await withWorkflow(async ({ deps }) => {
        expect(bindings(await loadWorkflow(deps.db))).toEqual([
          ['backlog', null],
          ['ready', null],
          ['in-progress', null],
          ['in-review', 'in_review'],
          ['fix-merged', 'fix_merged'],
          ['ready-on-dev', 'deployed'],
          ['ready-on-staging', 'deployed'],
          ['closed', null],
          ['archived', null],
        ]);
        expect(await pointings(deps)).toEqual([
          ['DESK', 'dev', 'ready-on-dev'],
          ['DESK', 'staging', 'ready-on-staging'],
          ['DESK', 'production', null],
        ]);
      });
    },
  );

  test.concurrent('a replace moves and clears roles without tripping the unique slots', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const before = await loadWorkflow(deps.db);
      const current = asInput(before);

      const swapped = await replaceStatuses(deps, {
        statuses: patched(current, {
          'fix-merged': { lifecycleRole: null },
          'in-progress': { lifecycleRole: 'fix_merged' },
        }),
        actor: admin,
      });
      const afterSwap = await loadWorkflow(deps.db);
      await pointNowhere(deps);
      const cleared = await replaceStatuses(deps, {
        statuses: current.map((status) => ({ ...status, lifecycleRole: null })),
        actor: admin,
      });
      const afterClear = await loadWorkflow(deps.db);
      const restored = await replaceStatuses(deps, { statuses: current, actor: admin });

      expect(swapped.status).toBe('ok');
      expect(bindings(afterSwap).slice(2, 7)).toEqual([
        ['in-progress', 'fix_merged'],
        ['in-review', 'in_review'],
        ['fix-merged', null],
        ['ready-on-dev', 'deployed'],
        ['ready-on-staging', 'deployed'],
      ]);
      expect(cleared.status).toBe('ok');
      expect(bindings(afterClear).filter(([, role]) => role !== null)).toEqual([]);
      expect(restored.status).toBe('ok');
      expect(bindings(await loadWorkflow(deps.db))).toEqual(bindings(before));
    });
  });

  test.concurrent('refuses a role the lifecycle cannot hold and leaves the workflow untouched', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const before = await loadWorkflow(deps.db);
      const current = asInput(before);
      const refuse = (changes: Record<string, Partial<StatusInput>>) =>
        replaceStatuses(deps, { statuses: patched(current, changes), actor: admin });

      const results = {
        terminalLifecycle: await refuse({
          'fix-merged': { lifecycleRole: null },
          'in-progress': { lifecycleRole: 'fix_merged', isTerminal: true },
        }),
        doneLifecycle: await refuse({
          'fix-merged': { lifecycleRole: null },
          'in-progress': { lifecycleRole: 'fix_merged', category: 'done' },
        }),
        secondFixMerged: await refuse({ 'in-progress': { lifecycleRole: 'fix_merged' } }),
        secondInReview: await refuse({ 'in-progress': { lifecycleRole: 'in_review' } }),
        terminalInReview: await refuse({
          'in-review': { lifecycleRole: null },
          'in-progress': { lifecycleRole: 'in_review', isTerminal: true },
        }),
        doneInReview: await refuse({
          'in-review': { lifecycleRole: null },
          'in-progress': { lifecycleRole: 'in_review', category: 'done' },
        }),
      };

      expect(results).toEqual({
        terminalLifecycle: { status: 'invalid', reason: 'lifecycle_on_done' },
        doneLifecycle: { status: 'invalid', reason: 'lifecycle_on_done' },
        secondFixMerged: { status: 'invalid', reason: 'fix_merged_count' },
        secondInReview: { status: 'invalid', reason: 'in_review_count' },
        terminalInReview: { status: 'invalid', reason: 'lifecycle_on_done' },
        doneInReview: { status: 'invalid', reason: 'lifecycle_on_done' },
      });
      expect(await loadWorkflow(deps.db)).toEqual(before);
    });
  });
});

describe('a name another status has', () => {
  const added = (name: string): StatusInput => ({
    key: 'testing',
    name,
    category: 'active',
    color: '#64748b',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: null,
  });

  test.concurrent('is refused for a new and a renamed status, upper and lower case alike', async ({ expect }) => {
    await withWorkflow(async ({ deps, admin }) => {
      const before = await loadWorkflow(deps.db);
      const current = asInput(before);
      const save = (statuses: readonly StatusInput[]) => replaceStatuses(deps, { statuses, actor: admin });
      const refused = { status: 'invalid', reason: 'duplicate_name' };

      expect(await save([...current, added('IN REVIEW')])).toEqual(refused);
      expect(await save(patched(current, { ready: { name: 'backlog' } }))).toEqual(refused);
      expect(await save(patched(current, { ready: { name: 'Next' }, closed: { name: 'next' } }))).toEqual(refused);
      expect(await loadWorkflow(deps.db)).toEqual(before);
    });
  });

  test.concurrent('does not stop a desk that has two already from saving', async ({ expect }) => {
    await withWorkflow(async ({ deps, admin }) => {
      await deps.db.update(workflowStatuses).set({ name: 'Backlog' }).where(eq(workflowStatuses.key, 'ready'));
      const current = asInput(await loadWorkflow(deps.db));
      const statuses = patched(current, { ready: { name: 'BACKLOG' }, 'in-progress': { name: 'Working' } });

      const saved = await replaceStatuses(deps, { statuses, actor: admin });

      expect(saved.status).toBe('ok');
    });
  });
});

describe('a status an environment points to', () => {
  async function twoProjects(deps: TicketDeps): Promise<void> {
    await insertProjects(deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: ['acme/kiosk'] }]);
    const [dev] = (await listReleaseEnvironments(deps)).filter((environment) => environment.key === 'dev');
    if (dev === undefined) throw new Error('no seeded dev environment');
    await saveEnvironments(deps, [{ ...inputOf(dev), name: 'Kiosk lab', key: 'lab' }], { project: 'KIOSK' });
  }

  test.concurrent('cannot be deleted or lose the role deployed, and the refusal names who points', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      await twoProjects(deps);
      const before = await loadWorkflow(deps.db);
      const current = asFullInput(before);
      const loses = patched(current, { 'ready-on-dev': { lifecycleRole: null } });

      const deleted = await deleteStatus(deps, { key: 'ready-on-dev', moveTo: null, actor: admin });
      const demoted = await replaceStatuses(deps, { statuses: loses, actor: admin });
      const demotedInOneSave = await replaceWorkflow(deps, {
        revision: before.revision,
        statuses: loses,
        transitions: transitionsOf(before),
        actor: admin,
      });

      const uses = [
        {
          status: 'ready-on-dev',
          project: 'DESK',
          environment: 'dev',
          projectName: 'Default',
          environmentName: 'Dev',
        },
        {
          status: 'ready-on-dev',
          project: 'KIOSK',
          environment: 'lab',
          projectName: 'kiosk',
          environmentName: 'Kiosk lab',
        },
      ];
      expect(deleted).toEqual({ status: 'status_in_use', uses });
      expect(demoted).toEqual({ status: 'status_in_use', uses });
      expect(demotedInOneSave).toEqual({ status: 'status_in_use', uses });
      expect(await loadWorkflow(deps.db)).toEqual(before);
    });
  });

  test.concurrent('goes once no environment of any project points to it, a removed one not counting', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      await twoProjects(deps);
      const seeded = (await listReleaseEnvironments(deps, await defaultProjectId(deps.db))).map(inputOf);
      await saveEnvironments(
        deps,
        seeded.filter((environment) => environment.key !== 'dev'),
      );

      const whileKioskPoints = await deleteStatus(deps, { key: 'ready-on-dev', moveTo: null, actor: admin });
      await saveEnvironments(deps, [], { project: 'KIOSK' });
      const afterwards = await deleteStatus(deps, { key: 'ready-on-dev', moveTo: null, actor: admin });

      expect(whileKioskPoints).toEqual({
        status: 'status_in_use',
        uses: [
          {
            status: 'ready-on-dev',
            project: 'KIOSK',
            environment: 'lab',
            projectName: 'kiosk',
            environmentName: 'Kiosk lab',
          },
        ],
      });
      expect(afterwards).toMatchObject({ status: 'deleted' });
    });
  });
});

describe('doneStatusOf and lifecycleOf', () => {
  test.concurrent(
    'the done status is the first terminal done status; a non-terminal done status only when none is terminal',
    () => {
      const statuses = [
        viewOf('early-done', 0, { category: 'done' }),
        viewOf('archived', 2, { category: 'done', isTerminal: true }),
        viewOf('wont-fix', 3, { category: 'done', isTerminal: true }),
        viewOf('active', 1),
      ];

      expect(doneStatusOf(statuses)?.key).toBe('archived');
      expect(doneStatusOf(statuses.filter((status) => !status.isTerminal))?.key).toBe('early-done');
      expect(doneStatusOf(statuses.filter((status) => status.category !== 'done'))).toBeNull();
    },
  );

  test.concurrent(
    'lifecycleOf maps the fix_merged status and the deployed status of each listed environment in that order',
    () => {
      const statuses = [
        viewOf('reviewing', 5, { lifecycleRole: 'in_review' }),
        viewOf('merged', 0, { lifecycleRole: 'fix_merged' }),
        viewOf('on-staging', 1, { lifecycleRole: 'deployed' }),
        viewOf('on-dev', 2, { lifecycleRole: 'deployed' }),
        viewOf('on-qa', 3, { lifecycleRole: 'deployed' }),
        viewOf('finished', 4, { category: 'done', isTerminal: true }),
      ];

      const lifecycle = lifecycleOf({ statuses }, [
        { key: 'dev', statusKey: 'on-dev' },
        { key: 'staging', statusKey: 'on-staging' },
        { key: 'production', statusKey: null },
      ]);

      expect(lifecycle.configured).toBe(true);
      expect(lifecycle.fixMerged?.key).toBe('merged');
      expect(lifecycle.inReview?.key).toBe('reviewing');
      expect(lifecycle.done?.key).toBe('finished');
      expect([...lifecycle.deployedByEnvironment].map(([environment, status]) => [environment, status.key])).toEqual([
        ['dev', 'on-dev'],
        ['staging', 'on-staging'],
      ]);
    },
  );

  test.concurrent('without a fix_merged status the lifecycle is not configured', () => {
    const lifecycle = lifecycleOf(
      { statuses: [viewOf('backlog', 0), viewOf('finished', 1, { category: 'done' })] },
      [],
    );

    expect(lifecycle).toEqual({
      fixMerged: null,
      inReview: null,
      released: null,
      deployedByEnvironment: new Map(),
      done: expect.objectContaining({ key: 'finished' }),
      configured: false,
    });
  });
});

describe('the archived status of a new desk', () => {
  test.concurrent(
    'a person puts a closed ticket away and brings it back, and it stays closed when and by whom it was',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const made = await createTicket(deps, { source: 'desk', fields: { title: 'Old news' }, actor: admin });
        if (made.status !== 'created') throw new Error(made.status);
        const move = (to: string, actor: TicketActor) =>
          moveTicket(deps, { key: made.ticket.key, to, force: false, comment: null, actor });
        const archive = async () =>
          (
            await listTickets(deps, {
              sort: 'created',
              direction: 'desc',
              limit: 50,
              offset: 0,
              boardVisibility: 'archive',
            })
          ).tickets;

        const closed = await move('closed', admin);
        const away = await move('archived', SYSTEM_JOB_ACTOR);
        const listed = await archive();
        const back = await move('closed', SYSTEM_JOB_ACTOR);

        if (closed.status !== 'moved' || away.status !== 'moved' || back.status !== 'moved')
          throw new Error('not moved');
        expect(away.ticket.status).toMatchObject({ key: 'archived', name: 'Archived', category: 'done' });
        expect(listed).toEqual([
          expect.objectContaining({
            key: made.ticket.key,
            closedAt: closed.ticket.closedAt,
            closedBy: { kind: 'user', handle: 'alice', via: 'api' },
          }),
        ]);
        expect(back.ticket).toMatchObject({ status: { key: 'closed' }, closedAt: closed.ticket.closedAt });
        expect(await archive()).toEqual([]);
        expect(doneStatusOf((await loadWorkflow(deps.db)).statuses)?.key).toBe('closed');
      });
    },
  );
});

describe('replaceTransitions', () => {
  test.concurrent('replaces the allowed-transition set; a removed edge is refused afterwards', async () => {
    await withWorkflow(async ({ deps, adminId }) => {
      const current = await loadWorkflow(deps.db);
      const kept = current.transitions
        .filter((transition) => !(transition.from === 'backlog' && transition.to === 'ready'))
        .map(({ from, to, name }) => ({ from, to, name }));

      const removed = await replaceTransitions(deps, { transitions: kept, actor: adminId });
      const afterRemoval = await loadWorkflow(deps.db);
      const restored = await replaceTransitions(deps, {
        transitions: [...kept, { from: 'backlog', to: 'ready', name: null }],
        actor: adminId,
      });
      const afterRestore = await loadWorkflow(deps.db);

      expect(removed.status).toBe('ok');
      expect(canTransition(afterRemoval.statuses, afterRemoval.transitions, 'backlog', 'ready').allowed).toBe(false);
      expect(restored.status).toBe('ok');
      expect(afterRestore.transitions).toHaveLength(24);
      expect(canTransition(afterRestore.statuses, afterRestore.transitions, 'backlog', 'ready')).toMatchObject({
        allowed: true,
        transition: { name: 'To do' },
      });
    });
  });

  test.concurrent('rejects unknown statuses, self loops and duplicates without touching the set', async () => {
    await withWorkflow(async ({ deps, adminId }) => {
      const unknown = await replaceTransitions(deps, {
        transitions: [{ from: 'backlog', to: 'nowhere', name: null }],
        actor: adminId,
      });
      const selfLoop = await replaceTransitions(deps, {
        transitions: [{ from: 'backlog', to: 'backlog', name: null }],
        actor: adminId,
      });
      const duplicate = await replaceTransitions(deps, {
        transitions: [
          { from: 'backlog', to: 'closed', name: null },
          { from: 'backlog', to: 'closed', name: 'Again' },
        ],
        actor: adminId,
      });

      expect(unknown).toEqual({ status: 'unknown_status', keys: ['nowhere'] });
      expect(selfLoop).toEqual({ status: 'invalid', reason: 'self_transition' });
      expect(duplicate).toEqual({ status: 'invalid', reason: 'duplicate_transition' });
      expect((await loadWorkflow(deps.db)).transitions).toHaveLength(24);
    });
  });
});

describe('deleteStatus', () => {
  test.concurrent('a status that still holds tickets needs a move target; the move is audited per ticket', async () => {
    await withWorkflow(async ({ deps, events, adminId }) => {
      const actor = { kind: 'user' as const, userId: adminId, via: 'api' as const, canForce: true };
      const created = await createTicket(deps, { source: 'desk', fields: { title: 'Stuck in develop queue' }, actor });
      if (created.status !== 'created') throw new Error(created.status);
      const moved = await moveTicket(deps, {
        key: created.ticket.key,
        to: 'ready',
        force: false,
        comment: null,
        actor,
      });
      expect(moved.status).toBe('moved');
      events.length = 0;

      const withoutTarget = await deleteStatus(deps, { key: 'ready', moveTo: null, actor });
      const sameTarget = await deleteStatus(deps, { key: 'ready', moveTo: 'ready', actor });
      const deleted = await deleteStatus(deps, { key: 'ready', moveTo: 'backlog', actor });

      expect(withoutTarget).toEqual({ status: 'move_target_required', ticketCount: 1 });
      expect(sameTarget).toEqual({ status: 'move_target_invalid' });
      expect(deleted).toMatchObject({ status: 'deleted', moved: 1 });
      const workflow = await loadWorkflow(deps.db);
      expect(workflow.statuses.map((status) => status.key)).not.toContain('ready');
      expect(
        workflow.transitions.filter((transition) => transition.from === 'ready' || transition.to === 'ready'),
      ).toEqual([]);
      const [ticket] = await deps.db.select().from(tickets).where(eq(tickets.id, created.ticket.id));
      const backlog = workflow.statuses.find((status) => status.key === 'backlog');
      expect(ticket?.statusId).toBe(backlog?.id);
      const history = await deps.db
        .select()
        .from(ticketHistory)
        .where(eq(ticketHistory.ticketId, created.ticket.id))
        .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
      expect(history.map((row) => [row.field, row.fromValue, row.toValue, row.forced])).toEqual([
        ['created', null, { status: 'backlog', title: 'Stuck in develop queue' }, false],
        ['status', 'backlog', 'ready', false],
        ['status', 'ready', 'backlog', true],
      ]);
      expect(events.map((event) => [event.ticketKey, event.from.key, event.to.key, event.forced])).toEqual([
        [created.ticket.key, 'ready', 'backlog', true],
      ]);
    });
  });

  test.concurrent('refuses a move target that carries a lifecycle role, with or without tickets to move', async () => {
    await withWorkflow(async ({ deps, admin, events }) => {
      const made = await createTicket(deps, { source: 'desk', fields: { title: 'Waiting in develop' }, actor: admin });
      if (made.status !== 'created') throw new Error(made.status);
      await moveTicket(deps, {
        key: made.ticket.key,
        to: 'ready',
        force: false,
        comment: null,
        actor: admin,
      });
      events.length = 0;

      const occupied = await deleteStatus(deps, { key: 'ready', moveTo: 'fix-merged', actor: admin });
      const deployed = await deleteStatus(deps, { key: 'ready', moveTo: 'ready-on-dev', actor: admin });
      const empty = await deleteStatus(deps, { key: 'ready-on-staging', moveTo: 'fix-merged', actor: admin });
      const roleless = await deleteStatus(deps, { key: 'ready', moveTo: 'backlog', actor: admin });

      expect(occupied).toEqual({ status: 'move_target_has_role' });
      expect(deployed).toEqual({ status: 'move_target_has_role' });
      expect(empty).toEqual({ status: 'move_target_has_role' });
      expect(roleless).toMatchObject({ status: 'deleted', moved: 1 });
      expect(events.map((event) => event.to.key)).toEqual(['backlog']);
    });
  });

  test.concurrent('a failing audit insert rolls the whole delete back and emits nothing', async () => {
    await withWorkflow(async ({ deps, events, admin }) => {
      const made = await createTicket(deps, { source: 'desk', fields: { title: 'Pinned in develop' }, actor: admin });
      if (made.status !== 'created') throw new Error(made.status);
      await moveTicket(deps, {
        key: made.ticket.key,
        to: 'ready',
        force: false,
        comment: null,
        actor: admin,
      });
      events.length = 0;
      const ghost: TicketActor = { kind: 'user', userId: 'no-such-user', via: 'api', canForce: true };

      await expect(deleteStatus(deps, { key: 'ready', moveTo: 'backlog', actor: ghost })).rejects.toThrow();

      const workflow = await loadWorkflow(deps.db);
      expect(workflow.statuses.map((status) => status.key)).toEqual(STATUS_KEYS);
      expect(workflow.transitions).toHaveLength(24);
      const [ticket] = await deps.db.select().from(tickets).where(eq(tickets.id, made.ticket.id));
      expect(ticket?.statusId).toBe(workflow.statuses.find((status) => status.key === 'ready')?.id);
      expect(events).toEqual([]);
    });
  });

  test.concurrent('refuses the initial status and unknown keys; an empty status deletes without a target', async () => {
    await withWorkflow(async ({ deps, adminId }) => {
      const actor = { kind: 'user' as const, userId: adminId, via: 'api' as const, canForce: true };
      await pointNowhere(deps);

      const initial = await deleteStatus(deps, { key: 'backlog', moveTo: 'closed', actor });
      const unknown = await deleteStatus(deps, { key: 'nope', moveTo: null, actor });
      const empty = await deleteStatus(deps, { key: 'ready-on-staging', moveTo: null, actor });

      expect(initial).toEqual({ status: 'initial_status' });
      expect(unknown).toEqual({ status: 'not_found' });
      expect(empty).toMatchObject({ status: 'deleted', moved: 0 });
    });
  });
});

describe('isResolved', () => {
  test.each([
    ['done', null, true],
    ['open', 'fix_merged', true],
    ['active', 'deployed', true],
    ['open', null, false],
    ['active', 'in_review', false],
  ] as const)('category %s with role %s is resolved: %s', (category, lifecycleRole, resolved) => {
    expect(isResolved({ category, lifecycleRole })).toBe(resolved);
  });
});

describe('adding In review to a desk whose workflow has its own status keys', () => {
  const OLD_STATUSES = [
    ['backlog', 'Backlog', 'open', true, false, null, null],
    ['ready', 'Ready', 'open', false, false, null, null],
    ['in-progress', 'In progress', 'active', false, false, null, null],
    ['ready-for-test-env', 'Fix merged', 'active', false, false, 'fix_merged', null],
    ['ready-for-staging-env', 'Ready on dev', 'active', false, false, 'deployed', 'dev'],
    ['ready-for-production', 'Ready for production', 'active', false, false, null, null],
    ['closed', 'Closed', 'done', false, true, null, null],
  ] as const;

  const OLD_TRANSITIONS = [
    ['backlog', 'ready'],
    ['ready', 'in-progress'],
    ['in-progress', 'ready-for-test-env'],
    ['ready-for-test-env', 'ready-for-staging-env'],
    ['ready-for-staging-env', 'ready-for-production'],
    ['ready-for-production', 'closed'],
    ['ready', 'backlog'],
    ['in-progress', 'ready'],
    ['ready-for-test-env', 'in-progress'],
    ['ready-for-staging-env', 'ready-for-test-env'],
    ['ready-for-production', 'ready-for-staging-env'],
    ['backlog', 'closed'],
    ['ready', 'closed'],
    ['in-progress', 'closed'],
    ['ready-for-test-env', 'closed'],
    ['ready-for-staging-env', 'closed'],
    ['closed', 'backlog'],
  ] as const;

  const IN_REVIEW_STATUS: StatusInput = {
    key: 'in-review',
    name: 'In review',
    category: 'active',
    color: '#14b8a6',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: 'in_review',
  };

  const IN_REVIEW_TRANSITIONS = [
    { from: 'in-progress', to: 'in-review', name: 'In review' },
    { from: 'in-review', to: 'ready-for-test-env', name: 'Fix merged' },
    { from: 'in-review', to: 'in-progress', name: 'Back to in progress' },
    { from: 'ready-for-test-env', to: 'in-review', name: 'Back to in review' },
    { from: 'in-review', to: 'closed', name: 'Close' },
  ];

  test.concurrent(
    'the bodies built from the live workflow insert the status after in-progress, keep every binding and every ticket, and add five transitions',
    async () => {
      const database = await createTestDatabase('migrated');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        const deps: TicketDeps = {
          db: auth.db,
          clock: auth.clock,
          ids: auth.ids,
          events: createTicketEvents({ onListenerError: () => undefined }),
          access: SYSTEM_ACCESS,
        };
        const now = auth.clock.nowDate();
        const audit = { createdAt: now, createdBy: 'system' };
        await seedDefaultProject(auth.db, { ids: auth.ids, now, actor: 'system' });
        await auth.db.delete(releaseEnvironments);
        const statusIds = new Map<string, string>(OLD_STATUSES.map(([key]) => [key, auth.ids.generate()]));
        const idOf = (key: string): string => {
          const id = statusIds.get(key);
          if (id === undefined) throw new Error(`no old status ${key}`);
          return id;
        };
        await auth.db.insert(workflowStatuses).values(
          OLD_STATUSES.map(([key, name, category, isInitial, isTerminal, lifecycleRole], position) => ({
            id: idOf(key),
            key,
            name,
            position,
            category,
            color: '#64748b',
            isInitial,
            isTerminal,
            lifecycleRole,
            ...audit,
          })),
        );
        const projectId = await defaultProjectId(auth.db);
        await auth.db.insert(releaseEnvironments).values(
          OLD_STATUSES.flatMap(([key, , , , , , environment]) =>
            environment === null
              ? []
              : [
                  {
                    id: auth.ids.generate(),
                    projectId,
                    key: environment,
                    name: 'Dev',
                    position: 0,
                    versionUrl: null,
                    versionField: 'appVersion',
                    repo: 'acme/shop',
                    isClosing: false,
                    statusId: idOf(key),
                    graceMs: 600_000,
                    pollIntervalMs: 300_000,
                    enabled: false,
                    ...audit,
                  },
                ],
          ),
        );
        await auth.db.insert(workflowTransitions).values(
          OLD_TRANSITIONS.map(([from, to]) => ({
            id: auth.ids.generate(),
            fromStatusId: idOf(from),
            toStatusId: idOf(to),
            name: to,
            ...audit,
          })),
        );
        const admin: TicketActor = {
          kind: 'user',
          userId: await insertUser(auth, { login: 'alice', role: 'admin' }),
          via: 'api',
          canForce: true,
        };
        const made = await createTicket(deps, {
          source: 'desk',
          fields: { title: 'Sits in fix merged' },
          actor: admin,
        });
        if (made.status !== 'created') throw new Error(made.status);
        await moveTicket(deps, {
          key: made.ticket.key,
          to: 'ready-for-test-env',
          force: true,
          comment: null,
          actor: admin,
        });

        const live = await loadWorkflow(deps.db);
        const liveStatuses = asInput(live);
        const at = liveStatuses.findIndex((status) => status.key === 'in-progress');
        const statusesBody = [...liveStatuses.slice(0, at + 1), IN_REVIEW_STATUS, ...liveStatuses.slice(at + 1)];
        const transitionsBody = [
          ...live.transitions.map(({ from, to, name }) => ({ from, to, name })),
          ...IN_REVIEW_TRANSITIONS,
        ];

        const statuses = await replaceStatuses(deps, { statuses: statusesBody, actor: admin });
        const transitions = await replaceTransitions(deps, { transitions: transitionsBody, actor: admin.userId ?? '' });
        const after = await loadWorkflow(deps.db);
        const [ticket] = await deps.db
          .select({ status: workflowStatuses.key })
          .from(tickets)
          .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
          .where(eq(tickets.id, made.ticket.id));

        expect(live.transitions).toHaveLength(17);
        expect(statuses.status).toBe('ok');
        expect(transitions.status).toBe('ok');
        expect(bindings(after)).toEqual([
          ['backlog', null],
          ['ready', null],
          ['in-progress', null],
          ['in-review', 'in_review'],
          ['ready-for-test-env', 'fix_merged'],
          ['ready-for-staging-env', 'deployed'],
          ['ready-for-production', null],
          ['closed', null],
        ]);
        expect(await pointings(deps)).toEqual([['DESK', 'dev', 'ready-for-staging-env']]);
        expect(after.transitions).toHaveLength(22);
        expect(
          [
            ['in-progress', 'in-review'],
            ['in-review', 'ready-for-test-env'],
            ['in-review', 'in-progress'],
            ['ready-for-test-env', 'in-review'],
            ['in-review', 'closed'],
          ].map(([from, to]) => canTransition(after.statuses, after.transitions, from ?? '', to ?? '').allowed),
        ).toEqual([true, true, true, true, true]);
        expect(ticket?.status).toBe('ready-for-test-env');
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});

function asFullInput(workflow: WorkflowView): StatusInput[] {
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

function transitionsOf(workflow: WorkflowView): TransitionInput[] {
  return workflow.transitions.map(({ from, to, name }) => ({ from, to, name }));
}

async function saved(deps: TicketDeps, admin: TicketActor, statuses: readonly StatusInput[]): Promise<WorkflowView> {
  const result = await replaceStatuses(deps, { statuses, actor: admin });
  if (result.status !== 'ok') throw new Error(`replaceStatuses: ${result.status}`);
  return result.workflow;
}

describe('workflow revision', () => {
  test.concurrent(
    'is a sha256 of the editable fields: ids and audit columns do not move it, every editable field does',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const before = await loadWorkflow(deps.db);
        const current = asFullInput(before);
        const edits = [
          patched(current, { backlog: { name: 'Inbox' } }),
          patched(current, { backlog: { color: '#123abc' } }),
          patched(current, { ready: { boardVisibility: 'archive' } }),
          patched(current, { ready: { category: 'active' } }),
          patched(current, { 'in-progress': { isTerminal: true } }),
          patched(current, { 'in-review': { lifecycleRole: null } }),
          [...current].reverse().map((status) => ({ ...status, isInitial: status.key === 'backlog' })),
        ];

        const resaved = await saved(deps, admin, current);
        const revisions: string[] = [];
        for (const edit of edits) {
          revisions.push((await saved(deps, admin, edit)).revision);
          expect((await saved(deps, admin, current)).revision).toBe(before.revision);
        }
        const transitionRemoved = await replaceTransitions(deps, {
          transitions: transitionsOf(before).slice(1),
          actor: admin.userId ?? '',
        });

        expect(before.revision).toMatch(/^[0-9a-f]{64}$/);
        expect(resaved.revision).toBe(before.revision);
        expect(workflowRevision({ statuses: before.statuses, transitions: before.transitions })).toBe(before.revision);
        expect(
          workflowRevision({
            statuses: before.statuses.map((status) => ({ ...status, id: 'other' })),
            transitions: before.transitions.map((transition) => ({ ...transition, id: 'other' })),
          }),
        ).toBe(before.revision);
        expect(new Set([before.revision, ...revisions]).size).toBe(edits.length + 1);
        expect(transitionRemoved.status === 'ok' && transitionRemoved.workflow.revision).not.toBe(before.revision);
      });
    },
  );

  test.concurrent('loadWorkflow waits for a save in progress and then reads all of it', async ({ expect }) => {
    await withWorkflow(async ({ deps }) => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: () => void = () => undefined;
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const writer = deps.db.transaction(async (tx) => {
        await lockWorkflowExclusive(tx);
        await tx.update(workflowStatuses).set({ name: 'Inbox' }).where(eq(workflowStatuses.key, 'backlog'));
        entered();
        await held;
      });
      try {
        await inside;
        const reader = loadWorkflow(deps.db);
        await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
        release();
        await writer;
        const read = await reader;

        expect(read.statuses.find((status) => status.key === 'backlog')?.name).toBe('Inbox');
        expect(read.revision).toBe(workflowRevision(read));
      } finally {
        release();
        await writer;
      }
    });
  });
});

describe('the released role and board visibility', () => {
  test.concurrent(
    'a released archive status is saved, kept when a later save omits its visibility, and never the close target',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const before = await loadWorkflow(deps.db);
        expect(
          before.statuses.filter((status) => status.boardVisibility !== 'column').map((status) => status.key),
        ).toEqual(['archived']);

        const withReleased = await saved(deps, admin, [...asFullInput(before), RELEASED_STATUS]);
        const afterOmitted = await saved(deps, admin, [
          ...asInput(before),
          { ...RELEASED_STATUS, boardVisibility: undefined },
        ]);
        const lifecycle = lifecycleOf(withReleased, [
          { key: 'dev', statusKey: 'ready-on-dev' },
          { key: 'staging', statusKey: 'ready-on-staging' },
        ]);

        expect(
          withReleased.statuses.map((status) => [status.key, status.lifecycleRole, status.boardVisibility]).slice(-3),
        ).toEqual([
          ['closed', null, 'column'],
          ['archived', null, 'archive'],
          ['released', 'released', 'archive'],
        ]);
        expect(afterOmitted.revision).toBe(withReleased.revision);
        expect(lifecycle.released?.key).toBe('released');
        expect(lifecycle.done?.key).toBe('closed');
        expect(lifecycle.configured).toBe(true);
      });
    },
  );

  test.concurrent(
    'a new status without a visibility lands in its column, and an explicit visibility is stored',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const current = asInput(await loadWorkflow(deps.db));
        const parked: StatusInput = { ...WONT_FIX_STATUS, key: 'parked', name: 'Parked', boardVisibility: 'archive' };

        const workflow = await saved(deps, admin, [...current, WONT_FIX_STATUS, parked]);

        expect(workflow.statuses.slice(-2).map((status) => [status.key, status.boardVisibility])).toEqual([
          ['wont-fix', 'column'],
          ['parked', 'archive'],
        ]);
      });
    },
  );

  test.concurrent('refuses a workflow the board cannot hold and leaves it untouched', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const before = await loadWorkflow(deps.db);
      const current = asFullInput(before);
      const refuse = (statuses: readonly StatusInput[]) => replaceStatuses(deps, { statuses, actor: admin });
      const withReleased = [...current, RELEASED_STATUS];
      const clearedRoles = current.map((status) => ({ ...status, lifecycleRole: null }));

      const results = {
        releasedOnActive: await refuse(patched(withReleased, { released: { category: 'active', isTerminal: false } })),
        secondReleased: await refuse([...withReleased, { ...RELEASED_STATUS, key: 'shipped', name: 'Shipped' }]),
        releasedInColumn: await refuse(patched(withReleased, { released: { boardVisibility: 'column' } })),
        archivedInitial: await refuse(patched(current, { backlog: { boardVisibility: 'archive' } })),
        doneInitial: await refuse(patched(current, { backlog: { category: 'done' } })),
        boundInitial: await refuse(
          patched(current, { 'in-review': { lifecycleRole: null }, backlog: { lifecycleRole: 'in_review' } }),
        ),
        noCloseTarget: await refuse(patched(current, { closed: { boardVisibility: 'archive' } })),
        onlyReleasedIsDone: await refuse(patched(withReleased, { closed: { category: 'active', isTerminal: false } })),
      };

      expect(results).toEqual({
        releasedOnActive: { status: 'invalid', reason: 'released_not_done' },
        secondReleased: { status: 'invalid', reason: 'released_count' },
        releasedInColumn: { status: 'invalid', reason: 'released_must_archive' },
        archivedInitial: { status: 'invalid', reason: 'initial_invalid' },
        doneInitial: { status: 'invalid', reason: 'initial_invalid' },
        boundInitial: { status: 'invalid', reason: 'initial_invalid' },
        noCloseTarget: { status: 'invalid', reason: 'close_target_missing' },
        onlyReleasedIsDone: { status: 'invalid', reason: 'close_target_missing' },
      });
      expect(await loadWorkflow(deps.db)).toEqual(before);
      await pointNowhere(deps);
      const unbound = await saved(deps, admin, patched(clearedRoles, { closed: { boardVisibility: 'archive' } }));
      expect(doneStatusOf(unbound.statuses)).toBeNull();
    });
  });

  test.concurrent(
    'a refused edit of the initial status leaves ticket creation in an open or active, role-less column status',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const current = asFullInput(await loadWorkflow(deps.db));

        const archived = await replaceStatuses(deps, {
          statuses: patched(current, { backlog: { boardVisibility: 'archive' } }),
          actor: admin,
        });
        const bound = await replaceStatuses(deps, {
          statuses: patched(current, { 'in-review': { lifecycleRole: null }, backlog: { lifecycleRole: 'in_review' } }),
          actor: admin,
        });
        const made = await createTicket(deps, { source: 'desk', fields: { title: 'Filed by hand' }, actor: admin });

        expect(archived).toEqual({ status: 'invalid', reason: 'initial_invalid' });
        expect(bound).toEqual({ status: 'invalid', reason: 'initial_invalid' });
        expect(made).toMatchObject({ status: 'created', ticket: { status: { key: 'backlog', category: 'open' } } });
        const initial = (await loadWorkflow(deps.db)).statuses.find((status) => status.isInitial);
        expect(initial).toMatchObject({ key: 'backlog', lifecycleRole: null, boardVisibility: 'column' });
      });
    },
  );

  test.concurrent('a plain done status in a column is the close target while an archived one is not', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const current = asFullInput(await loadWorkflow(deps.db));

      const workflow = await saved(deps, admin, [
        ...patched(current, { closed: { boardVisibility: 'archive' } }),
        WONT_FIX_STATUS,
      ]);

      expect(doneStatusOf(workflow.statuses)?.key).toBe('wont-fix');
      expect(lifecycleOf(workflow, []).done?.key).toBe('wont-fix');
    });
  });

  test.concurrent('released is not a resolved role, and its done category still makes the status resolved', () => {
    expect(hasResolvedRole({ lifecycleRole: 'released' })).toBe(false);
    expect(isResolved({ category: 'done', lifecycleRole: 'released' })).toBe(true);
  });
});

describe('doneStatusOf with several done statuses', () => {
  test.concurrent('ignores archived done statuses and the released status, and prefers a terminal one', () => {
    const statuses = [
      viewOf('shipped', 0, {
        category: 'done',
        isTerminal: true,
        lifecycleRole: 'released',
        boardVisibility: 'archive',
      }),
      viewOf('old', 1, { category: 'done', isTerminal: true, boardVisibility: 'archive' }),
      viewOf('early-done', 2, { category: 'done' }),
      viewOf('finished', 4, { category: 'done', isTerminal: true }),
      viewOf('later-finished', 5, { category: 'done', isTerminal: true }),
    ];

    expect(doneStatusOf(statuses)?.key).toBe('finished');
    expect(doneStatusOf(statuses.filter((status) => status.isTerminal === false))?.key).toBe('early-done');
    expect(doneStatusOf(statuses.slice(0, 2))).toBeNull();
  });
});

describe('role bindings on statuses that hold tickets', () => {
  async function ticketIn(deps: TicketDeps, actor: TicketActor, status: string, title: string): Promise<string> {
    const made = await createTicket(deps, { source: 'desk', fields: { title }, actor });
    if (made.status !== 'created') throw new Error(made.status);
    const moved = await moveTicket(deps, { key: made.ticket.key, to: status, force: true, comment: null, actor });
    if (moved.status !== 'moved') throw new Error(moved.status);
    return made.ticket.key;
  }

  test.concurrent(
    'released refuses an occupied status once, and a status already bound keeps its tickets across saves',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const shipped: StatusInput = { ...WONT_FIX_STATUS, key: 'shipped', name: 'Shipped' };
        const current = asFullInput(await saved(deps, admin, [...asFullInput(await loadWorkflow(deps.db)), shipped]));
        const asReleased = patched(current, { shipped: { lifecycleRole: 'released', boardVisibility: 'archive' } });
        const key = await ticketIn(deps, admin, 'shipped', 'Already shipped');
        const before = await loadWorkflow(deps.db);

        const occupied = await replaceStatuses(deps, { statuses: asReleased, actor: admin });
        const stillRefused = await replaceWorkflow(deps, {
          revision: before.revision,
          statuses: asReleased,
          transitions: transitionsOf(before),
          actor: admin,
        });
        await moveTicket(deps, { key, to: 'closed', force: true, comment: null, actor: admin });
        const emptied = await replaceStatuses(deps, { statuses: asReleased, actor: admin });
        const shippedId = (await loadWorkflow(deps.db)).statuses.find((status) => status.key === 'shipped')?.id ?? '';
        await deps.db.update(tickets).set({ statusId: shippedId }).where(eq(tickets.key, key));
        const resaved = await replaceStatuses(deps, { statuses: asReleased, actor: admin });

        expect(occupied).toEqual({ status: 'role_on_occupied_status', keys: ['shipped'] });
        expect(stillRefused).toEqual({ status: 'role_on_occupied_status', keys: ['shipped'] });
        expect(emptied.status).toBe('ok');
        expect(resaved.status).toBe('ok');
        const [ticket] = await deps.db
          .select({ status: workflowStatuses.key })
          .from(tickets)
          .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId));
        expect(ticket?.status).toBe('shipped');
      });
    },
  );

  test.concurrent(
    'fix_merged and deployed look up untracked tickets only on a status that newly takes the role',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const before = await loadWorkflow(deps.db);
        const current = asFullInput(before);
        const idOf = (key: string): string => before.statuses.find((status) => status.key === key)?.id ?? '';
        const calls: string[][] = [];
        const lookup: UntrackedTicketLookup = async (_tx, statusIds) => {
          calls.push([...statusIds]);
          return statusIds.includes(idOf('in-progress')) ? ['DESK-7', 'DESK-9'] : [];
        };
        const strict: WorkflowDeps = { ...deps, untrackedTicketKeys: lookup };

        const unchanged = await replaceStatuses(strict, { statuses: current, actor: admin });
        const callsBefore = calls.length;
        const toUntracked = await replaceStatuses(strict, {
          statuses: patched(current, {
            'fix-merged': { lifecycleRole: null },
            'in-progress': { lifecycleRole: 'fix_merged' },
          }),
          actor: admin,
        });
        const toClean = await replaceStatuses(strict, {
          statuses: patched(current, {
            'fix-merged': { lifecycleRole: null },
            ready: { lifecycleRole: 'fix_merged' },
          }),
          actor: admin,
        });
        const withoutLookup = await replaceStatuses(deps, {
          statuses: patched(current, {
            'fix-merged': { lifecycleRole: null },
            'in-progress': { lifecycleRole: 'fix_merged' },
          }),
          actor: admin,
        });

        expect(unchanged.status).toBe('ok');
        expect(callsBefore).toBe(0);
        expect(toUntracked).toEqual({ status: 'role_on_untracked_tickets', keys: ['DESK-7', 'DESK-9'] });
        expect(toClean.status).toBe('ok');
        expect(calls).toEqual([[idOf('in-progress')], [idOf('ready')]]);
        expect(withoutLookup.status).toBe('ok');
      });
    },
  );
});

describe('deleteStatus keeps a close target and honours the revision', () => {
  test.concurrent(
    'the last close target of a workflow with bound roles stays; another plain done status lets it go',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const made = await createTicket(deps, { source: 'desk', fields: { title: 'Closed already' }, actor: admin });
        if (made.status !== 'created') throw new Error(made.status);
        await moveTicket(deps, { key: made.ticket.key, to: 'closed', force: false, comment: null, actor: admin });
        const seeded = await loadWorkflow(deps.db);

        const refused = await deleteStatus(deps, { key: 'closed', moveTo: 'backlog', actor: admin });
        const afterRefusal = await loadWorkflow(deps.db);
        await saved(deps, admin, [...asFullInput(seeded), WONT_FIX_STATUS]);
        const allowed = await deleteStatus(deps, { key: 'closed', moveTo: 'wont-fix', actor: admin });

        expect(refused).toEqual({ status: 'close_target_required' });
        expect(afterRefusal).toEqual(seeded);
        expect(allowed).toMatchObject({ status: 'deleted', moved: 1 });
        const [ticket] = await deps.db
          .select({ status: workflowStatuses.key })
          .from(tickets)
          .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
          .where(eq(tickets.id, made.ticket.id));
        expect(ticket?.status).toBe('wont-fix');
      });
    },
  );

  test.concurrent(
    'a workflow without bound roles may lose its last done status, and an empty released status goes',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const current = asFullInput(await loadWorkflow(deps.db));
        await saved(deps, admin, [...current, RELEASED_STATUS]);

        const releasedGone = await deleteStatus(deps, { key: 'released', moveTo: null, actor: admin });
        await pointNowhere(deps);
        await saved(
          deps,
          admin,
          current.map((status) => ({ ...status, lifecycleRole: null })),
        );
        const lastDoneGone = await deleteStatus(deps, { key: 'closed', moveTo: null, actor: admin });

        expect(releasedGone).toMatchObject({ status: 'deleted', moved: 0 });
        expect(lastDoneGone).toMatchObject({ status: 'deleted', moved: 0 });
      });
    },
  );

  test.concurrent(
    'a stale revision is refused with the current workflow, a current or absent one is accepted',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        await pointNowhere(deps);
        const first = await loadWorkflow(deps.db);
        const renamed = await saved(deps, admin, patched(asFullInput(first), { backlog: { name: 'Inbox' } }));

        const stale = await deleteStatus(deps, {
          key: 'ready-on-staging',
          moveTo: null,
          actor: admin,
          revision: first.revision,
        });
        const current = await deleteStatus(deps, {
          key: 'ready-on-staging',
          moveTo: null,
          actor: admin,
          revision: renamed.revision,
        });
        const absent = await deleteStatus(deps, { key: 'ready-on-dev', moveTo: null, actor: admin });

        expect(stale).toEqual({
          status: 'workflow_changed',
          workflow: renamed,
          changedBy: 'alice',
          changedAt: expect.any(String),
        });
        expect(current).toMatchObject({ status: 'deleted' });
        expect(absent).toMatchObject({ status: 'deleted' });
      });
    },
  );
});

describe('replaceWorkflow', () => {
  test.concurrent('saves statuses and transitions together, including a transition to a new status', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const before = await loadWorkflow(deps.db);
      const needsInfo: StatusInput = {
        key: 'needs-info',
        name: 'Needs info',
        category: 'open',
        color: '#123abc',
        isInitial: false,
        isTerminal: false,
        lifecycleRole: null,
        boardVisibility: 'column',
      };

      const result = await replaceWorkflow(deps, {
        revision: before.revision,
        statuses: [...asFullInput(before), needsInfo, RELEASED_STATUS],
        transitions: [
          ...transitionsOf(before),
          { from: 'backlog', to: 'needs-info', name: null },
          { from: 'needs-info', to: 'backlog', name: 'Back to the queue' },
          { from: 'closed', to: 'released', name: null },
        ],
        actor: admin,
      });

      expect(result.status).toBe('ok');
      const after = await loadWorkflow(deps.db);
      expect(result.status === 'ok' && result.workflow).toEqual(after);
      expect(after.revision).not.toBe(before.revision);
      expect(after.statuses.slice(-2).map((status) => status.key)).toEqual(['needs-info', 'released']);
      expect(canTransition(after.statuses, after.transitions, 'backlog', 'needs-info')).toMatchObject({
        allowed: true,
        transition: { name: 'Needs info' },
      });
      expect(canTransition(after.statuses, after.transitions, 'needs-info', 'backlog')).toMatchObject({
        allowed: true,
        transition: { name: 'Back to the queue' },
      });
      expect(after.transitions).toHaveLength(before.transitions.length + 3);
    });
  });

  test.concurrent('a stale revision gets the current workflow back and nothing is written', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const first = await loadWorkflow(deps.db);
      const renamed = await saved(deps, admin, patched(asFullInput(first), { backlog: { name: 'Inbox' } }));

      const stale = await replaceWorkflow(deps, {
        revision: first.revision,
        statuses: patched(asFullInput(first), { backlog: { name: 'Queue' } }),
        transitions: transitionsOf(first).slice(1),
        actor: admin,
      });

      expect(stale).toEqual({
        status: 'workflow_changed',
        workflow: renamed,
        changedBy: 'alice',
        changedAt: expect.any(String),
      });
      expect(await loadWorkflow(deps.db)).toEqual(renamed);
    });
  });

  test.concurrent('every refusal leaves statuses and transitions as they were', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const before = await loadWorkflow(deps.db);
      const statuses = asFullInput(before);
      const transitions = transitionsOf(before);
      const attempt = (changes: { statuses?: readonly StatusInput[]; transitions?: TransitionInput[] }) =>
        replaceWorkflow(deps, {
          revision: before.revision,
          statuses: changes.statuses ?? statuses,
          transitions: changes.transitions ?? transitions.slice(1),
          actor: admin,
        });

      const results = {
        twoReleased: await attempt({
          statuses: [...statuses, RELEASED_STATUS, { ...RELEASED_STATUS, key: 'shipped' }],
        }),
        selfLoop: await attempt({ transitions: [...transitions, { from: 'backlog', to: 'backlog', name: null }] }),
        duplicate: await attempt({
          transitions: [...transitions, { from: 'backlog', to: 'ready', name: 'Again' }],
        }),
        unknownStatus: await attempt({ transitions: [...transitions, { from: 'backlog', to: 'nowhere', name: null }] }),
        dropped: await attempt({
          statuses: statuses.filter((status) => status.key !== 'in-progress'),
          transitions: transitions.filter(({ from, to }) => from !== 'in-progress' && to !== 'in-progress'),
        }),
        droppedWithItsTransitions: await attempt({
          statuses: statuses.filter((status) => status.key !== 'in-progress'),
        }),
        roleInUse: await attempt({
          statuses: patched(statuses, { 'ready-on-staging': { lifecycleRole: null } }),
        }),
      };

      expect(results).toEqual({
        twoReleased: { status: 'invalid', reason: 'released_count' },
        selfLoop: { status: 'invalid', reason: 'self_transition' },
        duplicate: { status: 'invalid', reason: 'duplicate_transition' },
        unknownStatus: { status: 'unknown_status', keys: ['nowhere'] },
        dropped: { status: 'status_removed', keys: ['in-progress'] },
        droppedWithItsTransitions: { status: 'unknown_status', keys: ['in-progress'] },
        roleInUse: {
          status: 'status_in_use',
          uses: [
            {
              status: 'ready-on-staging',
              project: 'DESK',
              environment: 'staging',
              projectName: 'Default',
              environmentName: 'Staging',
            },
          ],
        },
      });
      expect(await loadWorkflow(deps.db)).toEqual(before);
    });
  });

  test.concurrent('a failing audit insert rolls the whole save back', async () => {
    await withWorkflow(async ({ deps, admin }) => {
      const made = await createTicket(deps, { source: 'desk', fields: { title: 'Parked' }, actor: admin });
      if (made.status !== 'created') throw new Error(made.status);
      const withWontFix = await saved(deps, admin, [...asFullInput(await loadWorkflow(deps.db)), WONT_FIX_STATUS]);
      await moveTicket(deps, { key: made.ticket.key, to: 'wont-fix', force: true, comment: null, actor: admin });
      const before = await loadWorkflow(deps.db);
      const ghost: TicketActor = { kind: 'user', userId: 'no-such-user', via: 'api', canForce: true };

      await expect(
        replaceWorkflow(deps, {
          revision: before.revision,
          statuses: patched(asFullInput(withWontFix), {
            backlog: { name: 'Inbox' },
            'wont-fix': { category: 'active' },
          }),
          transitions: transitionsOf(before).slice(1),
          actor: ghost,
        }),
      ).rejects.toThrow();

      expect(await loadWorkflow(deps.db)).toEqual(before);
    });
  });

  test.concurrent(
    'two saves started from the same revision: one is applied, the other gets workflow_changed',
    async () => {
      await withWorkflow(async ({ deps, admin }) => {
        const before = await loadWorkflow(deps.db);
        const save = (name: string) =>
          replaceWorkflow(deps, {
            revision: before.revision,
            statuses: patched(asFullInput(before), { backlog: { name } }),
            transitions: transitionsOf(before),
            actor: admin,
          });

        const results = await Promise.all([save('Inbox'), save('Queue')]);

        expect(results.map((result) => result.status).sort()).toEqual(['ok', 'workflow_changed']);
        const winner = results.findIndex((result) => result.status === 'ok');
        const after = await loadWorkflow(deps.db);
        expect(after.statuses.find((status) => status.key === 'backlog')?.name).toBe(winner === 0 ? 'Inbox' : 'Queue');
      });
    },
  );
});

const MANY_TICKETS = 6_100;

async function holdMany(deps: TicketDeps, statusKey: string): Promise<void> {
  await deps.db.execute(sql`
    insert into tickets (id, number, key, title, status_id, status_since, closed_at, source, project_id, created_at,
      created_by)
    select 'many-' || lpad(n::text, 6, '0'), 1000 + n, 'DESK-' || (1000 + n), 'held ' || n, s.id, now(),
      case when s.category = 'done' then now() end, 'desk', (select id from projects limit 1), now(), 'test'
    from generate_series(1, ${MANY_TICKETS}) as n cross join workflow_statuses s where s.key = ${statusKey}`);
}

async function auditRows(deps: TicketDeps, field: string): Promise<number> {
  return (await deps.db.select({ id: ticketHistory.id }).from(ticketHistory).where(eq(ticketHistory.field, field)))
    .length;
}

describe('a status that holds more tickets than one statement takes audits for', () => {
  test.concurrent('changes its category and audits each ticket', async ({ expect }) => {
    await withWorkflow(async ({ deps, admin }) => {
      await holdMany(deps, 'closed');
      const current = [...asInput(await loadWorkflow(deps.db)), WONT_FIX_STATUS];
      const demoted = current.map((status) =>
        status.key === 'closed' ? { ...status, category: 'active' as const } : status,
      );

      const saved = await replaceStatuses(deps, { statuses: demoted, actor: admin });

      expect(saved.status).toBe('ok');
      expect(await auditRows(deps, 'closedAt')).toBe(MANY_TICKETS);
      const [open] = await deps.db.select().from(tickets).where(eq(tickets.id, 'many-006100'));
      expect(open?.closedAt).toBeNull();
    });
  });

  test.concurrent('is deleted and moves every ticket with its audit row and event', async ({ expect }) => {
    await withWorkflow(async ({ deps, events, admin }) => {
      await holdMany(deps, 'ready');

      const deleted = await deleteStatus(deps, { key: 'ready', moveTo: 'backlog', actor: admin });

      expect(deleted).toMatchObject({ status: 'deleted', moved: MANY_TICKETS });
      expect(await auditRows(deps, 'status')).toBe(MANY_TICKETS);
      expect(events).toHaveLength(MANY_TICKETS);
      const [last] = await deps.db.select().from(tickets).where(eq(tickets.id, 'many-006100'));
      const backlog = (await loadWorkflow(deps.db)).statuses.find((status) => status.key === 'backlog');
      expect(last?.statusId).toBe(backlog?.id);
    });
  });
});
