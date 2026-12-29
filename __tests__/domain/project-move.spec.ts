import { notifications } from '@desk/database/schemas/notifications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { countMatching } from '@desk/domain/project-move.ts';
import { updateProject } from '@desk/domain/projects.ts';
import { SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { addTicketRelation } from '@desk/domain/ticket-relations.ts';
import { createTicket, getTicket, moveTicket, setTicketAssignees } from '@desk/domain/tickets.ts';
import { waitingLocks } from '@tests/fixtures/lock-hold.ts';
import { adminActor, closedAtOf, deployIn, idIn, moveTo } from '@tests/fixtures/move-world.ts';
import {
  addBareKioskOfShop,
  addKioskOfShop,
  issueTicket,
  KIOSK,
  move,
  orderOf,
  previewFor,
  projectsOfKeys,
} from '@tests/fixtures/project-move.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { RELEASE_REPO, type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser } from '@tests/foundation.ts';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

async function world(h: ReleaseHarness, environments?: readonly string[]) {
  await h.configure();
  await addKioskOfShop(h, environments === undefined ? {} : { environments });
  await insertProjects(h.ticketDeps, [{ key: 'BARE', name: 'bare', isDefault: false, repos: [] }]);
  return { actor: await adminActor(h) };
}

async function member(h: ReleaseHarness, login: string): Promise<string> {
  return insertUser(h.auth, { login, role: 'member' });
}

async function idsOf(h: ReleaseHarness): Promise<Record<string, string>> {
  const rows = await h.db.select({ id: projects.id, key: projects.key }).from(projects);
  return Object.fromEntries(rows.map((row) => [row.key, row.id]));
}

async function historyOfProject(h: ReleaseHarness, key: string) {
  const [ticket] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  const rows = await h.db
    .select({
      field: ticketHistory.field,
      from: ticketHistory.fromValue,
      to: ticketHistory.toValue,
      kind: ticketHistory.actorKind,
      by: ticketHistory.actorUserId,
      via: ticketHistory.via,
    })
    .from(ticketHistory)
    .where(eq(ticketHistory.ticketId, ticket?.id ?? ''))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
  return rows.filter((row) => row.field === 'project').map(({ field: _field, ...row }) => row);
}

async function renameProject(h: ReleaseHarness, key: string, changes: Record<string, unknown>) {
  const [row] = await h.db.select({ revision: projects.revision }).from(projects).where(eq(projects.key, key));
  const result = await updateProject(
    { ...h.ticketDeps, log: undefined },
    { ...changes, key, revision: row?.revision ?? 0 },
    SYSTEM_JOB_ACTOR,
  );
  if (result.status !== 'updated') throw new Error(result.status);
}

describe('which tickets match', () => {
  test.concurrent('issue tickets of another project that the rule names this project for today', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const matched = await issueTicket(h, { number: 1, title: 'Kiosk crashes' });
      const fromBare = await issueTicket(h, { number: 2, project: 'BARE' });
      const already = await issueTicket(h, { number: 3, project: KIOSK });
      const unlabelled = await issueTicket(h, { number: 4, labels: ['bug'] });
      const otherRepo = await issueTicket(h, { number: 5, repo: 'acme/other' });
      const error = await createTicket(h.ticketDeps, {
        source: 'error',
        fields: { title: 'An error', labels: ['kiosk'] },
        actor: SYSTEM_JOB_ACTOR,
        github: {
          repo: RELEASE_REPO,
          issueNumber: 6,
          issueUrl: 'https://github.com/acme/shop/issues/6',
          labels: ['kiosk'],
          updatedAt: h.clock.nowDate(),
        },
      });
      const byHand = await createTicket(h.ticketDeps, {
        source: 'desk',
        fields: { title: 'By hand', labels: ['kiosk'] },
        actor,
      });
      if (error.status !== 'created' || byHand.status !== 'created') throw new Error('no ticket');

      const preview = await previewFor(h);

      expect(preview.count).toBe(2);
      expect(preview.tickets).toEqual([
        { key: matched.key, title: 'Kiosk crashes', from: 'DESK' },
        { key: fromBare.key, title: 'Issue 2', from: 'BARE' },
      ]);
      expect(preview.from).toEqual([
        { key: 'BARE', name: 'bare', count: 1 },
        { key: 'DESK', name: expect.any(String), count: 1 },
      ]);
      expect(preview.skipped.count).toBe(0);
      const done = await move(h, orderOf(preview, actor));
      expect(done).toMatchObject({ status: 'moved', moved: 2, left: { count: 0, tickets: [] } });
      expect(
        await projectsOfKeys(h, [
          matched.key,
          fromBare.key,
          already.key,
          unlabelled.key,
          otherRepo.key,
          error.ticket.key,
          byHand.ticket.key,
        ]),
      ).toEqual([KIOSK, KIOSK, KIOSK, 'DESK', 'DESK', 'DESK', 'DESK']);
    });
  });

  test.concurrent('a project a person or an AI client chose stays, and the preview says who chose', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const byPerson = await issueTicket(h, { number: 1, title: 'Chosen' });
      const byClient = await issueTicket(h, { number: 2 });
      const bySystem = await issueTicket(h, { number: 3 });
      const throughClient: TicketActor = { ...actor, via: 'mcp' };
      await moveTo(h, byPerson.key, 'BARE', actor);
      await moveTo(h, byClient.key, 'BARE', throughClient);
      await moveTo(h, bySystem.key, 'BARE', SYSTEM_JOB_ACTOR);

      const preview = await previewFor(h);

      expect(preview.count).toBe(1);
      expect(preview.tickets.map((ticket) => ticket.key)).toEqual([bySystem.key]);
      expect(preview.skipped).toEqual({
        count: 2,
        tickets: [
          { key: byPerson.key, title: 'Chosen', by: 'alice', via: 'api' },
          { key: byClient.key, title: 'Issue 2', by: 'alice', via: 'mcp' },
        ],
      });
      await move(h, orderOf(preview, actor));
      expect(await projectsOfKeys(h, [byPerson.key, byClient.key, bySystem.key])).toEqual(['BARE', 'BARE', KIOSK]);
    });
  });

  test.concurrent('a bulk move is not a choice: the next rule may move the ticket again', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const ticket = await issueTicket(h, { number: 1 });
      await move(h, orderOf(await previewFor(h), actor));
      await h.db
        .update(tickets)
        .set({ githubLabels: ['bug'] })
        .where(eq(tickets.id, ticket.id));

      const back = await previewFor(h, { project: 'DESK' });

      expect(back).toMatchObject({ count: 1, skipped: { count: 0 } });
      await move(h, orderOf(back, actor));
      expect(await projectsOfKeys(h, [ticket.key])).toEqual(['DESK']);
    });
  });
});

describe('the preview', () => {
  test.concurrent('names the first ten tickets and counts the rest', async () => {
    await withRelease(async (h) => {
      await world(h);
      const keys: string[] = [];
      for (let number = 1; number <= 12; number += 1) keys.push((await issueTicket(h, { number })).key);

      const preview = await previewFor(h);

      expect(preview.count).toBe(12);
      expect(preview.tickets.map((ticket) => ticket.key)).toEqual(keys.slice(0, 10));
      expect(preview.statusChanges).toEqual({ count: 0, tickets: [] });
      expect(preview.closes).toEqual({ count: 0, tickets: [] });
      expect(preview.stricter).toBe(false);
    });
  });

  test.concurrent('leaves finished tickets out until the admin asks for them', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const open = await issueTicket(h, { number: 1 });
      const finished = await issueTicket(h, { number: 2, status: 'closed' });

      const without = await previewFor(h);
      const withThem = await previewFor(h, { includeFinished: true });

      expect(without).toMatchObject({ count: 1, finished: { count: 1, tickets: [finished.key] } });
      expect(withThem).toMatchObject({ count: 2, finished: { count: 1, tickets: [finished.key] } });
      expect(without.digest).not.toBe(withThem.digest);
      await move(h, orderOf(without, actor));
      expect(await projectsOfKeys(h, [open.key, finished.key])).toEqual([KIOSK, 'DESK']);
      await move(h, orderOf(await previewFor(h, { includeFinished: true }), actor));
      expect(await projectsOfKeys(h, [finished.key])).toEqual([KIOSK]);
      expect(await h.statusOf(finished.key)).toBe('closed');
    });
  });

  test.concurrent('says which statuses change and which tickets close, and closing needs a yes', async () => {
    await withRelease(async (h) => {
      await h.configure();
      await addBareKioskOfShop(h);
      const actor = await adminActor(h);
      const merged = await issueTicket(h, { number: 1, status: 'fix-merged', fixes: [{ prNumber: 11 }] });
      const waiting = await issueTicket(h, { number: 2 });

      const preview = await previewFor(h);

      expect(preview.statusChanges).toEqual({
        count: 1,
        tickets: [{ key: merged.key, from: 'Fix merged', to: 'Closed' }],
      });
      expect(preview.closes).toEqual({ count: 1, tickets: [merged.key] });
      const unasked = await move(h, orderOf(preview, actor));
      expect(unasked).toEqual({ status: 'closes_tickets', count: 1, tickets: [merged.key] });
      expect(await projectsOfKeys(h, [merged.key, waiting.key])).toEqual(['DESK', 'DESK']);

      const done = await move(h, orderOf(preview, actor, { closeTickets: true }));

      expect(done).toMatchObject({ status: 'moved', moved: 2, statusChanged: 1, closed: 1 });
      expect(await h.statusOf(merged.key)).toBe('closed');
      expect(await closedAtOf(h, merged.key)).not.toBeNull();
    });
  });
});

describe('a change between the preview and the move', () => {
  const changes: [string, (h: ReleaseHarness, key: string, actor: TicketActor) => Promise<unknown>][] = [
    [
      'the labels of a ticket',
      (h, key) =>
        h.db
          .update(tickets)
          .set({ githubLabels: ['bug'] })
          .where(eq(tickets.key, key)),
    ],
    ['a person moved one', (h, key, actor) => moveTo(h, key, 'BARE', actor)],
    [
      'the status of one',
      (h, key, actor) => moveTicket(h.ticketDeps, { key, to: 'in-progress', force: true, comment: null, actor }),
    ],
    ['a new ticket matches', (h) => issueTicket(h, { number: 9 })],
    ['the settings of the project', (h) => renameProject(h, KIOSK, { description: 'The till' })],
    [
      'the settings of the project they come from',
      (h) => renameProject(h, 'DESK', { privacy: 'off', weakenPrivacy: true }),
    ],
  ];

  test.concurrent.for(changes)('%s: nothing is moved and the new preview is shown', async ([, change], { expect }) => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const first = await issueTicket(h, { number: 1 });
      const second = await issueTicket(h, { number: 2 });
      const preview = await previewFor(h);
      await change(h, second.key, actor);

      const result = await move(h, orderOf(preview, actor));

      expect(result.status).toBe('preview_changed');
      if (result.status !== 'preview_changed') return;
      expect(result.preview.digest).not.toBe(preview.digest);
      expect(result.preview).toEqual(await previewFor(h));
      expect(await projectsOfKeys(h, [first.key])).toEqual(['DESK']);
    });
  });

  test.concurrent('a change while the move runs leaves that ticket alone and says so', async ({ expect }) => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const first = await issueTicket(h, { number: 1 });
      const second = await issueTicket(h, { number: 2 });
      const order = orderOf(await previewFor(h), actor);
      let entered: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let proceed: () => void = () => undefined;
      const go = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      const blocker = h.db.transaction(async (tx) => {
        await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, second.id)).for('no key update');
        entered();
        await go;
        await tx
          .update(tickets)
          .set({ githubLabels: ['bug'] })
          .where(eq(tickets.id, second.id));
      });
      try {
        await ready;
        const running = move(h, order);
        await expect.poll(() => waitingLocks(h.db), { timeout: 20_000 }).toBe(1);
        proceed();

        const result = await running;

        expect(result).toMatchObject({ status: 'moved', moved: 1, left: { count: 1, tickets: [second.key] } });
        expect(await projectsOfKeys(h, [first.key, second.key])).toEqual([KIOSK, 'DESK']);
      } finally {
        proceed();
        await blocker;
      }
    });
  });
});

describe('the move', () => {
  test.concurrent('writes history under the admin, keeps the key and follows the status', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const ids = await idsOf(h);
      const ticket = await issueTicket(h, { number: 1, status: 'fix-merged', fixes: [{ prNumber: 11 }] });
      await deployIn(h, ticket, idIn(h.environmentIds, 'dev'));
      expect(await h.statusOf(ticket.key)).toBe('ready-on-dev');
      h.events.length = 0;

      const done = await move(h, orderOf(await previewFor(h), actor));

      expect(done).toMatchObject({ status: 'moved', moved: 1, statusChanged: 1, closed: 0 });
      const [row] = await h.db.select().from(tickets).where(eq(tickets.id, ticket.id));
      expect(row).toMatchObject({ key: ticket.key, projectId: ids[KIOSK] });
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');
      expect(await historyOfProject(h, ticket.key)).toEqual([
        { from: 'DESK', to: KIOSK, kind: 'user', by: actor.userId, via: 'job' },
      ]);
      expect((await h.commentsOf(ticket.key)).at(-1)).toContain('Its fix does not run in kiosk yet.');
      expect(h.events.map((event) => [event.ticketKey, event.from.key, event.to.key])).toEqual([
        [ticket.key, 'ready-on-dev', 'fix-merged'],
      ]);
    });
  });

  test.concurrent('tells each person at most once, also when the move takes several batches', async ({ expect }) => {
    await withRelease(async (h) => {
      await h.configure();
      await addBareKioskOfShop(h);
      const actor = await adminActor(h);
      const bob = await member(h, 'bob');
      const carol = await member(h, 'carol');
      for (let number = 1; number <= 12; number += 1) {
        const ticket = await issueTicket(h, { number, status: 'fix-merged', fixes: [{ prNumber: number + 20 }] });
        const assignees = number === 1 ? [bob, carol, actor.userId ?? ''] : [bob];
        await setTicketAssignees(h.ticketDeps, { key: ticket.key, assignees, actor: SYSTEM_JOB_ACTOR });
      }
      await h.db.delete(notifications);

      const done = await move(h, orderOf(await previewFor(h), actor, { closeTickets: true }));
      expect(done).toMatchObject({ status: 'moved', moved: 12, closed: 12 });

      const told = await h.db
        .select({ to: notifications.recipientUserId, kind: notifications.kind, status: notifications.statusName })
        .from(notifications);
      expect(told.map((row) => row.to).sort()).toEqual([bob, carol].sort());
      expect(told.every((row) => row.kind === 'moved' && row.status === 'Closed')).toBe(true);
    });
  });

  test.concurrent('keeps relations and ends a grouping that would reach across projects', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const ticket = await issueTicket(h, { number: 1 });
      const stays = await issueTicket(h, { number: 2, labels: ['bug'] });
      const root = await createTicket(h.ticketDeps, {
        source: 'error',
        fields: { title: 'Root' },
        actor: SYSTEM_JOB_ACTOR,
      });
      if (root.status !== 'created') throw new Error(root.status);
      await h.db.update(tickets).set({ canonicalTicketId: root.ticket.id }).where(eq(tickets.id, ticket.id));
      await addTicketRelation(h.ticketDeps, { key: ticket.key, kind: 'parent', relatedKey: stays.key, actor });

      await move(h, orderOf(await previewFor(h), actor));

      const [row] = await h.db.select().from(tickets).where(eq(tickets.id, ticket.id));
      expect(row?.canonicalTicketId).toBeNull();
      const { relations } = (await getTicket(h.ticketDeps, ticket.key)) ?? { relations: null };
      expect(relations?.parent?.key).toBe(stays.key);
    });
  });

  test.concurrent('moves nothing when there is nothing to move', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);

      const result = await move(h, orderOf(await previewFor(h), actor));

      expect(result).toMatchObject({ status: 'moved', moved: 0 });
    });
  });

  test.concurrent('two admins at once: one moves, the other is told and moves nothing', async ({ expect }) => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const other = await adminActor(h, 'dana');
      const first = await issueTicket(h, { number: 1 });
      const second = await issueTicket(h, { number: 2 });
      const preview = await previewFor(h);
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocker = h.db.transaction(async (tx) => {
        await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, first.id)).for('no key update');
        entered();
        await released;
      });
      try {
        await ready;
        const running = move(h, orderOf(preview, actor));
        await expect.poll(() => waitingLocks(h.db), { timeout: 20_000 }).toBe(1);

        expect(await move(h, orderOf(preview, other))).toEqual({ status: 'move_in_progress' });

        release();
        expect(await running).toMatchObject({ status: 'moved', moved: 2 });
        const late = await move(h, orderOf(preview, other));
        expect(late.status).toBe('preview_changed');
        for (const key of [first.key, second.key]) expect(await historyOfProject(h, key)).toHaveLength(1);
      } finally {
        release();
        await blocker;
      }
    });
  });
});

describe('access', () => {
  test.concurrent('a person who may not see a project learns nothing of it and moves nothing out', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const ids = await idsOf(h);
      const hidden = await issueTicket(h, { number: 1, title: 'Secret thing' });
      const hiddenChosen = await issueTicket(h, { number: 2 });
      await moveTo(h, hiddenChosen.key, 'BARE', actor);
      await moveTo(h, hiddenChosen.key, 'DESK', actor);
      const hiddenFinished = await issueTicket(h, { number: 3, status: 'closed' });
      const shown = await issueTicket(h, { number: 4, project: 'BARE' });
      const access: ProjectAccess = { kind: 'projects', projectIds: new Set([ids[KIOSK] ?? '', ids.BARE ?? '']) };

      const preview = await previewFor(h, { access, includeFinished: true });

      expect(preview).toMatchObject({
        count: 1,
        from: [{ key: 'BARE', name: 'bare', count: 1 }],
        skipped: { count: 0 },
        finished: { count: 0 },
      });
      const text = JSON.stringify(preview);
      for (const word of ['Secret thing', 'DESK', hidden.key, hiddenChosen.key, hiddenFinished.key]) {
        expect(text).not.toContain(word);
      }
      expect(await move(h, orderOf(preview, actor), access)).toMatchObject({ status: 'moved', moved: 1 });
      expect(await projectsOfKeys(h, [hidden.key, hiddenChosen.key, hiddenFinished.key, shown.key])).toEqual([
        'DESK',
        'DESK',
        'DESK',
        KIOSK,
      ]);
    });
  });

  test.concurrent('a target the person may not see is unknown', async () => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const ids = await idsOf(h);
      await issueTicket(h, { number: 1 });
      const preview = await previewFor(h);
      const access: ProjectAccess = { kind: 'projects', projectIds: new Set([ids.DESK ?? '']) };

      await expect(previewFor(h, { access })).rejects.toThrow('unknown_project');
      expect(await move(h, orderOf(preview, actor), access)).toEqual({ status: 'unknown_project' });
      await expect(previewFor(h, { project: 'NONE' })).rejects.toThrow('unknown_project');
    });
  });
});

describe('counting what a project takes now', () => {
  test.concurrent('counts more issue tickets than one statement takes values for', async () => {
    await withRelease(async (h) => {
      await world(h);
      await h.db.execute(sql`
        insert into tickets (id, number, key, title, status_id, status_since, source, project_id, github_repo,
          github_issue_number, github_labels, created_at, created_by)
        select 'issue-' || n, 1000 + n, 'DESK-' || (1000 + n), 'Issue ' || n, s.id, now(), 'github', p.id,
          ${RELEASE_REPO}, n, array['kiosk'], now(), 'test'
        from generate_series(1, 66000) as n
          cross join (select id from workflow_statuses where is_initial) as s
          cross join (select id from projects where key = 'DESK') as p`);

      expect(await countMatching(h.db, SYSTEM_ACCESS, KIOSK)).toBe(66_000);
    });
  });
});
