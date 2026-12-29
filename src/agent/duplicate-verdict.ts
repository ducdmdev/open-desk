import type { TriageConfidence } from '@desk/database/schemas/tickets.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import {
  type AttachResult,
  attachTicket,
  type CanonicalDeps,
  ungroupedByPerson,
} from '@desk/domain/canonical-tickets.ts';
import type { TicketActor } from '@desk/domain/ticket-context.ts';
import { canonicalTicketKey, ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import { and, eq, isNull } from 'drizzle-orm';

export const AGENT_DUPLICATE_REASON = 'agent_duplicate';
export const NOT_A_KEY = 'not_a_ticket_key';

export type DuplicateOutcome =
  | 'attached'
  | 'low_confidence'
  | 'not_returned'
  | 'self'
  | 'canonical_not_found'
  | 'not_an_error_ticket'
  | 'canonical_not_an_error_ticket'
  | 'canonical_closed'
  | 'cycle'
  | 'different_project'
  | 'already_attached'
  | 'ungrouped_by_person'
  | 'ticket_not_found';

export type DuplicateRecord = { claimed: string; outcome: DuplicateOutcome; attachedTo: string | null };

export type DuplicateVerdictInput = {
  ticketId: string;
  ticketKey: string;
  claimed: string | null | undefined;
  confidence: TriageConfidence;
  returnedKeys: ReadonlySet<string>;
  actor: TicketActor;
};

type Candidate = { id: string; key: string; closed: boolean };

async function findCandidate(db: CanonicalDeps['db'], where: ReturnType<typeof eq>): Promise<Candidate | null> {
  const [row] = await db
    .select({ id: tickets.id, key: tickets.key, category: workflowStatuses.category })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(and(where, isNull(tickets.deletedAt)))
    .limit(1);
  return row === undefined ? null : { id: row.id, key: row.key, closed: row.category === 'done' };
}

function refused(claimed: string, outcome: DuplicateOutcome): DuplicateRecord {
  return { claimed, outcome, attachedTo: null };
}

function fromAttach(claimed: string, result: Exclude<AttachResult, { status: 'canonical_attached' }>): DuplicateRecord {
  switch (result.status) {
    case 'attached':
    case 'unchanged':
      return { claimed, outcome: 'attached', attachedTo: result.canonicalKey };
    case 'self':
      return refused(claimed, 'self');
    case 'cycle':
      return refused(claimed, 'cycle');
    case 'different_project':
      return refused(claimed, 'different_project');
    case 'already_attached':
      return refused(claimed, 'already_attached');
    case 'not_found':
      return refused(claimed, 'ticket_not_found');
    case 'canonical_not_found':
      return refused(claimed, 'canonical_not_found');
    case 'not_an_error_ticket':
      return refused(claimed, 'not_an_error_ticket');
    case 'canonical_not_an_error_ticket':
      return refused(claimed, 'canonical_not_an_error_ticket');
    default:
      return result satisfies never;
  }
}

async function toldApart(
  db: CanonicalDeps['db'],
  input: Pick<DuplicateVerdictInput, 'ticketId' | 'ticketKey'>,
  otherId: string,
): Promise<boolean> {
  if ((await ungroupedByPerson(db, input.ticketId)) !== null) return true;
  return (await ungroupedByPerson(db, otherId))?.from === input.ticketKey;
}

export async function applyDuplicateVerdict(
  deps: CanonicalDeps,
  input: DuplicateVerdictInput,
): Promise<DuplicateRecord | null> {
  const raw = input.claimed?.trim() ?? '';
  if (raw === '') return null;
  const claimed = canonicalTicketKey(raw);
  if (claimed === null) return refused(NOT_A_KEY, 'not_returned');
  if (input.confidence === 'low') return refused(claimed, 'low_confidence');
  if (claimed === canonicalTicketKey(input.ticketKey)) return refused(claimed, 'self');
  if (![...input.returnedKeys].some((returned) => canonicalTicketKey(returned) === claimed)) {
    return refused(claimed, 'not_returned');
  }
  const candidate = await findCandidate(deps.db, ticketKeyCondition(claimed));
  if (candidate === null) return refused(claimed, 'canonical_not_found');
  if (candidate.closed) return refused(claimed, 'canonical_closed');
  const attach = (canonicalTicketId: string) =>
    attachTicket(deps, {
      ticketId: input.ticketId,
      canonicalTicketId,
      reason: AGENT_DUPLICATE_REASON,
      actor: input.actor,
    });
  if (await toldApart(deps.db, input, candidate.id)) return refused(claimed, 'ungrouped_by_person');
  const first = await attach(candidate.id);
  if (first.status !== 'canonical_attached') return fromAttach(claimed, first);
  const root = await findCandidate(deps.db, eq(tickets.id, first.rootTicketId));
  if (root === null) return refused(claimed, 'canonical_not_found');
  if (root.closed) return refused(claimed, 'canonical_closed');
  if (await toldApart(deps.db, input, root.id)) return refused(claimed, 'ungrouped_by_person');
  const second = await attach(root.id);
  if (second.status === 'canonical_attached') return refused(claimed, 'cycle');
  return fromAttach(claimed, second);
}
