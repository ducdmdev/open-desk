import type { DeskDb } from '@desk/database/schema.ts';
import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { eq } from 'drizzle-orm';

const DEFAULT_REPO = 'acme/shop';

export type HeldIssueInput = {
  key: string;
  number: number;
  repo?: string;
  labels?: readonly string[];
  synced?: { lastPulledAt: Date; etag: string | null };
};

export type HeldIssue = { ticketId: string; publicationId: string; repo: string; number: number };

export async function holdIssue(
  h: { db: DeskDb; clock: DateUtility; ids: IdUtility },
  input: HeldIssueInput,
): Promise<HeldIssue> {
  const repo = input.repo ?? DEFAULT_REPO;
  const now = h.clock.nowDate();
  const [ticket] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, input.key));
  if (ticket === undefined) throw new Error(`no ticket ${input.key}`);
  const url = `https://github.com/${repo}/issues/${input.number}`;
  const nodeId =
    repo.toLowerCase() === DEFAULT_REPO ? `I_fake_${input.number}` : `I_fake_${repo.replace('/', '_')}_${input.number}`;
  await h.db
    .update(tickets)
    .set({
      githubRepo: repo,
      githubIssueNumber: input.number,
      githubIssueUrl: url,
      githubLabels: [...(input.labels ?? [])],
      githubUpdatedAt: now,
    })
    .where(eq(tickets.id, ticket.id));
  const publicationId = h.ids.generate();
  await h.db.insert(issuePublications).values({
    id: publicationId,
    ticketId: ticket.id,
    repo,
    issueNumber: input.number,
    issueNodeId: nodeId,
    createdAt: now,
    createdBy: 'system',
  });
  if (input.synced !== undefined) {
    await h.db.insert(githubSyncState).values({
      id: h.ids.generate(),
      ticketId: ticket.id,
      issueNodeId: nodeId,
      lastPulledAt: input.synced.lastPulledAt,
      etag: input.synced.etag,
      lastSeenIssueState: 'open',
      createdAt: now,
      createdBy: 'system',
    });
  }
  return { ticketId: ticket.id, publicationId, repo, number: input.number };
}
