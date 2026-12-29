import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { sameList } from '@desk/domain/github-labels.ts';
import { inRepos } from '@desk/domain/repo-queries.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { type ExternalProseKind, sanitizeExternalProse } from '@desk/utilities/external-prose.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { ProfileRules } from '@desk/utilities/redact.ts';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';

export const MAX_FAILING_CHECKS = 10;

const QUIET_LOG: LogUtility = { info: () => undefined, warn: () => undefined, error: () => undefined };

function kept(rules: ProfileRules, kind: ExternalProseKind, value: string): string | null {
  const cleaned = sanitizeExternalProse({ redact: rules, log: QUIET_LOG }, kind, value);
  return cleaned.status === 'ok' ? cleaned.text : null;
}

export function keptPullTitle(rules: ProfileRules, title: string): string | null {
  return kept(rules, 'pull_title', title);
}

export function keptCheckNames(rules: ProfileRules, names: readonly string[]): string[] {
  const cleaned = names.flatMap((name) => kept(rules, 'check_name', name) ?? []);
  return [...new Set(cleaned)].slice(0, MAX_FAILING_CHECKS);
}

export function sentText(rules: ProfileRules, text: string): string {
  const once = rules.redactText(text);
  return once === text ? once : rules.redactText(once);
}

async function cleanPulls(db: DbExecutor, rules: ProfileRules, where: SQL): Promise<void> {
  const rows = await db
    .select({ id: pullEvidence.id, title: pullEvidence.title, failingChecks: pullEvidence.failingChecks })
    .from(pullEvidence)
    .where(and(where, isNull(pullEvidence.deletedAt)));
  for (const row of rows) {
    const title = row.title === null ? null : keptPullTitle(rules, row.title);
    const failingChecks = keptCheckNames(rules, row.failingChecks);
    if (title === row.title && sameList(failingChecks, row.failingChecks)) continue;
    await db.update(pullEvidence).set({ title, failingChecks }).where(eq(pullEvidence.id, row.id));
  }
}

export async function cleanPullsOfRepo(db: DbExecutor, repo: string, rules: ProfileRules): Promise<void> {
  await cleanPulls(db, rules, inRepos(pullEvidence.repo, [repo]));
}

export async function cleanPullsOfTickets(
  db: DbExecutor,
  ticketIds: readonly string[],
  rules: ProfileRules,
): Promise<void> {
  if (ticketIds.length === 0) return;
  const linked = db
    .select({ url: sql<string>`lower(${ticketLinks.url})` })
    .from(ticketLinks)
    .where(
      and(eq(ticketLinks.kind, 'pr'), inArray(ticketLinks.ticketId, [...ticketIds]), isNull(ticketLinks.deletedAt)),
    );
  await cleanPulls(db, rules, inArray(sql<string>`lower(${pullEvidence.url})`, linked));
}
