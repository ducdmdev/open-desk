import { type ReleaseTrackingOutcome, releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import type { TicketSource, TicketType } from '@desk/database/schemas/tickets.ts';
import type { ClosedTickets } from '@desk/domain/closing-tickets.ts';
import { typedFailures } from '@desk/domain/desk-tickets.ts';
import { type LastSave, lastSaveNamed } from '@desk/domain/person-name.ts';
import { seesEveryProject } from '@desk/domain/project-access.ts';
import { repoVisibility } from '@desk/domain/projects.ts';
import {
  loadTrackingSnapshot,
  lockRulesExclusive,
  lockRulesShared,
  ruleSummary,
  type TrackingRule,
  type TrackingSnapshot,
} from '@desk/domain/release-tracking.ts';
import {
  closeUntrackedTicket,
  closingUnderRules,
  listUntrackedInLifecycle,
} from '@desk/domain/release-tracking-close.ts';
import { parseRepoSlug } from '@desk/domain/repo-routing.ts';
import { actorLabel, type DeskTx, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { lockWorkflowShared } from '@desk/domain/workflow.ts';
import type { FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import { redactRules } from '@desk/utilities/redact.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';

export const MAX_TRACKING_RULES = 50;
export const MAX_RULE_LABEL_LENGTH = 64;
export const MAX_RULE_NOTE_LENGTH = 200;

const CLOSE_PAGE = 100;
const CONTROL_CHARACTER = /\p{Cc}/u;

export type TrackingRuleInput = {
  outcome: ReleaseTrackingOutcome;
  labels: readonly string[];
  sources: readonly TicketSource[];
  types: readonly TicketType[];
  repos: readonly string[];
  note: string | null | undefined;
};

export type RulesInvalidReason = 'too_many' | 'invalid_label' | 'invalid_repo' | 'note_too_long' | 'duplicate_rule';

export type TrackingRulesView = { rules: (TrackingRule & { summary: string })[]; revision: string };

export type ClosedByRules = { key: string; from: string };

export type ReplaceRulesResult =
  | ({ status: 'ok'; closed: ClosedByRules[]; failed: string[] } & TrackingRulesView)
  | ({ status: 'closes_tickets' } & ClosedTickets)
  | ({ status: 'preview' } & ClosedTickets)
  | { status: 'invalid'; reason: RulesInvalidReason }
  | { status: 'text_refused'; failures: { field: string; rule: FreeTextRule }[] }
  | { status: 'forbidden' }
  | ({ status: 'rules_changed' } & TrackingRulesView & LastSave);

type Normalized = { status: 'ok'; rules: TrackingRule[] } | { status: 'invalid'; reason: RulesInvalidReason };

export function trackingRulesView(snapshot: TrackingSnapshot): TrackingRulesView {
  return {
    rules: snapshot.rules.map((rule) => ({
      position: rule.position,
      outcome: rule.outcome,
      labels: rule.labels,
      sources: rule.sources,
      types: rule.types,
      repos: rule.repos,
      note: rule.note,
      summary: ruleSummary(rule),
    })),
    revision: snapshot.revision,
  };
}

export async function readTrackingRules(deps: Pick<TicketDeps, 'db' | 'access'>): Promise<TrackingRulesView> {
  const view = trackingRulesView(await loadTrackingSnapshot(deps.db));
  if (seesEveryProject(deps.access)) return view;
  const shows = await repoVisibility(deps.db, deps.access);
  return {
    revision: view.revision,
    rules: view.rules.flatMap((rule) => {
      const repos = rule.repos.filter(shows);
      if (rule.repos.length > 0 && repos.length === 0) return [];
      return [{ ...rule, repos, summary: ruleSummary({ ...rule, repos }) }];
    }),
  };
}

function distinctSorted<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort();
}

function lowerLabel(value: string): string | null {
  const label = oneSpaced(value).toLowerCase();
  if (label === '' || label.length > MAX_RULE_LABEL_LENGTH || CONTROL_CHARACTER.test(label)) return null;
  return label;
}

function lowerRepo(value: string): string | null {
  const repo = value.trim().toLowerCase();
  return parseRepoSlug(repo) === null ? null : repo;
}

function normalizedRule(input: TrackingRuleInput, position: number): TrackingRule | RulesInvalidReason {
  const note = input.note == null || input.note.trim() === '' ? null : input.note.trim();
  if (note !== null && note.length > MAX_RULE_NOTE_LENGTH) return 'note_too_long';
  const labels = input.labels.map(lowerLabel);
  if (labels.some((label) => label === null)) return 'invalid_label';
  const repos = input.repos.map(lowerRepo);
  if (repos.some((repo) => repo === null)) return 'invalid_repo';
  return {
    position,
    outcome: input.outcome,
    labels: distinctSorted(labels.flatMap((label) => (label === null ? [] : [label]))),
    sources: distinctSorted(input.sources),
    types: distinctSorted(input.types),
    repos: distinctSorted(repos.flatMap((repo) => (repo === null ? [] : [repo]))),
    note,
  };
}

function matchKey(rule: TrackingRule): string {
  return JSON.stringify([rule.labels, rule.sources, rule.types, rule.repos]);
}

export function normalizeTrackingRules(inputs: readonly TrackingRuleInput[]): Normalized {
  if (inputs.length > MAX_TRACKING_RULES) return { status: 'invalid', reason: 'too_many' };
  const rules: TrackingRule[] = [];
  for (const [index, input] of inputs.entries()) {
    const rule = normalizedRule(input, index + 1);
    if (typeof rule === 'string') return { status: 'invalid', reason: rule };
    rules.push(rule);
  }
  const keys = rules.map(matchKey);
  if (new Set(keys).size !== keys.length) return { status: 'invalid', reason: 'duplicate_rule' };
  return { status: 'ok', rules };
}

function secretNotes(rules: readonly TrackingRule[]) {
  const typed = rules.flatMap((rule, index) =>
    rule.note === null ? [] : typedFailures(redactRules.secretGate, [[`rules.${index}.note`, [rule.note]]]),
  );
  return typed.filter((failure) => failure.rule === 'secret');
}

function sameRule(row: typeof releaseTrackingRules.$inferSelect, rule: TrackingRule): boolean {
  return (
    row.position === rule.position &&
    row.outcome === rule.outcome &&
    JSON.stringify([row.labels, row.sources, row.types, row.repos, row.note]) ===
      JSON.stringify([rule.labels, rule.sources, rule.types, rule.repos, rule.note])
  );
}

async function writeRules(
  tx: DeskTx,
  deps: Pick<TicketDeps, 'clock' | 'ids'>,
  rules: readonly TrackingRule[],
  by: string,
): Promise<void> {
  const existing = await tx
    .select()
    .from(releaseTrackingRules)
    .where(isNull(releaseTrackingRules.deletedAt))
    .orderBy(asc(releaseTrackingRules.position));
  const now = deps.clock.nowDate();
  for (const rule of rules) {
    const row = existing[rule.position - 1];
    const fields = {
      position: rule.position,
      outcome: rule.outcome,
      labels: rule.labels,
      sources: rule.sources,
      types: rule.types,
      repos: rule.repos,
      note: rule.note,
    };
    if (row === undefined) {
      await tx
        .insert(releaseTrackingRules)
        .values({ id: deps.ids.generate(), ...fields, createdAt: now, createdBy: by });
    } else if (!sameRule(row, rule)) {
      await tx
        .update(releaseTrackingRules)
        .set({ ...fields, updatedAt: now, updatedBy: by })
        .where(eq(releaseTrackingRules.id, row.id));
    }
  }
  const surplus = existing.slice(rules.length).map((row) => row.id);
  if (surplus.length > 0) {
    await tx
      .update(releaseTrackingRules)
      .set({ deletedAt: now, deletedBy: by, updatedAt: now, updatedBy: by })
      .where(inArray(releaseTrackingRules.id, surplus));
  }
}

async function lastSaveOfRules(tx: DeskTx, deps: Pick<TicketDeps, 'clock'>): Promise<LastSave> {
  const [row] = await tx
    .select()
    .from(releaseTrackingRules)
    .orderBy(desc(sql`coalesce(${releaseTrackingRules.updatedAt}, ${releaseTrackingRules.createdAt})`))
    .limit(1);
  return lastSaveNamed(tx, deps.clock, row);
}

async function closeUntrackedInLifecycle(
  deps: TicketDeps,
  actor: TicketActor,
  pageSize: number,
): Promise<{ closed: ClosedByRules[]; failed: string[] }> {
  const closed: ClosedByRules[] = [];
  const failed: string[] = [];
  let afterId = '';
  for (;;) {
    const page = await listUntrackedInLifecycle(deps.db, deps.access, { afterId, limit: pageSize });
    for (const ticket of page) {
      try {
        const result = await closeUntrackedTicket(deps, { ticketId: ticket.id, actor });
        if (result.status === 'closed') closed.push({ key: ticket.key, from: result.from });
      } catch {
        failed.push(ticket.key);
      }
    }
    const last = page.at(-1);
    if (last === undefined || page.length < pageSize) return { closed, failed };
    afterId = last.id;
  }
}

export async function replaceTrackingRules(
  deps: TicketDeps,
  input: {
    revision: string;
    rules: readonly TrackingRuleInput[];
    actor: TicketActor;
    closeTickets: boolean;
    preview?: boolean;
    closePageSize?: number;
  },
): Promise<ReplaceRulesResult> {
  if (!seesEveryProject(deps.access)) return { status: 'forbidden' };
  const normalized = normalizeTrackingRules(input.rules);
  if (normalized.status === 'invalid') return normalized;
  const preview = input.preview === true;
  const secrets = preview ? [] : secretNotes(normalized.rules);
  if (secrets.length > 0) return { status: 'text_refused', failures: secrets };
  const written = await deps.db.transaction(async (tx) => {
    await lockWorkflowShared(tx);
    await (preview ? lockRulesShared : lockRulesExclusive)(tx);
    const current = await loadTrackingSnapshot(tx);
    if (current.revision !== input.revision) {
      return { status: 'rules_changed' as const, snapshot: current, saved: await lastSaveOfRules(tx, deps) };
    }
    if (preview) return { status: 'preview' as const, ...(await closingUnderRules(tx, deps.access, normalized.rules)) };
    if (!input.closeTickets) {
      const closing = await closingUnderRules(tx, deps.access, normalized.rules);
      if (closing.count > 0) return { status: 'closes_tickets' as const, ...closing };
    }
    await writeRules(tx, deps, normalized.rules, actorLabel(input.actor));
    return { status: 'saved' as const, snapshot: await loadTrackingSnapshot(tx) };
  });
  if (written.status === 'closes_tickets' || written.status === 'preview') return written;
  const view = trackingRulesView(written.snapshot);
  if (written.status === 'rules_changed') return { status: 'rules_changed', ...view, ...written.saved };
  const { closed, failed } = input.closeTickets
    ? await closeUntrackedInLifecycle(deps, input.actor, input.closePageSize ?? CLOSE_PAGE)
    : { closed: [], failed: [] };
  return { status: 'ok', ...view, closed, failed };
}
