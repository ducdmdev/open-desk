import { notifications } from '@desk/database/schemas/notifications.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { applyProjectFile } from '@desk/domain/project-file-apply.ts';
import { exportProjectFile } from '@desk/domain/project-file-export.ts';
import { projectEnvironments, type ReleaseEnvironmentInput } from '@desk/domain/release-environments.ts';
import { createTicketEvents, type StatusChangedEvent } from '@desk/domain/ticket-context.ts';
import { moveTicket, setTicketAssignees } from '@desk/domain/tickets.ts';
import { runProjectCli } from '@scripts/project.ts';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import { adminActor, closedAtOf, observed, ticketIn, toldAbout } from '@tests/fixtures/move-world.ts';
import { RELEASE_REPO, type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { addReleasedStatus } from '@tests/fixtures/released-status.ts';
import { insertUser } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const OTHER_REPO = 'acme/other';

const NONE_DEPLOYS = 'Moved to Closed. The environments of Default changed. None deploys its fix.';

type Change = (list: ReleaseEnvironmentInput[]) => ReleaseEnvironmentInput[];

const REMOVED: Change = () => [];
const SWITCHED_OFF: Change = (list) => list.map((item) => ({ ...item, enabled: false }));
const OTHER_REPOSITORY: Change = (list) => list.map((item) => ({ ...item, repo: OTHER_REPO }));
const STAGING_CLOSES: Change = (list) =>
  list.map((item) => ({
    ...item,
    isClosing: item.key === 'staging',
    statusKey: item.key === 'staging' ? null : item.statusKey,
    enabled: item.key !== 'production',
  }));

function environments(h: ReleaseHarness) {
  return projectEnvironments({ ...h.fixDeps, access: SYSTEM_ACCESS }, 'DESK');
}

async function save(h: ReleaseHarness, change: Change, options: { actor?: string; closeTickets?: boolean } = {}) {
  const deps = { ...h.fixDeps, access: SYSTEM_ACCESS };
  const current = await environments(h);
  const told: StatusChangedEvent[] = [];
  const events = createTicketEvents({ onListenerError: () => undefined });
  events.onStatusChanged((event) => {
    told.push(event);
  });
  const result = await saveEnvironments(
    { ...deps, events },
    change((current?.environments ?? []).map(inputOf)),
    options,
  );
  return { result, told };
}

async function world(h: ReleaseHarness): Promise<void> {
  await h.configure();
  await holdRepos(h.db, [OTHER_REPO]);
}

describe('a ticket waiting for environments that no longer deploy its fix', () => {
  test.concurrent.each([
    ['removed', REMOVED],
    ['given another repository', OTHER_REPOSITORY],
  ])('closes when they are %s, and only once that is asked for', async (_name, change) => {
    await withRelease(async (h) => {
      await world(h);
      const actor = await adminActor(h);
      const follower = await insertUser(h.auth, { login: 'bob', role: 'member' });
      const merged = h.clock.nowDate().toISOString();
      const ticket = await ticketIn(h, 'fix-merged', 1);
      await setTicketAssignees(h.ticketDeps, { key: ticket.key, assignees: ['bob'], actor });
      await h.db.delete(notifications);
      const before = await observed(h, ticket.key);
      const saved = await environments(h);
      h.clock.advance(3 * 3_600_000);

      const unasked = await save(h, change, { actor: actor.userId ?? '' });

      expect(unasked.result).toEqual({ status: 'closes_tickets', count: 1, tickets: [ticket.key] });
      expect(await environments(h)).toEqual(saved);
      expect(await observed(h, ticket.key)).toEqual(before);
      expect(await toldAbout(h, ticket.id)).toEqual([]);
      expect(unasked.told).toEqual([]);

      const { result, told } = await save(h, change, { actor: actor.userId ?? '', closeTickets: true });

      const after = await observed(h, ticket.key);
      expect(result).toMatchObject({ status: 'ok', closed: { count: 1, tickets: [ticket.key] } });
      expect(after.status).toBe('closed');
      expect(after.comments.slice(before.comments.length)).toEqual([NONE_DEPLOYS]);
      expect(after.statusMoves.slice(before.statusMoves.length)).toEqual(['fix-merged > closed by system']);
      expect(await closedAtOf(h, ticket.key)).toBe(merged);
      expect(told.map((event) => `${event.ticketKey} ${event.from.key} > ${event.to.key}`)).toEqual([
        `${ticket.key} fix-merged > closed`,
      ]);
      expect(await toldAbout(h, ticket.id)).toEqual([
        { to: follower, by: actor.userId, kind: 'moved', status: 'Closed' },
      ]);
    });
  });

  test.concurrent('waits while one of them is left, switched on or off', async () => {
    await withRelease(async (h) => {
      await world(h);
      const merged = await ticketIn(h, 'fix-merged', 1);
      const onDev = await ticketIn(h, 'ready-on-dev', 2);
      const before = [await observed(h, merged.key), await observed(h, onDev.key)];

      const off = await save(h, SWITCHED_OFF);
      const oneLeft = await save(h, (list) => list.filter((item) => item.key === 'dev'));

      for (const { result, told } of [off, oneLeft]) {
        expect(result).toMatchObject({ status: 'ok', closed: { count: 0, tickets: [] } });
        expect(told).toEqual([]);
      }
      expect([await observed(h, merged.key), await observed(h, onDev.key)]).toEqual(before);

      const gone = await save(h, OTHER_REPOSITORY);

      expect(gone.result).toEqual({ status: 'closes_tickets', count: 2, tickets: [merged.key, onDev.key] });
      expect([await observed(h, merged.key), await observed(h, onDev.key)]).toEqual(before);
    });
  });

  test.concurrent('a save that closes no ticket asks nothing', async () => {
    await withRelease(async (h) => {
      await world(h);
      await ticketIn(h, 'backlog', 1);
      await ticketIn(h, 'closed', 2);

      const { result } = await save(h, REMOVED);

      expect(result).toMatchObject({ status: 'ok', environments: [], closed: { count: 0, tickets: [] } });
    });
  });

  test.concurrent('counts every ticket and names the ten oldest', async () => {
    await withRelease(async (h) => {
      await world(h);
      const keys: string[] = [];
      for (let prNumber = 1; prNumber <= 12; prNumber += 1) {
        keys.push((await ticketIn(h, 'fix-merged', prNumber)).key);
      }

      const unasked = await save(h, REMOVED);
      const still = await Promise.all(keys.map((key) => h.statusOf(key)));
      const asked = await save(h, REMOVED, { closeTickets: true });

      const named = { count: 12, tickets: keys.slice(0, 10) };
      expect(unasked.result).toEqual({ status: 'closes_tickets', ...named });
      expect(new Set(still)).toEqual(new Set(['fix-merged']));
      expect(asked.result).toMatchObject({ status: 'ok', closed: named });
      expect(asked.told.map((event) => event.ticketKey)).toEqual(keys);
    });
  });

  test.concurrent('closes from a Deployed status too, and no other ticket moves', async () => {
    await withRelease(async (h) => {
      await world(h);
      await addReleasedStatus(h);
      const waiting = await ticketIn(h, 'ready-on-staging', 1);
      const others = [
        await ticketIn(h, 'backlog', 2),
        await ticketIn(h, 'in-review', 3),
        await ticketIn(h, 'closed', 4),
        await ticketIn(h, 'archived', 5),
        await ticketIn(h, 'released', 6),
        await ticketIn(h, 'fix-merged', 7),
        await h.ticket({ status: 'fix-merged' }),
      ];
      const untracked = others.at(-2);
      await h.db
        .update(tickets)
        .set({ releaseTracking: 'untracked' })
        .where(eq(tickets.id, untracked?.id ?? ''));
      const before = [];
      for (const ticket of others) before.push(await observed(h, ticket.key));

      const { told } = await save(h, OTHER_REPOSITORY, { closeTickets: true });

      const after = [];
      for (const ticket of others) after.push(await observed(h, ticket.key));
      expect(await h.statusOf(waiting.key)).toBe('closed');
      expect(after).toEqual(before);
      expect(told.map((event) => event.ticketKey)).toEqual([waiting.key]);
    });
  });

  test.concurrent('an unrelated save moves nothing, also not a ticket a person moved back', async () => {
    await withRelease(async (h) => {
      await world(h);
      const ticket = await ticketIn(h, 'ready-on-dev', 1);
      const reopened = await ticketIn(h, 'ready-on-dev', 2);
      await moveTicket(h.ticketDeps, {
        key: reopened.key,
        to: 'fix-merged',
        force: true,
        comment: null,
        actor: await adminActor(h),
      });
      const before = [await observed(h, ticket.key), await observed(h, reopened.key)];

      const { result, told } = await save(h, (list) => list.map((item) => ({ ...item, name: `${item.name} site` })));

      expect(result.status).toBe('ok');
      expect([await observed(h, ticket.key), await observed(h, reopened.key)]).toEqual(before);
      expect(told).toEqual([]);
    });
  });

  test.concurrent('switching off and on leaves a ticket that a person reopened where it is', async () => {
    await withRelease(async (h) => {
      await world(h);
      const ticket = await ticketIn(h, 'released', 1);
      await moveTicket(h.ticketDeps, {
        key: ticket.key,
        to: 'fix-merged',
        force: true,
        comment: null,
        actor: await adminActor(h),
      });
      const before = await observed(h, ticket.key);
      const saved = (await environments(h))?.environments.map(inputOf) ?? [];

      const off = await save(h, SWITCHED_OFF);
      const on = await save(h, () => saved);

      expect([off.result.status, on.result.status]).toEqual(['ok', 'ok']);
      expect(await observed(h, ticket.key)).toEqual(before);
    });
  });

  test.concurrent('a save that is refused moves nothing', async () => {
    await withRelease(async (h) => {
      await world(h);
      const waiting = await ticketIn(h, 'fix-merged', 1);
      await ticketIn(h, 'ready-on-dev', 2);

      const { result, told } = await save(h, REMOVED, { closeTickets: true });

      expect(result).toMatchObject({ status: 'environment_in_use', keys: ['dev'], count: 1 });
      expect(await h.statusOf(waiting.key)).toBe('fix-merged');
      expect(told).toEqual([]);
    });
  });

  test.concurrent('is released when the environment that now closes has its fix already, once asked', async () => {
    await withRelease(async (h) => {
      await world(h);
      await addReleasedStatus(h);
      const ticket = await ticketIn(h, 'ready-on-staging', 1);
      const before = await observed(h, ticket.key);

      const unasked = await save(h, STAGING_CLOSES);

      expect(unasked.result).toEqual({ status: 'closes_tickets', count: 1, tickets: [ticket.key] });
      expect(await observed(h, ticket.key)).toEqual(before);

      await save(h, STAGING_CLOSES, { closeTickets: true });

      const after = await observed(h, ticket.key);
      expect(after.status).toBe('released');
      expect(after.comments.slice(before.comments.length)).toEqual([
        'Moved to Released. The environments of Default changed. Its fix runs on Dev and Staging.',
      ]);
      expect((await h.historyOf(ticket.key, 'release_completed')).map((entry) => entry.to)).toEqual([
        { environment: 'staging', version: '1.1.0' },
      ]);
    });
  });
});

async function fileWorld(h: ReleaseHarness) {
  await world(h);
  const actor = await adminActor(h);
  const ticket = await ticketIn(h, 'fix-merged', 1);
  const deps = { ...h.ticketDeps, redact: h.redact, sourceKinds: h.auth.sourceKinds };
  const exported = await exportProjectFile(deps, 'DESK');
  if (exported.status !== 'ok') throw new Error(exported.status);
  h.events.length = 0;
  const apply = (text: string, dryRun: boolean) =>
    applyProjectFile(deps, text, { actor, dryRun, prune: false, weakenPrivacy: false });
  return { ticket, deps, text: exported.text, apply };
}

function elsewhere(text: string): string {
  return text.replaceAll(`repository: ${RELEASE_REPO}`, `repository: ${OTHER_REPO}`);
}

const closesOne = (key: string) => `saving these environments closes 1 ticket that waits for a release: ${key}`;

describe('a project file and the tickets that wait', () => {
  test.concurrent('that switches the environments off closes nothing and says nothing of it', async () => {
    await withRelease(async (h) => {
      const { ticket, text, apply } = await fileWorld(h);
      const off = text.replaceAll('enabled: true', 'enabled: false');

      const planned = await apply(off, true);
      const applied = await apply(off, false);

      expect([planned.status, applied.status]).toEqual(['planned', 'applied']);
      expect([...planned.warnings, ...applied.warnings].filter((line) => line.includes('closes'))).toEqual([]);
      expect(await h.statusOf(ticket.key)).toBe('fix-merged');
      expect(h.events).toEqual([]);
    });
  });

  test.concurrent('says in the dry run and on apply how many tickets it closes', async () => {
    await withRelease(async (h) => {
      const { ticket, text, apply } = await fileWorld(h);

      const planned = await apply(elsewhere(text), true);
      const waiting = await h.statusOf(ticket.key);
      const applied = await apply(elsewhere(text), false);

      expect([planned.status, waiting]).toEqual(['planned', 'fix-merged']);
      expect(planned.warnings).toContain(closesOne(ticket.key));
      expect(applied.status).toBe('applied');
      expect(applied.warnings).toContain(closesOne(ticket.key));
      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect((await h.commentsOf(ticket.key)).at(-1)).toBe(NONE_DEPLOYS);
      expect(h.events.map((event) => `${event.ticketKey} ${event.to.key}`)).toEqual([`${ticket.key} closed`]);
    });
  });

  test.concurrent('says it on the command line, as text and as JSON', async () => {
    await withRelease(async (h) => {
      const { ticket, deps, text } = await fileWorld(h);
      const { db, clock, ids, redact, sourceKinds } = deps;
      const cli = async (flags: readonly string[]) => {
        const out: string[] = [];
        const code = await runProjectCli(
          { db, clock, ids, redact, sourceKinds, log: recordingLog().log },
          ['apply', 'desk.yaml', ...flags],
          { out: (line) => out.push(line), err: (line) => out.push(line), read: async () => elsewhere(text) },
        );
        return { code, out: out.join('\n') };
      };

      const planned = await cli(['--dry-run']);
      const asJson = await cli(['--dry-run', '--json']);
      const applied = await cli(['--json']);

      expect([planned.code, asJson.code, applied.code]).toEqual([2, 2, 0]);
      expect(planned.out).toContain(`Notes:\n  ${closesOne(ticket.key)}`);
      expect(JSON.parse(asJson.out)).toMatchObject({ status: 'planned', warnings: [closesOne(ticket.key)] });
      expect(JSON.parse(applied.out)).toMatchObject({ status: 'applied', warnings: [closesOne(ticket.key)] });
      expect(await h.statusOf(ticket.key)).toBe('closed');
    });
  });
});
