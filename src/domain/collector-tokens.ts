import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { users } from '@desk/database/schemas/users.ts';
import {
  type AuthDeps,
  ensureCollectorUser,
  insertToken,
  MAX_TOKEN_TTL_DAYS,
  type TokenView,
} from '@desk/domain/auth.ts';
import { ofVisibleSource, type ProjectAccess, visibleRecords } from '@desk/domain/project-access.ts';
import { MAX_SOURCE_TOKENS } from '@desk/domain/source-kinds.ts';
import type { SourceTokenView } from '@desk/domain/source-tokens.ts';
import type { DbExecutor, DeskTx } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, asc, eq, gt, inArray, isNull } from 'drizzle-orm';

export const COLLECTOR_TOKEN_DAYS = MAX_TOKEN_TTL_DAYS;
export const COLLECTOR_TOKEN_DAYS_AT_MOST = MAX_TOKEN_TTL_DAYS + 1;

type ReadDeps = { db: DbExecutor; clock: DateUtility; access: ProjectAccess };

const ofSource = (errorSourceId: string) =>
  and(
    eq(apiTokens.errorSourceId, errorSourceId),
    isNull(apiTokens.oauthGrantId),
    isNull(apiTokens.revokedAt),
    isNull(apiTokens.deletedAt),
  );

export function collectorTokenView(row: TokenView): SourceTokenView {
  const { id, prefix, createdAt, expiresAt, lastUsedAt } = row;
  return { id, prefix, createdAt, expiresAt, lastUsedAt };
}

export async function listCollectorTokens(
  deps: ReadDeps,
  errorSourceIds: readonly string[],
): Promise<Map<string, SourceTokenView[]>> {
  if (errorSourceIds.length === 0) return new Map();
  const rows = await deps.db
    .select()
    .from(apiTokens)
    .where(
      and(
        inArray(apiTokens.errorSourceId, [...errorSourceIds]),
        isNull(apiTokens.oauthGrantId),
        isNull(apiTokens.revokedAt),
        isNull(apiTokens.deletedAt),
        ofVisibleSource(deps.db, deps.access, apiTokens.errorSourceId),
      ),
    )
    .orderBy(asc(apiTokens.createdAt), asc(apiTokens.id));
  const iso = (value: Date | null) => (value === null ? null : deps.clock.fromDate(value).toString());
  const listed = new Map<string, SourceTokenView[]>();
  for (const row of rows) {
    if (row.errorSourceId === null) continue;
    const view = {
      id: row.id,
      prefix: row.prefix,
      createdAt: deps.clock.fromDate(row.createdAt).toString(),
      expiresAt: iso(row.expiresAt),
      lastUsedAt: iso(row.lastUsedAt),
    };
    listed.set(row.errorSourceId, [...(listed.get(row.errorSourceId) ?? []), view]);
  }
  return listed;
}

export type NewCollectorToken = {
  errorSourceId: string;
  errorSourceKey: string;
  name: string;
  expiresAt: Date;
  replaceUnused: boolean;
  actor: string;
};

export type IssueCollectorTokenResult =
  | { status: 'issued'; plaintext: string; row: TokenView }
  | { status: 'collector_unavailable' }
  | { status: 'too_many' };

export async function issueCollectorTokenInTx(
  tx: DeskTx,
  deps: Pick<AuthDeps, 'clock' | 'ids' | 'random'> & { access: ProjectAccess },
  input: NewCollectorToken,
): Promise<IssueCollectorTokenResult> {
  const now = deps.clock.nowDate();
  const usable = await tx
    .select({ id: apiTokens.id, lastUsedAt: apiTokens.lastUsedAt })
    .from(apiTokens)
    .where(and(ofSource(input.errorSourceId), gt(apiTokens.expiresAt, now)))
    .orderBy(asc(apiTokens.createdAt), asc(apiTokens.id));
  const replaced = input.replaceUnused ? usable.find((token) => token.lastUsedAt === null) : undefined;
  if (usable.length - (replaced === undefined ? 0 : 1) >= MAX_SOURCE_TOKENS) return { status: 'too_many' };
  const collector = await ensureCollectorUser(
    { db: tx, clock: deps.clock, ids: deps.ids, access: deps.access },
    { errorSourceKey: input.errorSourceKey, actor: input.actor },
  );
  if (collector.status !== 'ok') return { status: 'collector_unavailable' };
  if (replaced !== undefined) {
    const revoked = await tx
      .update(apiTokens)
      .set({ revokedAt: now, updatedAt: now, updatedBy: input.actor })
      .where(and(eq(apiTokens.id, replaced.id), isNull(apiTokens.lastUsedAt)))
      .returning({ id: apiTokens.id });
    if (revoked.length === 0 && usable.length >= MAX_SOURCE_TOKENS) return { status: 'too_many' };
  }
  const issued = await insertToken(tx, deps, {
    userId: collector.userId,
    name: input.name,
    scope: 'collector',
    errorSourceId: input.errorSourceId,
    createdAt: now,
    expiresAt: input.expiresAt,
    actor: input.actor,
  });
  return { status: 'issued', ...issued };
}

export async function issueCollectorTokenOfKey(
  deps: AuthDeps & { access: ProjectAccess },
  input: { errorSourceKey: string; name: string; ttlDays: number; actor: string },
): Promise<IssueCollectorTokenResult | { status: 'error_source_not_found' }> {
  return deps.db.transaction(async (tx) => {
    const [source] = await tx
      .select({ id: errorSources.id, key: errorSources.key })
      .from(errorSources)
      .where(
        and(eq(errorSources.key, input.errorSourceKey), isNull(errorSources.deletedAt), visibleRecords(deps.access)),
      )
      .limit(1)
      .for('no key update');
    if (source === undefined) return { status: 'error_source_not_found' as const };
    const expiresAt = deps.clock.toDate(deps.clock.now().add({ hours: 24 * input.ttlDays }));
    return issueCollectorTokenInTx(tx, deps, {
      errorSourceId: source.id,
      errorSourceKey: source.key,
      name: input.name,
      expiresAt,
      replaceUnused: false,
      actor: input.actor,
    });
  });
}

export function collectorExpiry(
  clock: DateUtility,
  expiresAt: Date | null,
): { status: 'ok'; expiresAt: Date } | { status: 'expiry_too_far' } {
  const now = clock.now();
  const inDays = (days: number) => clock.toDate(now.add({ hours: 24 * days }));
  if (expiresAt === null) return { status: 'ok', expiresAt: inDays(COLLECTOR_TOKEN_DAYS) };
  if (expiresAt > inDays(COLLECTOR_TOKEN_DAYS_AT_MOST)) return { status: 'expiry_too_far' };
  return { status: 'ok', expiresAt };
}

export async function revokeCollectorTokenInTx(
  tx: DeskTx,
  input: { errorSourceId: string; tokenId: string; at: Date; actor: string },
): Promise<boolean> {
  const rows = await tx
    .update(apiTokens)
    .set({ revokedAt: input.at, updatedAt: input.at, updatedBy: input.actor })
    .where(and(eq(apiTokens.id, input.tokenId), ofSource(input.errorSourceId)))
    .returning({ id: apiTokens.id });
  return rows.length > 0;
}

export async function revokeCollectorTokens(
  db: DbExecutor,
  input: { errorSourceId: string; at: Date; actor: string },
): Promise<void> {
  await db
    .update(apiTokens)
    .set({ revokedAt: input.at, updatedAt: input.at, updatedBy: input.actor })
    .where(ofSource(input.errorSourceId));
}

export async function hasWorkingCollectorToken(deps: ReadDeps, errorSourceId: string): Promise<boolean> {
  const [found] = await deps.db
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(
      and(
        ofSource(errorSourceId),
        gt(apiTokens.expiresAt, deps.clock.nowDate()),
        eq(users.role, 'collector'),
        eq(users.disabled, false),
        isNull(users.deletedAt),
        ofVisibleSource(deps.db, deps.access, apiTokens.errorSourceId),
      ),
    )
    .limit(1);
  return found !== undefined;
}
