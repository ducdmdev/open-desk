import { createHash } from 'node:crypto';
import { type ReleaseTrackingOutcome, releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import {
  type ReleaseTracking,
  type TicketSource,
  type TicketType,
  ticketSourceEnum,
  tickets,
} from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { type RepoVisibility, repoVisibility } from '@desk/domain/projects.ts';
import { sameRepo } from '@desk/domain/repo-routing.ts';
import type { DbExecutor, DeskTx, TicketDeps } from '@desk/domain/ticket-context.ts';
import { ticketKeyOrder } from '@desk/domain/ticket-key.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';

export const RELEASE_TRACKING_HISTORY_FIELD = 'releaseTracking';

const RULES_LOCK = 'desk.release-tracking';

export async function lockRulesShared(tx: DeskTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${RULES_LOCK}))`);
}

export async function lockRulesExclusive(tx: DeskTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${RULES_LOCK}))`);
}

export type TrackingRule = {
  position: number;
  outcome: ReleaseTrackingOutcome;
  labels: string[];
  sources: TicketSource[];
  types: TicketType[];
  repos: string[];
  note: string | null;
};

export type TrackingRuleView = TrackingRule & { id: string };

export type TrackingSubject = {
  releaseTracking: ReleaseTracking;
  labels: readonly string[];
  githubLabels: readonly string[];
  source: TicketSource;
  type: TicketType | null;
  githubRepo: string | null;
};

export type TrackingVerdict =
  | { tracked: boolean; by: 'override' }
  | { tracked: boolean; by: 'rule'; position: number; summary: string; note: string | null }
  | { tracked: true; by: 'default' };

export type TrackingTicket = TrackingSubject & { id: string };

export function subjectOf(ticket: TrackingSubject): TrackingSubject {
  return {
    releaseTracking: ticket.releaseTracking,
    labels: ticket.labels,
    githubLabels: ticket.githubLabels,
    source: ticket.source,
    type: ticket.type,
    githubRepo: ticket.githubRepo,
  };
}

function byPosition(left: TrackingRule, right: TrackingRule): number {
  return left.position - right.position;
}

function ruleMatches(rule: TrackingRule, subject: TrackingSubject): boolean {
  if (rule.labels.length > 0) {
    const spelled = (label: string) => oneSpaced(label).toLowerCase();
    const held = new Set([...subject.labels, ...subject.githubLabels].map(spelled));
    if (!rule.labels.some((label) => held.has(spelled(label)))) return false;
  }
  if (rule.sources.length > 0 && !rule.sources.includes(subject.source)) return false;
  if (rule.types.length > 0 && (subject.type === null || !rule.types.includes(subject.type))) return false;
  if (rule.repos.length > 0) {
    const repo = subject.githubRepo?.toLowerCase();
    if (repo === undefined || !rule.repos.some((candidate) => candidate.toLowerCase() === repo)) return false;
  }
  return true;
}

export function ruleSummary(rule: TrackingRule): string {
  const parts = [
    rule.labels.length === 0 ? null : `label ${rule.labels.join(' or ')}`,
    rule.sources.length === 0 ? null : `source ${rule.sources.join(' or ')}`,
    rule.types.length === 0 ? null : `type ${rule.types.join(' or ')}`,
    rule.repos.length === 0 ? null : `repo ${rule.repos.join(' or ')}`,
  ].flatMap((part) => (part === null ? [] : [part]));
  return parts.length === 0 ? 'every ticket' : parts.join(', ');
}

const TYPE_WORDS: Record<TicketType, string> = { bug: 'bugs', feature: 'features', task: 'tasks' };

const SOURCE_WORDS: Record<TicketSource, string> = { error: 'from errors', github: 'from GitHub', desk: 'filed here' };

function joined(values: readonly string[], word: 'and' | 'or'): string {
  if (values.length < 2) return values.join('');
  return `${values.slice(0, -1).join(', ')} ${word} ${values.at(-1)}`;
}

export function ruleInWords(rule: TrackingRule): string {
  const sources = rule.sources.length === ticketSourceEnum.enumValues.length ? [] : rule.sources;
  if ([rule.labels, sources, rule.types, rule.repos].every((values) => values.length === 0)) {
    return rule.position === 1 ? 'no ticket is followed' : 'no other ticket is followed';
  }
  const tickets = [
    rule.types.length === 0
      ? 'tickets'
      : joined(
          rule.types.map((type) => TYPE_WORDS[type]),
          'and',
        ),
    sources.length === 0
      ? null
      : joined(
          sources.map((source) => SOURCE_WORDS[source]),
          'or',
        ),
    rule.labels.length === 0 ? null : `with the label ${joined(rule.labels, 'or')}`,
    rule.repos.length === 0 ? null : `in ${joined(rule.repos, 'or')}`,
  ];
  return `${tickets.filter((word) => word !== null).join(' ')} are not followed`;
}

export function releaseTrackingOf(subject: TrackingSubject, rules: readonly TrackingRule[]): TrackingVerdict {
  switch (subject.releaseTracking) {
    case 'tracked':
      return { tracked: true, by: 'override' };
    case 'untracked':
      return { tracked: false, by: 'override' };
    case 'auto': {
      const matched = [...rules].sort(byPosition).find((rule) => ruleMatches(rule, subject));
      if (matched === undefined) return { tracked: true, by: 'default' };
      return {
        tracked: matched.outcome === 'tracked',
        by: 'rule',
        position: matched.position,
        summary: ruleSummary(matched),
        note: matched.note,
      };
    }
    default:
      return subject.releaseTracking satisfies never;
  }
}

function lowerList(values: readonly string[]): SQL {
  return sql.join(
    values.map((value) => sql`${value.toLowerCase()}`),
    sql`, `,
  );
}

function ruleMatchSql(rule: TrackingRule): SQL {
  const conditions: SQL[] = [];
  if (rule.labels.length > 0) {
    conditions.push(
      sql`exists (select 1 from unnest(${tickets.labels} || ${tickets.githubLabels}) as entry(value) where lower(entry.value) in (${lowerList(rule.labels)}))`,
    );
  }
  if (rule.sources.length > 0) conditions.push(inArray(tickets.source, [...rule.sources]));
  if (rule.types.length > 0) conditions.push(inArray(tickets.type, [...rule.types]));
  if (rule.repos.length > 0) conditions.push(sql`lower(${tickets.githubRepo}) in (${lowerList(rule.repos)})`);
  return conditions.length === 0 ? sql`true` : sql`(${sql.join(conditions, sql` and `)})`;
}

export function untrackedCondition(rules: readonly TrackingRule[]): SQL {
  if (rules.length === 0) return sql`(${tickets.releaseTracking} = 'untracked')`;
  const branches = [...rules]
    .sort(byPosition)
    .map((rule) => sql`when ${ruleMatchSql(rule)} then ${sql.raw(rule.outcome === 'untracked' ? 'true' : 'false')}`);
  return sql`(case ${tickets.releaseTracking} when 'untracked' then true when 'tracked' then false else (case ${sql.join(branches, sql` `)} else false end) end)`;
}

export function trackedCondition(rules: readonly TrackingRule[]): SQL {
  return sql`(not ${untrackedCondition(rules)})`;
}

export async function loadTrackingRules(db: DbExecutor): Promise<TrackingRuleView[]> {
  const rows = await db
    .select()
    .from(releaseTrackingRules)
    .where(isNull(releaseTrackingRules.deletedAt))
    .orderBy(asc(releaseTrackingRules.position));
  return rows.map((row) => ({
    id: row.id,
    position: row.position,
    outcome: row.outcome,
    labels: row.labels,
    sources: row.sources,
    types: row.types,
    repos: row.repos,
    note: row.note,
  }));
}

export function rulesRevision(rules: readonly TrackingRule[]): string {
  const canonical = [...rules].sort(byPosition).map((rule) => ({
    position: rule.position,
    outcome: rule.outcome,
    labels: rule.labels,
    sources: rule.sources,
    types: rule.types,
    repos: rule.repos,
    note: rule.note,
  }));
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

export type TrackingSnapshot = { rules: TrackingRuleView[]; revision: string };

export async function loadTrackingSnapshot(db: DbExecutor): Promise<TrackingSnapshot> {
  const rules = await loadTrackingRules(db);
  return { rules, revision: rulesRevision(rules) };
}

export async function loadTicketVerdicts(
  db: DbExecutor,
  ticketIds: readonly string[],
  rules?: readonly TrackingRule[],
): Promise<Map<string, TrackingVerdict>> {
  const verdicts = new Map<string, TrackingVerdict>();
  if (ticketIds.length === 0) return verdicts;
  const snapshot = rules ?? (await loadTrackingRules(db));
  const rows = await db
    .select({
      id: tickets.id,
      releaseTracking: tickets.releaseTracking,
      labels: tickets.labels,
      githubLabels: tickets.githubLabels,
      source: tickets.source,
      type: tickets.type,
      githubRepo: tickets.githubRepo,
    })
    .from(tickets)
    .where(and(inArray(tickets.id, [...ticketIds]), isNull(tickets.deletedAt)));
  for (const row of rows) verdicts.set(row.id, releaseTrackingOf(row, snapshot));
  return verdicts;
}

export async function loadTicketVerdict(
  db: DbExecutor,
  ticketId: string,
  rules?: readonly TrackingRule[],
): Promise<TrackingVerdict | null> {
  return (await loadTicketVerdicts(db, [ticketId], rules)).get(ticketId) ?? null;
}

export type OverrideAuthor = { handle: string; at: string };

export async function loadOverrideAuthors(
  deps: Pick<TicketDeps, 'clock'>,
  db: DbExecutor,
  ticketIds: readonly string[],
): Promise<Map<string, OverrideAuthor>> {
  const authors = new Map<string, OverrideAuthor>();
  if (ticketIds.length === 0) return authors;
  const rows = await db
    .selectDistinctOn([ticketHistory.ticketId], {
      ticketId: ticketHistory.ticketId,
      actorKind: ticketHistory.actorKind,
      handle: users.handle,
      at: ticketHistory.createdAt,
    })
    .from(ticketHistory)
    .leftJoin(users, eq(users.id, ticketHistory.actorUserId))
    .where(
      and(inArray(ticketHistory.ticketId, [...ticketIds]), eq(ticketHistory.field, RELEASE_TRACKING_HISTORY_FIELD)),
    )
    .orderBy(ticketHistory.ticketId, desc(ticketHistory.createdAt), desc(ticketHistory.id));
  for (const row of rows) {
    authors.set(row.ticketId, { handle: row.handle ?? row.actorKind, at: deps.clock.fromDate(row.at).toString() });
  }
  return authors;
}

export type ReleaseTrackedView = {
  tracked: boolean;
  by: TrackingVerdict['by'];
  rulePosition: number | null;
  ruleSummary: string | null;
  note: string | null;
};

export type TicketTrackingView = {
  releaseTracking: ReleaseTracking;
  releaseTracked: ReleaseTrackedView;
  releaseTrackingBy: OverrideAuthor | null;
};

export function releaseTrackedView(verdict: TrackingVerdict): ReleaseTrackedView {
  if (verdict.by === 'rule') {
    const note = verdict.tracked ? null : verdict.note;
    return { tracked: verdict.tracked, by: 'rule', rulePosition: verdict.position, ruleSummary: verdict.summary, note };
  }
  return { tracked: verdict.tracked, by: verdict.by, rulePosition: null, ruleSummary: null, note: null };
}

export function releaseTrackedViewFor(
  subject: TrackingSubject,
  rules: readonly TrackingRule[],
  shows: RepoVisibility,
): ReleaseTrackedView {
  const view = releaseTrackedView(releaseTrackingOf(subject, rules));
  const rule = rules.find((candidate) => candidate.position === view.rulePosition);
  if (rule === undefined) return view;
  const repos = rule.repos.filter((repo) => shows(repo) || sameRepo(repo, subject.githubRepo));
  return { ...view, ruleSummary: ruleSummary({ ...rule, repos }) };
}

export async function loadTrackingViews(
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  db: DbExecutor,
  rows: readonly TrackingTicket[],
  loaded?: readonly TrackingRule[],
): Promise<Map<string, TicketTrackingView>> {
  const views = new Map<string, TicketTrackingView>();
  if (rows.length === 0) return views;
  const rules = loaded ?? (await loadTrackingRules(db));
  const shows = await repoVisibility(db, deps.access);
  const authors = await loadOverrideAuthors(
    deps,
    db,
    rows.filter((row) => row.releaseTracking !== 'auto').map((row) => row.id),
  );
  for (const row of rows) {
    views.set(row.id, {
      releaseTracking: row.releaseTracking,
      releaseTracked: releaseTrackedViewFor(row, rules, shows),
      releaseTrackingBy: row.releaseTracking === 'auto' ? null : (authors.get(row.id) ?? null),
    });
  }
  return views;
}

export async function untrackedTicketKeys(
  tx: DeskTx,
  access: ProjectAccess,
  statusIds: readonly string[],
): Promise<string[]> {
  if (statusIds.length === 0) return [];
  await lockRulesShared(tx);
  const rules = await loadTrackingRules(tx);
  const rows = await tx
    .select({ key: tickets.key })
    .from(tickets)
    .where(
      and(
        isNull(tickets.deletedAt),
        inArray(tickets.statusId, [...statusIds]),
        untrackedCondition(rules),
        visibleTickets(access),
      ),
    )
    .orderBy(...ticketKeyOrder(tickets));
  return rows.map((row) => row.key);
}
