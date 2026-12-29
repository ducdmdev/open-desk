import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { type TicketEvidence, tickets } from '@desk/database/schemas/tickets.ts';
import { visibleTickets } from '@desk/domain/project-access.ts';
import { sentText } from '@desk/domain/pull-text.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { headlineOf } from '@desk/domain/ticket-headline.ts';
import { loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import { allowErrorCode, allowValue } from '@desk/utilities/allowlist-formats.ts';
import { redactRules } from '@desk/utilities/redact.ts';
import { and, eq, inArray } from 'drizzle-orm';

type NameDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

export type NameForms = 'as_pages' | 'fixed';

function inFixedForms(evidence: TicketEvidence | null, service: string | null): TicketEvidence | null {
  if (evidence === null) return null;
  return {
    ...evidence,
    exceptionType: allowValue('exceptionType', evidence.exceptionType),
    errorCode: allowErrorCode(service, evidence.errorCode),
  };
}

export async function loadHeadlines(
  deps: NameDeps,
  keys: readonly string[],
  forms: NameForms,
): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const rows = await deps.db
    .select({
      id: tickets.id,
      key: tickets.key,
      title: tickets.title,
      source: tickets.source,
      evidence: tickets.evidence,
      privacy: projects.privacy,
      keyParts: fingerprints.keyParts,
    })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .leftJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(and(inArray(tickets.key, [...new Set(keys)]), visibleTickets(deps.access)));
  const facts = await loadTitleFacts(deps, rows);
  return new Map(
    rows.flatMap((row) => {
      const found = facts.get(row.id);
      if (found === undefined) return [];
      const rules = redactRules.forProfile(row.privacy);
      const narrowed = forms === 'fixed' && !rules.namesAsStored;
      const evidence = narrowed ? inFixedForms(row.evidence, row.keyParts?.service ?? null) : row.evidence;
      const headline = narrowed ? headlineOf({ ...row, evidence, titleBy: found.titleBy }) : found.headline;
      if (found.titleBy === 'desk' && headline === row.title) return [];
      return [[row.key, narrowed ? sentText(rules, headline) : headline] as const];
    }),
  );
}
