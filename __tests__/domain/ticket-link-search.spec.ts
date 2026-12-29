import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { attachTicket, ticketIdByKey } from '@desk/domain/canonical-tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createProject } from '@desk/domain/projects.ts';
import {
  createTicketEvents,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { type LinkKind, linkCandidates } from '@desk/domain/ticket-link-search.ts';
import { addTicketRelation } from '@desk/domain/ticket-relations.ts';
import { createTicket, moveTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Harness = { deps: TicketDeps; admin: TicketActor };

async function withDesk(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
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
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    const admin: TicketActor = { kind: 'user', userId: adminId, via: 'ui', canForce: true };
    const shop = await createProject(deps, { key: 'SHOP', name: 'Online shop' }, admin);
    if (shop.status !== 'created') throw new Error(shop.status);
    await run({ deps, admin });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

type Filing = {
  title: string;
  project?: string;
  message?: string;
  severity?: 'S1' | 'S3';
  error?: boolean;
  by?: TicketActor;
};

async function filed({ deps, admin }: Harness, filing: Filing) {
  const { title, project = 'DESK', message, severity, error = false, by } = filing;
  const evidence =
    message === undefined ? {} : { evidence: { excerpt: message, errorCode: null, exceptionType: null, traceIds: [] } };
  const result = await createTicket(deps, {
    source: error ? 'error' : 'desk',
    fields: { title, ...evidence, ...(severity === undefined ? {} : { severity }) },
    project: { key: project },
    actor: by ?? admin,
  });
  if (result.status !== 'created') throw new Error(result.status);
  return result.ticket.key;
}

async function related(harness: Harness, kind: 'parent' | 'blocked_by', key: string, relatedKey: string) {
  const result = await addTicketRelation(harness.deps, { key, kind, relatedKey, actor: harness.admin });
  if (result.status !== 'added') throw new Error(result.status);
}

async function found(
  harness: Harness,
  key: string,
  kind: LinkKind,
  text = '',
  deps: TicketDeps = harness.deps,
  githubVisible = true,
) {
  const result = await linkCandidates(deps, { key, kind, text, githubVisible });
  if (result.status !== 'found') throw new Error(result.status);
  return result.candidates.map((candidate) => candidate.key);
}

async function grouped(harness: Harness, key: string, under: string) {
  const ticketId = await ticketIdByKey(harness.deps.db, key, SYSTEM_ACCESS);
  const canonicalTicketId = await ticketIdByKey(harness.deps.db, under, SYSTEM_ACCESS);
  if (ticketId === null || canonicalTicketId === null) throw new Error('unknown key');
  const result = await attachTicket(harness.deps, {
    ticketId,
    canonicalTicketId,
    reason: 'manual',
    actor: harness.admin,
  });
  if (result.status !== 'attached') throw new Error(result.status);
}

async function finished(harness: Harness, key: string) {
  const result = await moveTicket(harness.deps, {
    key,
    to: 'closed',
    force: true,
    comment: null,
    actor: harness.admin,
  });
  if (result.status !== 'moved') throw new Error(result.status);
}

const sorted = (keys: readonly string[]) => [...keys].sort();

describe('the tickets a link can lead to', () => {
  test.concurrent('a parent leaves out the ticket, what is a part of it and the parent it has', async () => {
    await withDesk(async (harness) => {
      const top = await filed(harness, { title: 'Checkout rewrite' });
      const slice = await filed(harness, { title: 'Checkout form' });
      const step = await filed(harness, { title: 'Checkout button' });
      const parent = await filed(harness, { title: 'Checkout epic' });
      const other = await filed(harness, { title: 'Checkout in the shop', project: 'SHOP' });
      await related(harness, 'parent', slice, top);
      await related(harness, 'parent', step, slice);
      await related(harness, 'parent', top, parent);

      expect(sorted(await found(harness, top, 'parent'))).toEqual(sorted([other]));
      expect(sorted(await found(harness, step, 'parent'))).toEqual(sorted([top, parent, other]));
    });
  });

  test.concurrent(
    'a blocker leaves out what waits for the ticket, what blocks it already and finished work',
    async () => {
      await withDesk(async (harness) => {
        const base = await filed(harness, { title: 'Upgrade the payment library' });
        const waits = await filed(harness, { title: 'Payment retries' });
        const waitsForThat = await filed(harness, { title: 'Payment retry report' });
        const blocker = await filed(harness, { title: 'Payment sandbox' });
        const done = await filed(harness, { title: 'Payment keys' });
        const free = await filed(harness, { title: 'Payment webhooks', project: 'SHOP' });
        await related(harness, 'blocked_by', waits, base);
        await related(harness, 'blocked_by', waitsForThat, waits);
        await related(harness, 'blocked_by', base, blocker);
        await finished(harness, done);

        expect(await found(harness, base, 'blocked_by')).toEqual([free]);
        expect(sorted(await found(harness, free, 'blocked_by'))).toEqual(sorted([base, waits, waitsForThat, blocker]));
      });
    },
  );

  test.concurrent('the same failure is an error of the same project that stands on its own', async () => {
    await withDesk(async (harness) => {
      const one = await filed(harness, { title: 'sum: TypeError', error: true });
      const two = await filed(harness, { title: 'total: TypeError', error: true });
      const three = await filed(harness, { title: 'cart: TypeError', error: true });
      const under = await filed(harness, { title: 'checkout: TypeError', error: true });
      await filed(harness, { title: 'Write the notes' });
      await filed(harness, { title: 'shop: TypeError', project: 'SHOP', error: true });
      await grouped(harness, under, two);

      expect(sorted(await found(harness, one, 'same'))).toEqual(sorted([two, three]));
      expect(await found(harness, under, 'same')).toEqual([]);
    });
  });

  test.concurrent('are found by key, title and message, the finished ones last', async () => {
    await withDesk(async (harness) => {
      const subject = await filed(harness, { title: 'Subject' });
      const byTitle = await filed(harness, { title: 'The voucher field is empty' });
      const byMessage = await filed(harness, {
        title: 'sum: TypeError',
        message: 'TypeError: cannot read the voucher of the cart\n  at sumCart (src/cart.ts:4)',
        error: true,
      });
      const done = await filed(harness, { title: 'Voucher export' });
      await filed(harness, { title: 'Something else' });
      await finished(harness, done);

      expect(await found(harness, subject, 'parent', 'voucher')).toEqual([byMessage, byTitle, done]);
      expect(await found(harness, subject, 'parent', 'read voucher')).toEqual([byMessage]);
      expect(await found(harness, subject, 'parent', byTitle.toLowerCase())).toEqual([byTitle]);
      expect(await found(harness, subject, 'parent', '100%')).toEqual([]);
    });
  });

  test.concurrent('put the most severe first, then the newest, and the finished ones last', async () => {
    await withDesk(async (harness) => {
      const subject = await filed(harness, { title: 'Ledger subject' });
      const severe = await filed(harness, { title: 'Severe ledger', severity: 'S1' });
      const mild = await filed(harness, { title: 'Mild ledger', severity: 'S3' });
      const unrated = await filed(harness, { title: 'Unrated ledger' });
      const done = await filed(harness, { title: 'Done ledger', severity: 'S1' });
      await finished(harness, done);

      expect(await found(harness, subject, 'parent', 'ledger')).toEqual([severe, mild, unrated, done]);
    });
  });

  test.concurrent('say the headline, the status, the project and the errors', async () => {
    await withDesk(async (harness) => {
      const subject = await filed(harness, { title: 'Subject' });
      const key = await filed(harness, {
        title: 'sum: TypeError',
        message: 'TypeError: no cart',
        error: true,
        by: SYSTEM_JOB_ACTOR,
      });

      const result = await linkCandidates(harness.deps, {
        key: subject,
        kind: 'parent',
        text: 'cart',
        githubVisible: true,
      });

      expect(result).toEqual({
        status: 'found',
        candidates: [
          {
            key,
            title: 'sum: TypeError',
            headline: 'TypeError: no cart',
            severity: null,
            project: { key: 'DESK', name: 'Default' },
            status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
            errors: null,
          },
        ],
      });
    });
  });

  test.concurrent('are only those of projects the person sees, and an unknown ticket has none', async () => {
    await withDesk(async (harness) => {
      const subject = await filed(harness, { title: 'Subject' });
      const own = await filed(harness, { title: 'Ledger one' });
      const other = await filed(harness, { title: 'Ledger two', project: 'SHOP' });
      const [desk] = await harness.deps.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'DESK'));
      if (desk === undefined) throw new Error('no DESK project');
      const limited: TicketDeps = { ...harness.deps, access: { kind: 'projects', projectIds: new Set([desk.id]) } };

      expect(await found(harness, subject, 'parent', 'ledger', limited)).toEqual([own]);
      expect(await linkCandidates(limited, { key: other, kind: 'parent', text: '', githubVisible: true })).toEqual({
        status: 'not_found',
      });
    });
  });

  test.concurrent('name why a ticket asked for by its key cannot be chosen', async () => {
    await withDesk(async (harness) => {
      const top = await filed(harness, { title: 'Checkout rewrite' });
      const slice = await filed(harness, { title: 'Checkout form' });
      const parent = await filed(harness, { title: 'Checkout epic' });
      const done = await filed(harness, { title: 'Old checkout' });
      const open = await filed(harness, { title: 'Checkout button' });
      await related(harness, 'parent', slice, top);
      await related(harness, 'parent', top, parent);
      await related(harness, 'blocked_by', top, open);
      await finished(harness, done);
      const why = async (key: string, kind: LinkKind, text: string) => {
        const result = await linkCandidates(harness.deps, { key, kind, text, githubVisible: true });
        if (result.status !== 'found') throw new Error(result.status);
        return result.candidates.map((candidate) => [candidate.key, candidate.refusal ?? null]);
      };

      expect((await why(top, 'parent', top))[0]).toEqual([top, 'self']);
      expect((await why(top, 'parent', parent.toLowerCase()))[0]).toEqual([parent, 'listed']);
      expect((await why(top, 'parent', slice))[0]).toEqual([slice, 'part']);
      expect((await why(top, 'blocked_by', open))[0]).toEqual([open, 'listed']);
      expect((await why(open, 'blocked_by', top))[0]).toEqual([top, 'waits']);
      expect((await why(top, 'blocked_by', done))[0]).toEqual([done, 'closed']);
      expect((await why(top, 'parent', done))[0]).toEqual([done, null]);
    });
  });

  test.concurrent('name why an error asked for by its key is not the same failure', async () => {
    await withDesk(async (harness) => {
      const error = { error: true, by: SYSTEM_JOB_ACTOR } as const;
      const subject = await filed(harness, { title: 'Subject', ...error });
      const under = await filed(harness, { title: 'Under', ...error });
      const elsewhere = await filed(harness, { title: 'Elsewhere', ...error });
      const theirs = await filed(harness, { title: 'Theirs', ...error });
      const task = await filed(harness, { title: 'Task' });
      const shop = await filed(harness, { title: 'Shop', project: 'SHOP', ...error });
      await grouped(harness, under, subject);
      await grouped(harness, theirs, elsewhere);
      const why = async (text: string) => {
        const result = await linkCandidates(harness.deps, { key: subject, kind: 'same', text, githubVisible: true });
        if (result.status !== 'found') throw new Error(result.status);
        const found = result.candidates.find((candidate) => candidate.key === text);
        return found === undefined ? 'not listed' : (found.refusal ?? null);
      };

      expect([await why(subject), await why(under), await why(theirs), await why(task), await why(shop)]).toEqual([
        'self',
        'listed',
        'grouped',
        'no_error',
        'other_project',
      ]);
      expect(await why(elsewhere)).toBeNull();
      expect(await why('DESK-999')).toBe('not listed');
    });
  });

  test.concurrent('show no GitHub issue number to somebody who sees no GitHub links', async () => {
    await withDesk(async (harness) => {
      const subject = await filed(harness, { title: 'Subject' });
      const mirrored = await filed(harness, { title: 'GitHub issue #1234' });
      await harness.deps.db
        .update(tickets)
        .set({ source: 'github', githubRepo: 'acme/shop', githubIssueNumber: 1234 })
        .where(eq(tickets.key, mirrored));

      const seen = await linkCandidates(harness.deps, { key: subject, kind: 'parent', text: '', githubVisible: false });

      expect(seen).toMatchObject({ candidates: [{ title: 'GitHub issue', headline: 'GitHub issue' }] });
      expect(await found(harness, subject, 'parent', '#1234', harness.deps, false)).toEqual([]);
    });
  });
});
