import { projects } from '@desk/database/schemas/projects.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { moveMatchingTickets, previewMatchingMove } from '@desk/domain/project-move.ts';
import { createProject } from '@desk/domain/projects.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createIssueMirror } from '@desk/github/mirror.ts';
import { projectGithubRepos } from '@desk/github/repos.ts';
import { insertUser } from '@tests/foundation.ts';
import { appTransports, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';

const REPO = 'acme/shop';
const ISSUES = 120;

async function importedThenShared(h: WatcherHarness) {
  await h.db.update(projects).set({ repos: [REPO], privacy: 'standard' });
  const issues = Array.from({ length: ISSUES }, (_, index) =>
    h.fake.seedIssue({ title: `Issue ${index}`, body: 'b', labels: index % 2 === 0 ? ['kiosk'] : ['shop'] }),
  );
  const repos = projectGithubRepos(h.db, appTransports(h.fake, h.clock));
  const mirror = createIssueMirror({ db: h.db, clock: h.clock, ids: h.ids, redact: h.redact, log: h.log, repos });
  await mirror.pass();
  const events = createTicketEvents({ onListenerError: () => undefined });
  const deps = { db: h.db, clock: h.clock, ids: h.ids, events, access: SYSTEM_ACCESS };
  const created = await createProject(
    deps,
    { key: 'KIOSK', name: 'Kiosk', repos: [{ repo: REPO, issues: 'labelled' }], issueLabels: ['kiosk'] },
    SYSTEM_JOB_ACTOR,
  );
  if (created.status !== 'created') throw new Error(created.status);
  const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
  return { issues, mirror, deps, actor: { kind: 'user', userId, via: 'ui', canForce: true } as const };
}

async function byIssue(h: WatcherHarness) {
  const rows = await h.db
    .select({ number: tickets.githubIssueNumber, project: projects.key, title: tickets.title })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(eq(tickets.source, 'github'));
  return new Map(rows.map((row) => [row.number ?? 0, row]));
}

describe('a move while the import runs', () => {
  test.concurrent(
    'both end, a new issue goes where the rule says and no ticket is lost or moved twice',
    async ({ expect }) => {
      await withWatcher(async (h) => {
        const { issues, mirror, deps, actor } = await importedThenShared(h);
        const preview = await previewMatchingMove(deps, { project: 'KIOSK', includeFinished: false });
        if (preview.status !== 'ok') throw new Error(preview.status);
        expect(preview.preview.count).toBe(ISSUES / 2);
        h.clock.advance(60_000);
        const edited = issues.filter((_, index) => index % 2 === 0).slice(-10);
        for (const issue of edited) h.fake.humanUpdateIssue(issue.number, { title: `New ${issue.number}` });
        const added = h.fake.seedIssue({ title: 'late', body: 'b', labels: ['kiosk'] });

        const [moved] = await Promise.all([
          moveMatchingTickets(deps, {
            project: 'KIOSK',
            includeFinished: false,
            closeTickets: false,
            digest: preview.preview.digest,
            actor,
          }),
          mirror.pass(),
        ]);

        const held = await byIssue(h);
        expect(held.get(added.number)?.project).toBe('KIOSK');
        expect(held.size).toBe(ISSUES + 1);
        for (const issue of edited) expect(held.get(issue.number)?.title).toBe(`New ${issue.number}`);
        expect(['moved', 'preview_changed']).toContain(moved.status);
        const entries = await h.db.$count(ticketHistory, eq(ticketHistory.field, 'project'));
        const inKiosk = [...held.values()].filter((row) => row.project === 'KIOSK').length;
        const expected = moved.status === 'moved' ? moved.moved : 0;
        expect(entries).toBe(expected);
        expect(inKiosk).toBe(expected + 1);
        if (moved.status === 'moved') expect(moved.moved + moved.left.count).toBe(ISSUES / 2);
      });
    },
  );
});
