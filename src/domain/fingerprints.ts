import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import { actorLabel, buildTicketHistoryRow, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import { and, eq, isNull } from 'drizzle-orm';

export const FINGERPRINT_MUTED_FIELD = 'fingerprint_muted';

export type SetFingerprintMutedResult =
  | { status: 'updated' | 'unchanged'; ticketKey: string; fingerprintId: string; muted: boolean }
  | { status: 'not_found' }
  | { status: 'no_fingerprint' };

export async function setFingerprintMuted(
  deps: TicketDeps,
  input: { key: string; muted: boolean; actor: TicketActor },
): Promise<SetFingerprintMutedResult> {
  const { actor } = input;
  return deps.db.transaction(async (tx): Promise<SetFingerprintMutedResult> => {
    const [ticket] = await tx
      .select({ id: tickets.id, key: tickets.key, fingerprintId: tickets.fingerprintId })
      .from(tickets)
      .where(and(ticketKeyCondition(input.key), isNull(tickets.deletedAt), visibleTickets(deps.access)))
      .limit(1);
    if (ticket === undefined) return { status: 'not_found' };
    if (ticket.fingerprintId === null) return { status: 'no_fingerprint' };
    const [fingerprint] = await tx
      .select({ id: fingerprints.id, muted: fingerprints.muted })
      .from(fingerprints)
      .where(and(eq(fingerprints.id, ticket.fingerprintId), visibleRecords(deps.access, fingerprints)))
      .limit(1)
      .for('update');
    if (fingerprint === undefined) return { status: 'no_fingerprint' };
    const result = { ticketKey: ticket.key, fingerprintId: fingerprint.id, muted: input.muted };
    if (fingerprint.muted === input.muted) return { status: 'unchanged', ...result };
    const now = deps.clock.nowDate();
    await tx
      .update(fingerprints)
      .set({ muted: input.muted, updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(fingerprints.id, fingerprint.id));
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: ticket.id,
        actor,
        change: { field: FINGERPRINT_MUTED_FIELD, from: fingerprint.muted, to: input.muted },
        now,
      }),
    );
    return { status: 'updated', ...result };
  });
}
