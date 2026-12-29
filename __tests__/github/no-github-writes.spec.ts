import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { createDeskTicket, type DeskTicketInput } from '@desk/domain/desk-tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { addComment, moveTicket, setTicketAssignees, updateFields } from '@desk/domain/tickets.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { insertUser } from '@tests/foundation.ts';
import { SHOP_AND_KIOSK_REPOS, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const TICK_MS = 6 * 60_000;

const BUG: DeskTicketInput = {
  type: 'bug',
  title: 'The export button does nothing',
  summary: 'Pressing export on the list changes nothing.',
  reproduction: '1. Open the list. 2. Press export.',
  expectedResult: 'A file is downloaded.',
  environments: ['dev', 'staging'],
  component: 'billing',
  severity: 'S3',
};

function kioskEvent(): Record<string, unknown> {
  return erroredSpanEvent({
    naturalKey: 'kiosk-1',
    rawDigest: 'd'.repeat(64),
    service: 'kiosk',
    operation: 'flow.kiosk-devices-list',
    errorCode: 'KIOSK-DEVICES-LIST_ERROR_FORBIDDEN',
  });
}

function ticketDeps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events };
}

function mutations(h: WatcherHarness) {
  return [h.fake, h.kiosk].flatMap((fake) =>
    fake.calls.filter((call) => call.method !== 'GET' && !call.path.endsWith('/access_tokens')),
  );
}

function reads(h: WatcherHarness) {
  return [h.fake, h.kiosk].flatMap((fake) =>
    fake.calls.filter((call) => call.method === 'GET' && !call.path.endsWith('/access_tokens')),
  );
}

async function fileDesk(h: WatcherHarness): Promise<string> {
  const created = await createDeskTicket(
    { ...ticketDeps(h), redact: h.redact, access: SYSTEM_ACCESS },
    BUG,
    SYSTEM_JOB_ACTOR,
  );
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

async function githubIdentities(h: WatcherHarness) {
  return h.db
    .select({
      key: tickets.key,
      repo: tickets.githubRepo,
      number: tickets.githubIssueNumber,
      url: tickets.githubIssueUrl,
    })
    .from(tickets)
    .orderBy(tickets.number);
}

describe('the desk writes nothing to GitHub issues', () => {
  test.concurrent(
    'an ingested error of the default repository, one of the mapped kiosk repository and a hand-filed ticket get no issue, in any tick',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([erroredSpanEvent(), kioskEvent()]);
        const desk = await fileDesk(h);
        const watcher = h.watcher({ repos: SHOP_AND_KIOSK_REPOS });

        await watcher.tick();
        h.clock.advance(TICK_MS);
        await watcher.tick();
        h.clock.advance(TICK_MS);
        await watcher.tick();

        expect(h.issueCreates()).toEqual([]);
        expect(h.kioskCreates()).toEqual([]);
        expect(mutations(h)).toEqual([]);
        expect(reads(h).filter((call) => call.path === '/search/issues')).toEqual([]);
        expect(await githubIdentities(h)).toEqual([
          { key: 'DESK-1', repo: null, number: null, url: null },
          { key: 'DESK-2', repo: null, number: null, url: null },
          { key: desk, repo: null, number: null, url: null },
        ]);
        expect(await h.db.select().from(issuePublications)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a new environment, a recurrence, a move and a reopen, a comment, a label and an assignee are desk changes only',
    async () => {
      await withWatcher(async (h) => {
        await h.addErrorSource('staging');
        const verified = await insertUser(h.auth, { login: 'carol', role: 'member', verified: true });
        const watcher = h.watcher();
        await h.ingest([erroredSpanEvent()]);
        await watcher.tick();

        await h.ingestInto('staging', [erroredSpanEvent({ naturalKey: 'staging-1', rawDigest: 'e'.repeat(64) })]);
        await h.ingest([erroredSpanEvent({ naturalKey: 'dev-2', rawDigest: 'f'.repeat(64) })]);
        await addComment(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            key: 'DESK-1',
            body: 'looking into it',
            kind: 'comment',
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        await updateFields(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            key: 'DESK-1',
            patch: { labels: ['hotfix', 'production'] },
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        const assigned = await setTicketAssignees(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            key: 'DESK-1',
            assignees: [verified],
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        await moveTicket(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            key: 'DESK-1',
            to: 'closed',
            force: true,
            comment: null,
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        await h.ingest([erroredSpanEvent({ naturalKey: 'dev-3', rawDigest: '1'.repeat(64) })]);
        h.clock.advance(TICK_MS);
        await watcher.tick();
        h.clock.advance(TICK_MS);
        await watcher.tick();

        expect(assigned.status).toBe('updated');
        expect(mutations(h)).toEqual([]);
        expect(reads(h).filter((call) => call.path.startsWith('/user/') || call.path.includes('/assignees'))).toEqual(
          [],
        );
        expect(await h.db.select().from(issuePublications)).toEqual([]);
        const [ticket] = await h.db.select().from(tickets).where(eq(tickets.key, 'DESK-1'));
        expect(ticket).toMatchObject({ githubRepo: null, githubIssueNumber: null, labels: ['hotfix', 'production'] });
      });
    },
  );
});
