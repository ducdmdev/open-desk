import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { sourceTokens } from '@desk/database/schemas/source-tokens.ts';
import { digestsEqual, hashToken, newSecret } from '@desk/domain/auth.ts';
import {
  collectorExpiry,
  collectorTokenView,
  issueCollectorTokenInTx,
  revokeCollectorTokenInTx,
  revokeCollectorTokens,
} from '@desk/domain/collector-tokens.ts';
import { ofVisibleSource, type ProjectAccess, visibleRecords } from '@desk/domain/project-access.ts';
import { MAX_SOURCE_TOKENS, openSource, type SenderProtocol, type SourceKind } from '@desk/domain/source-kinds.ts';
import type { DbExecutor, DeskTx } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { RandomUtility } from '@desk/utilities/random.ts';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { z } from 'zod';

export const SOURCE_TOKEN_PREFIX = 'dsp_';

const TOKEN_PATTERN = /^dsp_[A-Za-z0-9_-]{43}$/;
const DISPLAY_PREFIX_LENGTH = 8;
const LAST_USED_THROTTLE_MS = 60_000;

export const SourceTokenInputSchema = z.strictObject({
  expiresAt: z.iso.datetime({ offset: true }).nullish(),
  replaceUnused: z.boolean().nullish(),
});

export type SourceTokenView = {
  id: string;
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
};

export type IssuedSourceToken = SourceTokenView & { token: string };

type SourceTokenRow = typeof sourceTokens.$inferSelect;
type ReadDeps = { db: DbExecutor; clock: DateUtility; access: ProjectAccess };

export type SourceTokenDeps = ReadDeps & {
  ids: IdUtility;
  random: RandomUtility;
  sourceKinds: readonly SourceKind[];
};

function toView(clock: DateUtility, row: SourceTokenRow): SourceTokenView {
  const iso = (value: Date | null) => (value === null ? null : clock.fromDate(value).toString());
  return {
    id: row.id,
    prefix: row.prefix,
    createdAt: clock.fromDate(row.createdAt).toString(),
    expiresAt: iso(row.expiresAt),
    lastUsedAt: iso(row.lastUsedAt),
  };
}

function usableAt(now: Date) {
  return and(isNull(sourceTokens.revokedAt), or(isNull(sourceTokens.expiresAt), gt(sourceTokens.expiresAt, now)));
}

export async function listSourceTokens(
  deps: ReadDeps,
  errorSourceIds: readonly string[],
): Promise<Map<string, SourceTokenView[]>> {
  if (errorSourceIds.length === 0) return new Map();
  const rows = await deps.db
    .select()
    .from(sourceTokens)
    .where(
      and(
        inArray(sourceTokens.errorSourceId, [...errorSourceIds]),
        isNull(sourceTokens.revokedAt),
        isNull(sourceTokens.deletedAt),
        ofVisibleSource(deps.db, deps.access, sourceTokens.errorSourceId),
      ),
    )
    .orderBy(asc(sourceTokens.createdAt), asc(sourceTokens.id));
  const listed = new Map<string, SourceTokenView[]>();
  for (const row of rows) {
    listed.set(row.errorSourceId, [...(listed.get(row.errorSourceId) ?? []), toView(deps.clock, row)]);
  }
  return listed;
}

export type TokenHolder = 'source' | 'collector';

export function tokenHolderOf(kind: Pick<SourceKind, 'sourceTokens' | 'heartbeat'> | undefined): TokenHolder | null {
  if (kind?.sourceTokens === true) return 'source';
  return kind?.heartbeat === true ? 'collector' : null;
}

async function lockSource(tx: DeskTx, access: ProjectAccess, input: { project: string; key: string }) {
  const [found] = await tx
    .select({ id: errorSources.id, key: errorSources.key, kind: errorSources.kind })
    .from(errorSources)
    .innerJoin(projects, eq(projects.id, errorSources.projectId))
    .where(
      and(
        eq(errorSources.key, input.key),
        eq(projects.key, input.project),
        isNull(errorSources.deletedAt),
        visibleRecords(access),
      ),
    )
    .limit(1)
    .for('no key update', { of: errorSources });
  return found;
}

export type IssueSourceTokenResult =
  | { status: 'issued'; issued: IssuedSourceToken; protocol: SenderProtocol | null }
  | { status: 'not_found' }
  | { status: 'not_supported' }
  | { status: 'too_many' }
  | { status: 'invalid_expiry' }
  | { status: 'expiry_too_far' }
  | { status: 'collector_unavailable' };

type TokenRequest = { expiresAt: Date | null; replaceUnused: boolean; actor: string };

async function issueCollectorOfSource(
  tx: DeskTx,
  deps: SourceTokenDeps,
  source: { id: string; key: string },
  request: TokenRequest,
): Promise<IssueSourceTokenResult> {
  const expiry = collectorExpiry(deps.clock, request.expiresAt);
  if (expiry.status !== 'ok') return expiry;
  const issued = await issueCollectorTokenInTx(tx, deps, {
    errorSourceId: source.id,
    errorSourceKey: source.key,
    name: `collector ${source.key}`,
    expiresAt: expiry.expiresAt,
    replaceUnused: request.replaceUnused,
    actor: request.actor,
  });
  if (issued.status !== 'issued') return issued;
  return { status: 'issued', issued: { ...collectorTokenView(issued.row), token: issued.plaintext }, protocol: null };
}

async function issuePushToken(
  tx: DeskTx,
  deps: SourceTokenDeps,
  source: { id: string; protocol: SenderProtocol },
  request: TokenRequest,
): Promise<IssueSourceTokenResult> {
  const now = deps.clock.nowDate();
  const usable = await tx
    .select({ id: sourceTokens.id, lastUsedAt: sourceTokens.lastUsedAt })
    .from(sourceTokens)
    .where(and(eq(sourceTokens.errorSourceId, source.id), isNull(sourceTokens.deletedAt), usableAt(now)))
    .orderBy(asc(sourceTokens.createdAt), asc(sourceTokens.id));
  const replaced = request.replaceUnused ? usable.find((token) => token.lastUsedAt === null) : undefined;
  if (usable.length - (replaced === undefined ? 0 : 1) >= MAX_SOURCE_TOKENS) return { status: 'too_many' };
  if (replaced !== undefined) {
    const revoked = await tx
      .update(sourceTokens)
      .set({ revokedAt: now, updatedAt: now, updatedBy: request.actor })
      .where(and(eq(sourceTokens.id, replaced.id), isNull(sourceTokens.lastUsedAt)))
      .returning({ id: sourceTokens.id });
    if (revoked.length === 0 && usable.length >= MAX_SOURCE_TOKENS) return { status: 'too_many' };
  }
  const { plaintext, hash } = newSecret(deps.random, SOURCE_TOKEN_PREFIX);
  const [row] = await tx
    .insert(sourceTokens)
    .values({
      id: deps.ids.generate(),
      errorSourceId: source.id,
      tokenHash: hash,
      prefix: plaintext.slice(0, DISPLAY_PREFIX_LENGTH),
      expiresAt: request.expiresAt,
      createdAt: now,
      createdBy: request.actor,
    })
    .returning();
  if (row === undefined) throw new Error('source token insert returned no row');
  const issued = { ...toView(deps.clock, row), token: plaintext };
  return { status: 'issued', issued, protocol: source.protocol };
}

export async function issueSourceToken(
  deps: SourceTokenDeps,
  input: { project: string; key: string; expiresAt: string | null; replaceUnused?: boolean; actor: string },
): Promise<IssueSourceTokenResult> {
  const expiresAt = input.expiresAt === null ? null : deps.clock.toDate(deps.clock.parseIso(input.expiresAt));
  if (expiresAt !== null && expiresAt.getTime() <= deps.clock.nowMs()) return { status: 'invalid_expiry' };
  const request = { expiresAt, replaceUnused: input.replaceUnused === true, actor: input.actor };
  return deps.db.transaction(async (tx): Promise<IssueSourceTokenResult> => {
    const source = await lockSource(tx, deps.access, input);
    if (source === undefined) return { status: 'not_found' };
    const kind = deps.sourceKinds.find((candidate) => candidate.kind === source.kind);
    const holder = tokenHolderOf(kind);
    if (holder === 'collector') return issueCollectorOfSource(tx, deps, source, request);
    if (holder === null || kind === undefined) return { status: 'not_supported' };
    return issuePushToken(tx, deps, { id: source.id, protocol: kind.protocol }, request);
  });
}

export type RevokeSourceTokenResult = { status: 'revoked' } | { status: 'not_found' } | { status: 'token_not_found' };

export async function revokeSourceToken(
  deps: ReadDeps,
  input: { project: string; key: string; tokenId: string; actor: string },
): Promise<RevokeSourceTokenResult> {
  const now = deps.clock.nowDate();
  return deps.db.transaction(async (tx): Promise<RevokeSourceTokenResult> => {
    const source = await lockSource(tx, deps.access, input);
    if (source === undefined) return { status: 'not_found' };
    const rows = await tx
      .update(sourceTokens)
      .set({ revokedAt: now, updatedAt: now, updatedBy: input.actor })
      .where(
        and(
          eq(sourceTokens.id, input.tokenId),
          eq(sourceTokens.errorSourceId, source.id),
          isNull(sourceTokens.revokedAt),
          isNull(sourceTokens.deletedAt),
        ),
      )
      .returning({ id: sourceTokens.id });
    if (rows.length > 0) return { status: 'revoked' };
    const collectors = { errorSourceId: source.id, tokenId: input.tokenId, at: now, actor: input.actor };
    return (await revokeCollectorTokenInTx(tx, collectors)) ? { status: 'revoked' } : { status: 'token_not_found' };
  });
}

export async function revokeAllSourceTokens(
  db: DbExecutor,
  input: { errorSourceId: string; at: Date; actor: string },
): Promise<void> {
  await db
    .update(sourceTokens)
    .set({ revokedAt: input.at, updatedAt: input.at, updatedBy: input.actor })
    .where(and(eq(sourceTokens.errorSourceId, input.errorSourceId), isNull(sourceTokens.revokedAt)));
  await revokeCollectorTokens(db, input);
}

export type FoundSourceToken = {
  tokenId: string;
  errorSourceKey: string;
  projectId: string;
  protocol: SenderProtocol;
};

export async function findSourceToken(
  deps: { db: DbExecutor; clock: DateUtility; sourceKinds: readonly SourceKind[] },
  plaintext: string,
): Promise<FoundSourceToken | null> {
  if (!TOKEN_PATTERN.test(plaintext)) return null;
  const digest = hashToken(plaintext);
  const [found] = await deps.db
    .select({
      tokenId: sourceTokens.id,
      tokenHash: sourceTokens.tokenHash,
      errorSourceKey: errorSources.key,
      projectId: errorSources.projectId,
      kind: errorSources.kind,
    })
    .from(sourceTokens)
    .innerJoin(errorSources, eq(errorSources.id, sourceTokens.errorSourceId))
    .where(
      and(
        eq(sourceTokens.tokenHash, digest),
        isNull(sourceTokens.deletedAt),
        isNull(errorSources.deletedAt),
        usableAt(deps.clock.nowDate()),
      ),
    )
    .limit(1);
  if (found === undefined || !digestsEqual(found.tokenHash, digest)) return null;
  const kind = deps.sourceKinds.find((candidate) => candidate.kind === found.kind);
  if (kind?.sourceTokens !== true) return null;
  const { tokenId, errorSourceKey, projectId } = found;
  return { tokenId, errorSourceKey, projectId, protocol: kind.protocol };
}

export async function touchSourceToken(deps: { db: DbExecutor; clock: DateUtility }, tokenId: string): Promise<void> {
  const now = deps.clock.now();
  const throttle = deps.clock.toDate(now.subtract({ milliseconds: LAST_USED_THROTTLE_MS }));
  await deps.db
    .update(sourceTokens)
    .set({ lastUsedAt: deps.clock.toDate(now) })
    .where(
      and(eq(sourceTokens.id, tokenId), or(isNull(sourceTokens.lastUsedAt), lt(sourceTokens.lastUsedAt, throttle))),
    );
}

export async function usedSources(deps: ReadDeps, errorSourceIds: readonly string[]): Promise<Set<string>> {
  if (errorSourceIds.length === 0) return new Set();
  const rows = await deps.db
    .selectDistinct({ errorSourceId: sourceTokens.errorSourceId })
    .from(sourceTokens)
    .where(
      and(
        inArray(sourceTokens.errorSourceId, [...errorSourceIds]),
        isNotNull(sourceTokens.lastUsedAt),
        ofVisibleSource(deps.db, deps.access, sourceTokens.errorSourceId),
      ),
    );
  return new Set(rows.map((row) => row.errorSourceId));
}

export async function hasWorkingToken(deps: ReadDeps, errorSourceId: string): Promise<boolean> {
  const [found] = await deps.db
    .select({ id: sourceTokens.id })
    .from(sourceTokens)
    .where(
      and(
        eq(sourceTokens.errorSourceId, errorSourceId),
        isNull(sourceTokens.deletedAt),
        usableAt(deps.clock.nowDate()),
        ofVisibleSource(deps.db, deps.access, sourceTokens.errorSourceId),
      ),
    )
    .limit(1);
  return found !== undefined;
}

export async function originsOfTokenSources(deps: {
  db: DbExecutor;
  access: ProjectAccess;
  sourceKinds: readonly SourceKind[];
}): Promise<Set<string>> {
  const kinds = deps.sourceKinds.filter((kind) => kind.sourceTokens).map((kind) => kind.kind);
  const rows = await deps.db
    .select({ kind: errorSources.kind, settings: errorSources.settings })
    .from(errorSources)
    .where(
      and(
        inArray(errorSources.kind, kinds),
        eq(errorSources.enabled, true),
        isNull(errorSources.deletedAt),
        visibleRecords(deps.access),
      ),
    );
  return new Set(
    rows.flatMap((row) => {
      const opened = openSource(deps.sourceKinds, row);
      return opened.status === 'ok' ? [...opened.source.allowedOrigins] : [];
    }),
  );
}

export async function allowedOriginsOf(
  deps: { db: DbExecutor; access: ProjectAccess; sourceKinds: readonly SourceKind[] },
  errorSourceKey: string,
): Promise<readonly string[]> {
  const [row] = await deps.db
    .select({ kind: errorSources.kind, settings: errorSources.settings })
    .from(errorSources)
    .where(and(eq(errorSources.key, errorSourceKey), isNull(errorSources.deletedAt), visibleRecords(deps.access)))
    .limit(1);
  if (row === undefined) return [];
  const opened = openSource(deps.sourceKinds, row);
  return opened.status === 'ok' ? opened.source.allowedOrigins : [];
}
