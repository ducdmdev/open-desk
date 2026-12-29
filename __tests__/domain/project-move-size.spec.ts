import { projects } from '@desk/database/schemas/projects.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { updateProject } from '@desk/domain/projects.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { moveTicket, searchTickets } from '@desk/domain/tickets.ts';
import { adminActor } from '@tests/fixtures/move-world.ts';
import { addBareKioskOfShop, move, orderOf, previewFor } from '@tests/fixtures/project-move.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { RELEASE_REPO, type ReleaseHarness, shaOf, withRelease } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';

const TOTAL = 2_000;
const MERGED = 200;
const CHUNK = 500;

type Probe = { name: string; done: number; duringMove: number; slowestMs: number };

async function statusIdOf(h: ReleaseHarness, role: 'fix_merged' | null): Promise<string> {
  const [status] = await h.db
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(role === null ? eq(workflowStatuses.isInitial, true) : eq(workflowStatuses.lifecycleRole, role));
  if (status === undefined) throw new Error(`no status for ${role}`);
  return status.id;
}

async function imported(h: ReleaseHarness): Promise<void> {
  const [desk] = await h.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'DESK'));
  if (desk === undefined) throw new Error('no project DESK');
  const backlog = await statusIdOf(h, null);
  const merged = await statusIdOf(h, 'fix_merged');
  const now = h.clock.nowDate();
  const rows = Array.from({ length: TOTAL }, (_, index) => ({
    id: h.auth.ids.generate(),
    number: index + 1,
    key: `DESK-${index + 1}`,
    title: `Issue ${index + 1} of Herr Mustermann born 1984-03-12`,
    statusId: index < MERGED ? merged : backlog,
    statusSince: now,
    source: 'github' as const,
    githubRepo: RELEASE_REPO,
    githubIssueNumber: index + 1,
    githubIssueUrl: `https://github.com/${RELEASE_REPO}/issues/${index + 1}`,
    githubLabels: ['kiosk'],
    projectId: desk.id,
    createdAt: now,
    createdBy: 'system',
  }));
  for (let at = 0; at < rows.length; at += CHUNK) await h.db.insert(tickets).values(rows.slice(at, at + CHUNK));
  await h.db.insert(ticketFixes).values(
    rows.slice(0, MERGED).map((ticket) => ({
      id: h.auth.ids.generate(),
      ticketId: ticket.id,
      repo: RELEASE_REPO,
      prNumber: TOTAL + ticket.number,
      mergeSha: shaOf(TOTAL + ticket.number),
      mergedAt: now,
      source: 'close_commit' as const,
      createdAt: now,
      createdBy: 'system',
    })),
  );
  await h.db
    .update(projects)
    .set({ nextNumber: TOTAL + 1 })
    .where(eq(projects.id, desk.id));
}

async function probe(name: string, running: () => boolean, work: (round: number) => Promise<void>): Promise<Probe> {
  const seen: Probe = { name, done: 0, duringMove: 0, slowestMs: 0 };
  while (running()) {
    const started = performance.now();
    await work(seen.done);
    seen.slowestMs = Math.max(seen.slowestMs, Math.round(performance.now() - started));
    seen.done += 1;
    if (running()) seen.duringMove += 1;
  }
  return seen;
}

describe('the size of a move', () => {
  test.concurrent(
    '2,000 tickets move in one go while errors, the board and a settings save go on',
    { timeout: 180_000 },
    async ({ expect }) => {
      await withRelease(async (h) => {
        await h.configure();
        await addBareKioskOfShop(h);
        await insertProjects(h.ticketDeps, [{ key: 'BARE', name: 'bare', isDefault: false, repos: [] }]);
        await h.db.update(projects).set({ privacy: 'standard' }).where(eq(projects.key, 'DESK'));
        await h.db.update(projects).set({ privacy: 'healthcare-de' }).where(eq(projects.key, 'KIOSK'));
        await h.addErrorSource('staging', { environmentTag: 'development', environment: 'staging' });
        const actor = await adminActor(h);
        await imported(h);
        const other = await h.ticket({ status: 'backlog' });

        const previewStarted = performance.now();
        const preview = await previewFor(h);
        const previewMs = Math.round(performance.now() - previewStarted);
        expect(preview).toMatchObject({ count: TOTAL, stricter: true, closes: { count: MERGED } });

        let open = true;
        const running = () => open;
        const started = performance.now();
        const moving = move(h, orderOf(preview, actor, { closeTickets: true })).finally(() => {
          open = false;
        });
        const [result, ...probes] = await Promise.all([
          moving,
          probe('error report', running, async (round) => {
            await h.occurrence('staging', '2026-11-25T07:59:00Z', `during-${round}`);
          }),
          probe('board read', running, async () => {
            await searchTickets(h.ticketDeps, { sort: 'updated', direction: 'desc', limit: 50, offset: 0 });
          }),
          probe('board move of another ticket', running, async (round) => {
            const to = round % 2 === 0 ? 'planned' : 'backlog';
            await moveTicket(h.ticketDeps, { key: other.key, to, force: true, comment: null, actor });
          }),
          probe('board move of a ticket being moved', running, async (round) => {
            const key = `DESK-${TOTAL - round}`;
            await moveTicket(h.ticketDeps, { key, to: 'planned', force: true, comment: null, actor });
          }),
          probe('settings save', running, async (round) => {
            const [bare] = await h.db.select().from(projects).where(eq(projects.key, 'BARE'));
            const saved = await updateProject(
              { ...h.ticketDeps, log: undefined },
              { key: 'BARE', revision: bare?.revision ?? 0, name: `bare ${round}` },
              SYSTEM_JOB_ACTOR,
            );
            if (saved.status !== 'updated') throw new Error(saved.status);
          }),
        ]);
        const moveMs = Math.round(performance.now() - started);
        process.stdout.write(`move size: ${JSON.stringify({ previewMs, moveMs, result, probes })}\n`);

        expect(result).toMatchObject({ status: 'moved', moved: TOTAL, closed: MERGED, left: { count: 0 } });
        for (const seen of probes) expect(seen.duringMove, seen.name).toBeGreaterThan(1);
      });
    },
  );
});
