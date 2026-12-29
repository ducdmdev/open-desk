import type { DeskDb } from '@desk/database/schema.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type TriageRunStatus, type TriageTrigger, triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { type WorkflowCategory, workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type ProjectAccess, visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import { TICKET_KEY_PATTERN, ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, desc, eq, isNull } from 'drizzle-orm';

const MAX_RUNS_LISTED = 50;

export const BUDGET_EXHAUSTED = 'budget_exhausted' as const;

export type TriageBlock = 'not_an_error_ticket' | 'ticket_grouped' | 'ticket_closed' | 'no_occurrences';

export type TriageTicketRef = {
  id: string;
  key: string;
  project: string;
  projectId: string;
  source: typeof tickets.$inferSelect.source;
  fingerprintId: string | null;
  service: string | null;
  triageModel: string | null;
  block: TriageBlock | null;
};

export type TriageRunView = {
  id: string;
  trigger: TriageTrigger;
  status: TriageRunStatus;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  toolCalls: number;
  durationMs: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

export async function findTriageTicket(
  db: DeskDb,
  access: ProjectAccess,
  key: string,
): Promise<TriageTicketRef | null> {
  if (!TICKET_KEY_PATTERN.test(key)) return null;
  const [row] = await db
    .select({
      id: tickets.id,
      key: tickets.key,
      project: projects.key,
      projectId: tickets.projectId,
      source: tickets.source,
      fingerprintId: tickets.fingerprintId,
      triageModel: tickets.triageModel,
      canonicalTicketId: tickets.canonicalTicketId,
      category: workflowStatuses.category,
      keyParts: fingerprints.keyParts,
      occurrences: fingerprints.count,
    })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(fingerprints, and(eq(fingerprints.id, tickets.fingerprintId), visibleRecords(access, fingerprints)))
    .where(and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(access)))
    .limit(1);
  if (row === undefined) return null;
  return {
    id: row.id,
    key: row.key,
    project: row.project,
    projectId: row.projectId,
    source: row.source,
    fingerprintId: row.fingerprintId,
    service: row.keyParts?.service ?? null,
    triageModel: row.triageModel,
    block: blockOf(row),
  };
}

function blockOf(row: {
  source: typeof tickets.$inferSelect.source;
  canonicalTicketId: string | null;
  category: WorkflowCategory;
  occurrences: number | null;
}): TriageBlock | null {
  if (row.source !== 'error') return 'not_an_error_ticket';
  if (row.canonicalTicketId !== null) return 'ticket_grouped';
  if (row.category === 'done') return 'ticket_closed';
  return row.occurrences === 0 ? 'no_occurrences' : null;
}

export async function listTriageRuns(
  deps: { db: DeskDb; clock: DateUtility; access: ProjectAccess },
  key: string,
): Promise<TriageRunView[] | null> {
  const ticket = await findTriageTicket(deps.db, deps.access, key);
  if (ticket === null) return null;
  const rows = await deps.db
    .select()
    .from(triageRuns)
    .where(and(eq(triageRuns.ticketId, ticket.id), isNull(triageRuns.deletedAt)))
    .orderBy(desc(triageRuns.startedAt))
    .limit(MAX_RUNS_LISTED);
  const iso = (value: Date): string => deps.clock.fromDate(value).toString();
  return rows.map((row) => ({
    id: row.id,
    trigger: row.trigger,
    status: row.status,
    model: row.model,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    costUsd: row.costUsd,
    toolCalls: row.toolCalls,
    durationMs: row.durationMs,
    error: row.error,
    startedAt: iso(row.startedAt),
    finishedAt: row.finishedAt === null ? null : iso(row.finishedAt),
  }));
}
