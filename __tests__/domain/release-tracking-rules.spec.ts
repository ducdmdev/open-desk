import { projects } from '@desk/database/schemas/projects.ts';
import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import { loadTrackingSnapshot } from '@desk/domain/release-tracking.ts';
import { closeUntrackedTicket, closingUnderRules } from '@desk/domain/release-tracking-close.ts';
import {
  MAX_RULE_NOTE_LENGTH,
  MAX_TRACKING_RULES,
  normalizeTrackingRules,
  type RulesInvalidReason,
  replaceTrackingRules,
  type TrackingRuleInput,
} from '@desk/domain/release-tracking-rules.ts';
import { SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { type ReleaseHarness, type SeededTicket, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser } from '@tests/foundation.ts';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const NO_RELEASE: TrackingRuleInput = {
  outcome: 'untracked',
  labels: ['no-release'],
  sources: [],
  types: [],
  repos: [],
  note: null,
};

function rule(changes: Partial<TrackingRuleInput> = {}): TrackingRuleInput {
  return { outcome: 'untracked', labels: [], sources: [], types: [], repos: [], note: null, ...changes };
}

async function adminOf(h: ReleaseHarness): Promise<TicketActor> {
  const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
  return { kind: 'user', userId, via: 'api', canForce: true };
}

async function lastRuleSave(h: ReleaseHarness): Promise<string> {
  const rows = await h.db.select().from(releaseTrackingRules);
  const newest = Math.max(...rows.map((row) => (row.updatedAt ?? row.createdAt).getTime()));
  return h.ticketDeps.clock.fromDate(new Date(newest)).toString();
}

async function labelled(h: ReleaseHarness, ticket: SeededTicket, labels: string[]): Promise<void> {
  await h.db.update(tickets).set({ labels }).where(eq(tickets.id, ticket.id));
}

async function save(h: ReleaseHarness, actor: TicketActor, rules: readonly TrackingRuleInput[], closeTickets = false) {
  const current = await loadTrackingSnapshot(h.db);
  return replaceTrackingRules(h.ticketDeps, { revision: current.revision, rules, actor, closeTickets });
}

async function storedBeforeTheCheck(h: ReleaseHarness, rules: readonly TrackingRuleInput[]): Promise<void> {
  await h.db.insert(releaseTrackingRules).values(
    rules.map(({ outcome, labels, sources, types, repos, note }, index) => ({
      id: h.ticketDeps.ids.generate(),
      position: index + 1,
      outcome,
      labels: [...labels],
      sources: [...sources],
      types: [...types],
      repos: [...repos],
      note: note ?? null,
      createdAt: h.clock.nowDate(),
      createdBy: 'test',
    })),
  );
}

async function waiting(h: ReleaseHarness, project: string, labels: string[] = ['no-release']): Promise<string> {
  const created = await createTicket(h.ticketDeps, {
    source: 'desk',
    actor: SYSTEM_JOB_ACTOR,
    project: { key: project },
    fields: { title: `Waiting ticket of ${project}`, labels },
  });
  if (created.status !== 'created') throw new Error(created.status);
  await h.adopt(created.ticket.key, { status: 'fix-merged' });
  return created.ticket.key;
}

describe('normalizeTrackingRules', () => {
  const REFUSED: [RulesInvalidReason, TrackingRuleInput[]][] = [
    ['too_many', Array.from({ length: MAX_TRACKING_RULES + 1 }, (_, index) => rule({ labels: [`label-${index}`] }))],
    ['invalid_label', [rule({ labels: ['ok', '   '] })]],
    ['invalid_label', [rule({ labels: ['x'.repeat(65)] })]],
    ['invalid_label', [rule({ labels: ['bad\nlabel'] })]],
    ['invalid_repo', [rule({ repos: ['not-a-repo'] })]],
    ['invalid_repo', [rule({ repos: ['acme/shop', 'a/b/c'] })]],
    ['note_too_long', [rule({ note: 'n'.repeat(MAX_RULE_NOTE_LENGTH + 1) })]],
    ['duplicate_rule', [rule({ labels: ['No-Release'] }), rule({ outcome: 'tracked', labels: ['no-release'] })]],
    ['duplicate_rule', [rule(), rule({ outcome: 'tracked' })]],
  ];

  test.concurrent.each(REFUSED)('refuses %s', (reason, rules) => {
    expect(normalizeTrackingRules(rules)).toEqual({ status: 'invalid', reason });
  });

  test.concurrent('accepts exactly the maximum and numbers the rules from 1 in array order', () => {
    const rules = Array.from({ length: MAX_TRACKING_RULES }, (_, index) => rule({ labels: [`label-${index}`] }));

    const normalized = normalizeTrackingRules(rules);

    expect(normalized.status === 'ok' && normalized.rules.map((entry) => entry.position)).toEqual(
      Array.from({ length: MAX_TRACKING_RULES }, (_, index) => index + 1),
    );
  });

  test.concurrent(
    'stores labels and repositories lower case, trimmed, distinct and sorted, and an empty note as null',
    () => {
      const normalized = normalizeTrackingRules([
        rule({
          labels: [' No-Release ', 'chore', 'no-release'],
          sources: ['github', 'desk', 'github'],
          types: ['task', 'bug'],
          repos: ['Acme/Shop', ' acme/shop '],
          note: '   ',
        }),
      ]);

      expect(normalized).toEqual({
        status: 'ok',
        rules: [
          {
            position: 1,
            outcome: 'untracked',
            labels: ['chore', 'no-release'],
            sources: ['desk', 'github'],
            types: ['bug', 'task'],
            repos: ['acme/shop'],
            note: null,
          },
        ],
      });
    },
  );

  test.concurrent('an overlapping rule and a rule with other conditions are not duplicates', () => {
    const normalized = normalizeTrackingRules([
      rule({ labels: ['no-release'] }),
      rule({ labels: ['no-release'], sources: ['desk'] }),
      rule({ outcome: 'tracked' }),
    ]);

    expect(normalized.status).toBe('ok');
  });
});

describe('replaceTrackingRules', () => {
  test.concurrent('saves the ordered rules and answers them with a summary and a revision', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const empty = await loadTrackingSnapshot(h.db);

      const saved = await save(h, admin, [
        rule({ labels: ['No-Release'], note: 'CI regressions' }),
        rule({ outcome: 'tracked', sources: ['desk'], types: ['bug'] }),
      ]);

      expect(saved).toMatchObject({
        status: 'ok',
        closed: [],
        failed: [],
        rules: [
          {
            position: 1,
            outcome: 'untracked',
            labels: ['no-release'],
            note: 'CI regressions',
            summary: 'label no-release',
          },
          { position: 2, outcome: 'tracked', sources: ['desk'], types: ['bug'], summary: 'source desk, type bug' },
        ],
      });
      expect(saved.status === 'ok' && saved.revision).not.toBe(empty.revision);
      expect((await loadTrackingSnapshot(h.db)).revision).toBe(saved.status === 'ok' ? saved.revision : '');
    });
  });

  test.concurrent('a save with a stale revision changes nothing and answers the current rules', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const empty = await loadTrackingSnapshot(h.db);
      const first = await save(h, admin, [NO_RELEASE]);

      const stale = await replaceTrackingRules(h.ticketDeps, {
        revision: empty.revision,
        rules: [rule({ outcome: 'tracked' })],
        actor: admin,
        closeTickets: false,
      });

      expect(stale).toMatchObject({
        status: 'rules_changed',
        rules: [{ position: 1, labels: ['no-release'] }],
        changedBy: 'alice',
        changedAt: await lastRuleSave(h),
      });
      expect(stale.status === 'rules_changed' && stale.revision).toBe(first.status === 'ok' ? first.revision : '');
      expect((await loadTrackingSnapshot(h.db)).rules).toHaveLength(1);
    });
  });

  test.concurrent('a stale save names who removed the last rule, not only who wrote the others', async () => {
    await withRelease(async (h) => {
      const alice = await adminOf(h);
      const farah = await insertUser(h.auth, { login: 'farah', role: 'admin' });
      await h.db.update(users).set({ displayName: 'Farah Haddad' }).where(eq(users.id, farah));
      await save(h, alice, [NO_RELEASE, rule({ labels: ['chore'] })]);
      const read = await loadTrackingSnapshot(h.db);
      h.clock.advance(60_000);
      await save(h, { kind: 'user', userId: farah, via: 'api', canForce: true }, [NO_RELEASE]);

      const stale = await replaceTrackingRules(h.ticketDeps, {
        revision: read.revision,
        rules: [],
        actor: alice,
        closeTickets: false,
      });

      expect(stale).toMatchObject({ status: 'rules_changed', changedBy: 'Farah Haddad' });
    });
  });

  test.concurrent('an invalid list is refused before anything is read or written', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);

      const refused = await replaceTrackingRules(h.ticketDeps, {
        revision: 'not-even-a-revision',
        rules: [rule({ repos: ['nope'] })],
        actor: admin,
        closeTickets: false,
      });

      expect(refused).toEqual({ status: 'invalid', reason: 'invalid_repo' });
      expect(await h.db.select().from(releaseTrackingRules)).toEqual([]);
    });
  });

  test.concurrent(
    'reuses the row of a position, soft-deletes the surplus and inserts new rows after the last',
    async () => {
      await withRelease(async (h) => {
        const admin = await adminOf(h);
        await save(h, admin, [rule({ labels: ['a'] }), rule({ labels: ['b'] })]);
        const [firstRow] = await h.db.select().from(releaseTrackingRules).orderBy(asc(releaseTrackingRules.position));

        await save(h, admin, [rule({ labels: ['b'] })]);
        const afterShrink = await h.db
          .select()
          .from(releaseTrackingRules)
          .orderBy(asc(releaseTrackingRules.createdAt), asc(releaseTrackingRules.position));
        await save(h, admin, [rule({ labels: ['b'] }), rule({ labels: ['c'] }), rule({ labels: ['d'] })]);

        expect(afterShrink.map((row) => [row.labels, row.deletedAt === null])).toEqual([
          [['b'], true],
          [['b'], false],
        ]);
        expect(afterShrink[0]).toMatchObject({ id: firstRow?.id, updatedBy: admin.userId });
        expect(afterShrink[1]).toMatchObject({ deletedBy: admin.userId });
        const live = (await loadTrackingSnapshot(h.db)).rules;
        expect(live.map((entry) => [entry.position, entry.labels])).toEqual([
          [1, ['b']],
          [2, ['c']],
          [3, ['d']],
        ]);
        expect(live[0]?.id).toBe(firstRow?.id);
        expect(await h.db.select().from(releaseTrackingRules)).toHaveLength(4);
      });
    },
  );

  test.concurrent(
    'moves the tickets the new rules leave untracked out of Fix merged and Deployed, in number order, and nothing else',
    async () => {
      await withRelease(async (h) => {
        const admin = await adminOf(h);
        const merged = await h.ticket({ status: 'fix-merged' });
        const deployed = await h.ticket({ status: 'ready-on-dev' });
        const backlog = await h.ticket({ status: 'backlog' });
        const closed = await h.ticket({ status: 'closed' });
        const unlabelled = await h.ticket({ status: 'fix-merged' });
        const overridden = await h.ticket({ status: 'fix-merged' });
        for (const ticket of [merged, deployed, backlog, closed, overridden]) await labelled(h, ticket, ['no-release']);
        await h.db.update(tickets).set({ releaseTracking: 'tracked' }).where(eq(tickets.id, overridden.id));
        h.events.length = 0;

        const saved = await save(h, admin, [NO_RELEASE], true);

        expect(saved).toMatchObject({
          status: 'ok',
          closed: [
            { key: merged.key, from: 'fix-merged' },
            { key: deployed.key, from: 'ready-on-dev' },
          ],
          failed: [],
        });
        expect(
          await Promise.all([merged, deployed, backlog, closed, unlabelled, overridden].map((t) => h.statusOf(t.key))),
        ).toEqual(['closed', 'closed', 'backlog', 'closed', 'fix-merged', 'fix-merged']);
        expect(await h.commentsOf(merged.key)).toEqual([
          'Nothing follows its release any more: tickets with the label no-release are not followed. Closed.',
        ]);
        const signed = await h.db
          .select({ kind: ticketComments.authorKind, userId: ticketComments.authorUserId })
          .from(ticketComments)
          .where(eq(ticketComments.ticketId, merged.id));
        expect(signed).toEqual([{ kind: 'system', userId: null }]);
        expect(await h.historyOf(merged.key, 'release_tracking_close')).toEqual([
          {
            from: 'fix-merged',
            to: { status: 'closed', by: 'rule', rulePosition: 1, issueState: null },
            actorKind: 'user',
            forced: true,
          },
        ]);
        expect(h.events.map((event) => [event.ticketKey, event.to.key, event.actor.userId])).toEqual([
          [merged.key, 'closed', admin.userId],
          [deployed.key, 'closed', admin.userId],
        ]);
      });
    },
  );

  test.concurrent('saving the same rules again moves nothing and leaves the tickets alone', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const ticket = await h.ticket({ status: 'fix-merged' });
      await labelled(h, ticket, ['no-release']);
      await save(h, admin, [NO_RELEASE], true);

      const again = await save(h, admin, [NO_RELEASE]);

      expect(again).toMatchObject({ status: 'ok', closed: [], failed: [] });
      expect(await h.historyOf(ticket.key, 'release_tracking_close')).toHaveLength(1);
    });
  });

  test.concurrent('a ticket that cannot be closed is listed as failed and a later save closes it', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const stuck = await h.ticket({ status: 'fix-merged' });
      const fine = await h.ticket({ status: 'ready-on-dev' });
      for (const ticket of [stuck, fine]) await labelled(h, ticket, ['no-release']);
      await h.db.execute(
        sql.raw(
          `CREATE FUNCTION refuse_close() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'close refused'; END; $$ LANGUAGE plpgsql`,
        ),
      );
      await h.db.execute(
        sql.raw(
          `CREATE TRIGGER refuse_close BEFORE UPDATE ON tickets FOR EACH ROW WHEN (NEW.id = '${stuck.id}' AND OLD.status_id IS DISTINCT FROM NEW.status_id) EXECUTE FUNCTION refuse_close()`,
        ),
      );

      const first = await save(h, admin, [NO_RELEASE], true);
      await h.db.execute(sql.raw('DROP TRIGGER refuse_close ON tickets'));
      const later = [NO_RELEASE, rule({ outcome: 'tracked', sources: ['github'] })];
      const unasked = await save(h, admin, later);
      const retry = await save(h, admin, later, true);

      expect(first).toMatchObject({
        status: 'ok',
        closed: [{ key: fine.key, from: 'ready-on-dev' }],
        failed: [stuck.key],
      });
      expect(unasked).toEqual({ status: 'closes_tickets', count: 1, tickets: [stuck.key] });
      expect(retry).toMatchObject({ status: 'ok', closed: [{ key: stuck.key, from: 'fix-merged' }], failed: [] });
      expect(await h.statusOf(stuck.key)).toBe('closed');
    });
  });

  test.concurrent('two saves of one revision commit one and answer the other rules_changed', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const revision = (await loadTrackingSnapshot(h.db)).revision;

      const results = await Promise.all([
        replaceTrackingRules(h.ticketDeps, { revision, rules: [NO_RELEASE], actor: admin, closeTickets: false }),
        replaceTrackingRules(h.ticketDeps, {
          revision,
          rules: [rule({ labels: ['chore'] })],
          actor: admin,
          closeTickets: false,
        }),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['ok', 'rules_changed']);
      const winner = results.find((result) => result.status === 'ok');
      expect((await loadTrackingSnapshot(h.db)).revision).toBe(winner?.status === 'ok' ? winner.revision : '');
    });
  });
});

describe('a note that holds a secret', () => {
  const secret = `ghs_${'a1B2c3D4'.repeat(5)}`;

  test.concurrent('is refused at its rule, and nothing is saved or closed', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const key = await waiting(h, 'DESK');

      const refused = await save(
        h,
        admin,
        [rule({ outcome: 'tracked', labels: ['ok'] }), rule({ labels: ['no-release'], note: `use ${secret}` })],
        true,
      );

      expect(refused).toEqual({ status: 'text_refused', failures: [{ field: 'rules.1.note', rule: 'secret' }] });
      expect(await h.db.select().from(releaseTrackingRules)).toEqual([]);
      expect(await h.statusOf(key)).toBe('fix-merged');
    });
  });

  test.concurrent('is refused before the question about closing is asked', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      await waiting(h, 'DESK');

      const refused = await save(h, admin, [rule({ labels: ['no-release'], note: secret })]);

      expect(refused).toMatchObject({ status: 'text_refused' });
    });
  });

  test.concurrent('does not keep a preview from counting, and personal data is not checked', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const current = await loadTrackingSnapshot(h.db);
      const input = { revision: current.revision, actor: admin, closeTickets: false };

      const preview = await replaceTrackingRules(h.ticketDeps, {
        ...input,
        rules: [rule({ labels: ['x'], note: secret })],
        preview: true,
      });
      const personal = await replaceTrackingRules(h.ticketDeps, {
        ...input,
        rules: [rule({ labels: ['x'], note: 'Ask jane@example.test about it' })],
      });

      expect(preview).toMatchObject({ status: 'preview', count: 0 });
      expect(personal).toMatchObject({ status: 'ok' });
    });
  });
});

describe('what the closing comment quotes', () => {
  const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

  test.concurrent('passes the privacy rules: the note, the labels of a rule and the status name', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const noted = await h.ticket({ status: 'fix-merged' });
      const tagged = await h.ticket({ status: 'fix-merged' });
      await labelled(h, noted, ['no-release']);
      await labelled(h, tagged, [SECRET]);
      await h.db
        .update(workflowStatuses)
        .set({ name: `Closed ${SECRET}` })
        .where(eq(workflowStatuses.key, 'closed'));

      await storedBeforeTheCheck(h, [
        rule({ labels: ['no-release'], note: `The deploy job signs with ${SECRET}.` }),
        rule({ labels: [SECRET] }),
      ]);
      for (const ticket of [noted, tagged])
        await closeUntrackedTicket(h.ticketDeps, { ticketId: ticket.id, actor: admin });

      expect([...(await h.commentsOf(noted.key)), ...(await h.commentsOf(tagged.key))]).toEqual([
        'Nothing follows its release any more: the deploy job signs with <secret>. Closed <secret>.',
        'Nothing follows its release any more: tickets with the label <secret> are not followed. Closed <secret>.',
      ]);
    });
  });

  test.concurrent("takes the profile of the ticket's project", async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      await insertProjects(h.ticketDeps, [{ key: 'CARE', name: 'care', isDefault: false, repos: [] }]);
      await h.db.update(projects).set({ privacy: 'healthcare-de' }).where(eq(projects.key, 'CARE'));
      const strict = await waiting(h, 'CARE');
      const plain = await waiting(h, 'DESK');

      await save(h, admin, [{ ...NO_RELEASE, note: 'Asked for by Frau Erika Mustermann.' }], true);

      expect((await h.commentsOf(plain))[0]).toContain('asked for by Frau Erika Mustermann');
      expect((await h.commentsOf(strict))[0]).not.toContain('Mustermann');
    });
  });
});

describe('saving rules that would close tickets', () => {
  test.concurrent('saves nothing without the yes, names the tickets, and closes them with it', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const merged = await h.ticket({ status: 'fix-merged' });
      const deployed = await h.ticket({ status: 'ready-on-dev' });
      for (const ticket of [merged, deployed]) await labelled(h, ticket, ['no-release']);
      await save(h, admin, [rule({ outcome: 'tracked', sources: ['github'] })]);
      const rulesBefore = await h.db.select().from(releaseTrackingRules).orderBy(asc(releaseTrackingRules.id));
      const snapshotBefore = await loadTrackingSnapshot(h.db);
      const ticketsBefore = await h.db.select().from(tickets).orderBy(asc(tickets.id));
      const historyBefore = await h.db.select().from(ticketHistory).orderBy(asc(ticketHistory.id));
      h.events.length = 0;

      const refused = await save(h, admin, [NO_RELEASE]);

      expect(refused).toEqual({ status: 'closes_tickets', count: 2, tickets: [merged.key, deployed.key] });
      expect(await h.db.select().from(releaseTrackingRules).orderBy(asc(releaseTrackingRules.id))).toEqual(rulesBefore);
      expect(await loadTrackingSnapshot(h.db)).toEqual(snapshotBefore);
      expect(await h.db.select().from(tickets).orderBy(asc(tickets.id))).toEqual(ticketsBefore);
      expect(await h.db.select().from(ticketHistory).orderBy(asc(ticketHistory.id))).toEqual(historyBefore);
      expect(h.events).toEqual([]);

      const saved = await save(h, admin, [NO_RELEASE], true);

      expect(saved).toMatchObject({
        status: 'ok',
        closed: [
          { key: merged.key, from: 'fix-merged' },
          { key: deployed.key, from: 'ready-on-dev' },
        ],
        failed: [],
      });
      expect(await Promise.all([merged, deployed].map((ticket) => h.statusOf(ticket.key)))).toEqual([
        'closed',
        'closed',
      ]);
    });
  });

  test.concurrent('a stale revision is answered before the question', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const empty = await loadTrackingSnapshot(h.db);
      await save(h, admin, [rule({ outcome: 'tracked', sources: ['github'] })]);
      await waiting(h, 'DESK');

      const stale = await replaceTrackingRules(h.ticketDeps, {
        revision: empty.revision,
        rules: [NO_RELEASE],
        actor: admin,
        closeTickets: false,
      });

      expect(stale).toMatchObject({ status: 'rules_changed' });
    });
  });

  test.concurrent('rules that close nothing need no yes', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const backlog = await h.ticket({ status: 'backlog' });
      const done = await h.ticket({ status: 'closed' });
      const overridden = await h.ticket({ status: 'fix-merged' });
      const other = await h.ticket({ status: 'ready-on-dev' });
      for (const ticket of [backlog, done, overridden]) await labelled(h, ticket, ['no-release']);
      await h.db.update(tickets).set({ releaseTracking: 'tracked' }).where(eq(tickets.id, overridden.id));

      const saved = await save(h, admin, [NO_RELEASE]);

      expect(saved).toMatchObject({ status: 'ok', closed: [], failed: [] });
      expect((await loadTrackingSnapshot(h.db)).rules).toHaveLength(1);
      expect(await Promise.all([overridden, other].map((ticket) => h.statusOf(ticket.key)))).toEqual([
        'fix-merged',
        'ready-on-dev',
      ]);
    });
  });

  test.concurrent('a workflow without a status to close into closes nothing, so nothing asks', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      const key = await waiting(h, 'DESK');
      await h.db.update(workflowStatuses).set({ boardVisibility: 'archive' }).where(eq(workflowStatuses.key, 'closed'));

      const saved = await save(h, admin, [NO_RELEASE]);

      expect(saved).toMatchObject({ status: 'ok', closed: [], failed: [] });
      expect((await loadTrackingSnapshot(h.db)).rules).toHaveLength(1);
      expect(await h.statusOf(key)).toBe('fix-merged');
    });
  });

  test.concurrent('counts every ticket and names ten, ordered by project and then by number', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      await insertProjects(h.ticketDeps, [{ key: 'APPA', name: 'apple', isDefault: false, repos: [] }]);
      const desk: string[] = [];
      for (let index = 0; index < 11; index += 1) desk.push(await waiting(h, 'DESK'));
      const apple = await waiting(h, 'APPA');

      const refused = await save(h, admin, [NO_RELEASE]);

      expect(desk.at(-1)).toBe('DESK-11');
      expect(refused).toEqual({ status: 'closes_tickets', count: 12, tickets: [apple, ...desk.slice(0, 9)] });
    });
  });

  test.concurrent('names only what the access of the caller shows, and a limited caller saves nothing', async () => {
    await withRelease(async (h) => {
      const admin = await adminOf(h);
      await insertProjects(h.ticketDeps, [{ key: 'APPA', name: 'apple', isDefault: false, repos: [] }]);
      const own = await waiting(h, 'DESK');
      await waiting(h, 'APPA');
      const only: ProjectAccess = { kind: 'projects', projectIds: new Set([await defaultProjectId(h.db)]) };
      const normalized = normalizeTrackingRules([NO_RELEASE]);
      if (normalized.status !== 'ok') throw new Error(normalized.reason);

      const named = await closingUnderRules(h.db, only, normalized.rules);
      const refused = await replaceTrackingRules(
        { ...h.ticketDeps, access: only },
        {
          revision: (await loadTrackingSnapshot(h.db)).revision,
          rules: [NO_RELEASE],
          actor: admin,
          closeTickets: false,
        },
      );

      expect(named).toEqual({ count: 1, tickets: [own] });
      expect(refused).toEqual({ status: 'forbidden' });
      expect(await h.db.select().from(releaseTrackingRules)).toEqual([]);
    });
  });
});
