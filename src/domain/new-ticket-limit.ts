import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ofVisibleSource, type ProjectAccess } from '@desk/domain/project-access.ts';
import type { DbExecutor, DeskTx } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { and, count, eq, gt, inArray, min, sql } from 'drizzle-orm';

export const NEW_TICKETS_PER_HOUR = 60;
export const TOO_MANY_NEW_ERRORS = 'too_many_new_errors';

const WINDOW_MS = 60 * 60_000;

export class NewTicketLimitReached extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super(TOO_MANY_NEW_ERRORS);
    this.name = 'NewTicketLimitReached';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type LimitReadDeps = { db: DbExecutor; clock: DateUtility; access: ProjectAccess; newTicketsPerHour?: number };

async function openedLastHour(deps: LimitReadDeps, errorSourceIds: readonly string[]) {
  const since = deps.clock.toDate(deps.clock.now().subtract({ milliseconds: WINDOW_MS }));
  return deps.db
    .select({
      errorSourceId: fingerprints.ticketSourceId,
      opened: count(),
      oldest: min(fingerprints.ticketOpenedAt),
    })
    .from(fingerprints)
    .where(
      and(
        inArray(fingerprints.ticketSourceId, [...errorSourceIds]),
        gt(fingerprints.ticketOpenedAt, since),
        ofVisibleSource(deps.db, deps.access, fingerprints.ticketSourceId),
      ),
    )
    .groupBy(fingerprints.ticketSourceId);
}

export async function claimNewTicket(
  deps: Omit<LimitReadDeps, 'db'> & { tx: DeskTx },
  errorSourceId: string,
): Promise<void> {
  await deps.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`new-tickets:${errorSourceId}`}))`);
  const [recent] = await openedLastHour({ db: deps.tx, clock: deps.clock, access: deps.access }, [errorSourceId]);
  const limit = deps.newTicketsPerHour ?? NEW_TICKETS_PER_HOUR;
  if (recent === undefined || recent.opened < limit || recent.oldest === null) return;
  const waitMs = recent.oldest.getTime() + WINDOW_MS - deps.clock.nowMs();
  throw new NewTicketLimitReached(Math.max(1, Math.ceil(waitMs / 1000)));
}

export async function rememberNewTicket(
  deps: { tx: DeskTx; clock: DateUtility },
  input: { fingerprintId: string; errorSourceId: string },
): Promise<void> {
  await deps.tx
    .update(fingerprints)
    .set({ ticketSourceId: input.errorSourceId, ticketOpenedAt: deps.clock.nowDate() })
    .where(eq(fingerprints.id, input.fingerprintId));
}

export async function sourcesAtTheirLimit(
  deps: LimitReadDeps,
  errorSourceIds: readonly string[],
): Promise<Set<string>> {
  if (errorSourceIds.length === 0) return new Set();
  const rows = await openedLastHour(deps, errorSourceIds);
  const limit = deps.newTicketsPerHour ?? NEW_TICKETS_PER_HOUR;
  return new Set(rows.flatMap((row) => (row.errorSourceId !== null && row.opened >= limit ? [row.errorSourceId] : [])));
}

export function reportTicketLimit(
  deps: { clock: DateUtility; log?: LogUtility; limitNotices?: Map<string, number>; newTicketsPerHour?: number },
  errorSource: { id: string; key: string },
): void {
  const { log, limitNotices } = deps;
  if (log === undefined || limitNotices === undefined) return;
  const now = deps.clock.nowMs();
  const last = limitNotices.get(errorSource.id);
  if (last !== undefined && now - last < WINDOW_MS) return;
  limitNotices.set(errorSource.id, now);
  log.warn('desk error source reached its limit of new tickets; new kinds of error are not stored', {
    errorSourceKey: errorSource.key,
    code: TOO_MANY_NEW_ERRORS,
    limitPerHour: deps.newTicketsPerHour ?? NEW_TICKETS_PER_HOUR,
  });
}
