import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { ignoreRuleFieldEnum, ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { typedFailures } from '@desk/domain/desk-tickets.ts';
import type { IgnoreTally } from '@desk/domain/ignore-tally.ts';
import { seesEveryProject, visibleTickets } from '@desk/domain/project-access.ts';
import { loadProjectRecords, type ProjectRecord } from '@desk/domain/projects.ts';
import { actorLabel, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { ticketKeyOrder } from '@desk/domain/ticket-key.ts';
import { loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import type { FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import { globToLike, matchesEverything } from '@desk/utilities/glob.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import { and, asc, desc, eq, gte, ilike, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

export const IGNORE_RULE_LIMITS = { pattern: 500, reason: 500, rules: 100 } as const;
export const IGNORE_PREVIEW_DAYS = 14;
export const IGNORE_PREVIEW_EXAMPLES = 10;

export const ignorePatternInput = z
  .string()
  .trim()
  .nonempty()
  .max(IGNORE_RULE_LIMITS.pattern)
  .refine((pattern) => !matchesEverything(pattern), 'matches_everything');

export const IgnoreMatchSchema = z.strictObject({
  field: z.enum(ignoreRuleFieldEnum.enumValues),
  pattern: ignorePatternInput,
});

export const IgnoreRuleInputSchema = IgnoreMatchSchema.extend({
  reason: z.string().trim().nonempty().max(IGNORE_RULE_LIMITS.reason),
});

export type IgnoreMatch = z.infer<typeof IgnoreMatchSchema>;
export type IgnoreRuleInput = z.infer<typeof IgnoreRuleInputSchema>;

export type IgnoreRuleView = IgnoreRuleInput & {
  id: string;
  project: string;
  enabled: boolean;
  droppedCount: number;
  lastDroppedAt: string | null;
};

export type DeskIgnoreRuleView = Omit<IgnoreRuleView, 'project' | 'droppedCount'> & { droppedCount: number | null };

export type SwitchedIgnoreRule = IgnoreRuleView | DeskIgnoreRuleView;

export type IgnoreRuleDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'> & {
  ignoreTally?: IgnoreTally | undefined;
};

export type IgnoreRuleRedact = Pick<RedactUtility, 'forProfile' | 'secretGate'>;

export type IgnoreRuleRefused = {
  status: 'text_refused';
  failures: { field: 'pattern' | 'reason'; rule: FreeTextRule }[];
};

type Unknown = { status: 'project_not_found' };
type Missing = { status: 'ignore_rule_not_found' };

async function visibleProject(
  deps: Pick<TicketDeps, 'db' | 'access'>,
  key: string,
): Promise<ProjectRecord | undefined> {
  return (await loadProjectRecords(deps.db, deps.access)).find((record) => record.key === key);
}

function viewOf(deps: IgnoreRuleDeps, project: string, row: typeof ignoreRules.$inferSelect): IgnoreRuleView {
  return {
    id: row.id,
    project,
    field: row.field,
    pattern: row.pattern,
    reason: row.reason,
    enabled: row.enabled,
    droppedCount: row.droppedCount,
    lastDroppedAt: row.lastDroppedAt === null ? null : deps.clock.fromDate(row.lastDroppedAt).toString(),
  };
}

export async function listIgnoreRules(
  deps: IgnoreRuleDeps,
  projectKey: string | null,
): Promise<{ status: 'ok'; rules: IgnoreRuleView[] } | Unknown> {
  const projects = await loadProjectRecords(deps.db, deps.access);
  const wanted = projectKey === null ? projects : projects.filter((project) => project.key === projectKey);
  if (projectKey !== null && wanted.length === 0) return { status: 'project_not_found' };
  await deps.ignoreTally?.flush(deps.db);
  const keys = new Map(wanted.map((project) => [project.id, project.key]));
  if (keys.size === 0) return { status: 'ok', rules: [] };
  const rows = await deps.db
    .select()
    .from(ignoreRules)
    .where(and(inArray(ignoreRules.projectId, [...keys.keys()]), isNull(ignoreRules.deletedAt)))
    .orderBy(asc(ignoreRules.createdAt), asc(ignoreRules.id));
  return { status: 'ok', rules: rows.map((row) => viewOf(deps, keys.get(row.projectId ?? '') ?? '', row)) };
}

function deskViewOf(deps: IgnoreRuleDeps, row: typeof ignoreRules.$inferSelect): DeskIgnoreRuleView {
  const { project: _desk, ...rule } = viewOf(deps, '', row);
  return seesEveryProject(deps.access) ? rule : { ...rule, droppedCount: null, lastDroppedAt: null };
}

export async function listDeskIgnoreRules(deps: IgnoreRuleDeps): Promise<DeskIgnoreRuleView[]> {
  await deps.ignoreTally?.flush(deps.db);
  const rows = await deps.db
    .select()
    .from(ignoreRules)
    .where(and(isNull(ignoreRules.projectId), isNull(ignoreRules.deletedAt)))
    .orderBy(asc(ignoreRules.createdAt), asc(ignoreRules.id));
  return rows.map((row) => deskViewOf(deps, row));
}

function patternFailures(
  redact: IgnoreRuleRedact,
  project: ProjectRecord,
  pattern: string,
): IgnoreRuleRefused['failures'] {
  const secret = typedFailures(redact.secretGate, [['pattern', [pattern]]] as const);
  if (secret.length > 0) return secret;
  return redact.forProfile(project.privacy).redactText(pattern) === pattern
    ? []
    : [{ field: 'pattern', rule: 'not_clean' }];
}

function refusedInput(
  redact: IgnoreRuleRedact,
  project: ProjectRecord,
  input: IgnoreRuleInput,
): IgnoreRuleRefused | null {
  const failures = [
    ...patternFailures(redact, project, input.pattern),
    ...typedFailures(redact.forProfile(project.privacy).gate, [['reason', [input.reason]]] as const),
  ];
  return failures.length === 0 ? null : { status: 'text_refused', failures };
}

export async function createIgnoreRule(
  deps: IgnoreRuleDeps & Pick<TicketDeps, 'ids'> & { redact: IgnoreRuleRedact },
  projectKey: string,
  input: IgnoreRuleInput,
  actor: TicketActor,
): Promise<
  { status: 'created'; rule: IgnoreRuleView } | Unknown | IgnoreRuleRefused | { status: 'too_many_ignore_rules' }
> {
  const project = await visibleProject(deps, projectKey);
  if (project === undefined) return { status: 'project_not_found' };
  const refused = refusedInput(deps.redact, project, input);
  if (refused !== null) return refused;
  const held = await deps.db.$count(
    ignoreRules,
    and(eq(ignoreRules.projectId, project.id), isNull(ignoreRules.deletedAt)),
  );
  if (held >= IGNORE_RULE_LIMITS.rules) return { status: 'too_many_ignore_rules' };
  const [row] = await deps.db
    .insert(ignoreRules)
    .values({
      id: deps.ids.generate(),
      projectId: project.id,
      field: input.field,
      pattern: input.pattern,
      reason: input.reason,
      createdAt: deps.clock.nowDate(),
      createdBy: actorLabel(actor),
    })
    .returning();
  if (row === undefined) throw new Error('ignore rule insert returned no row');
  return { status: 'created', rule: viewOf(deps, project.key, row) };
}

async function ownedRule(deps: IgnoreRuleDeps, id: string, projectKey: string | null) {
  const projects = await loadProjectRecords(deps.db, deps.access);
  const [row] = await deps.db
    .select()
    .from(ignoreRules)
    .where(and(eq(ignoreRules.id, id), isNull(ignoreRules.deletedAt)))
    .limit(1);
  if (row === undefined) return undefined;
  if (projectKey !== null && !projects.some((candidate) => candidate.key === projectKey)) return undefined;
  if (row.projectId === null) return seesEveryProject(deps.access) ? { row, project: null } : undefined;
  const project = projects.find((candidate) => candidate.id === row.projectId);
  if (project === undefined) return undefined;
  return projectKey === null || project.key === projectKey ? { row, project } : undefined;
}

export async function setIgnoreRuleEnabled(
  deps: IgnoreRuleDeps,
  target: { projectKey: string; id: string; enabled: boolean },
  actor: TicketActor,
): Promise<{ status: 'updated'; rule: SwitchedIgnoreRule } | Missing> {
  const found = await ownedRule(deps, target.id, target.projectKey);
  if (found === undefined) return { status: 'ignore_rule_not_found' };
  await deps.ignoreTally?.flush(deps.db);
  const [row] = await deps.db
    .update(ignoreRules)
    .set({ enabled: target.enabled, updatedAt: deps.clock.nowDate(), updatedBy: actorLabel(actor) })
    .where(eq(ignoreRules.id, found.row.id))
    .returning();
  if (row === undefined) return { status: 'ignore_rule_not_found' };
  return {
    status: 'updated',
    rule: found.project === null ? deskViewOf(deps, row) : viewOf(deps, found.project.key, row),
  };
}

export async function changeIgnoreRule(
  deps: IgnoreRuleDeps & { redact: IgnoreRuleRedact },
  target: { projectKey: string; id: string; reason?: string | undefined; enabled?: boolean | undefined },
  actor: TicketActor,
): Promise<{ status: 'updated'; rule: IgnoreRuleView } | Missing | IgnoreRuleRefused> {
  const found = await ownedRule(deps, target.id, target.projectKey);
  if (found === undefined || found.project === null) return { status: 'ignore_rule_not_found' };
  const { reason, enabled } = target;
  const { gate } = deps.redact.forProfile(found.project.privacy);
  const failures = reason === undefined ? [] : typedFailures(gate, [['reason', [reason]]] as const);
  if (failures.length > 0) return { status: 'text_refused', failures };
  await deps.ignoreTally?.flush(deps.db);
  const [row] = await deps.db
    .update(ignoreRules)
    .set({
      ...(reason === undefined ? {} : { reason }),
      ...(enabled === undefined ? {} : { enabled }),
      updatedAt: deps.clock.nowDate(),
      updatedBy: actorLabel(actor),
    })
    .where(eq(ignoreRules.id, found.row.id))
    .returning();
  return row === undefined
    ? { status: 'ignore_rule_not_found' }
    : { status: 'updated', rule: viewOf(deps, found.project.key, row) };
}

export async function deleteIgnoreRule(
  deps: IgnoreRuleDeps,
  target: { projectKey: string | null; id: string },
  actor: TicketActor,
): Promise<{ status: 'deleted'; id: string; project: string | null } | Missing> {
  const found = await ownedRule(deps, target.id, target.projectKey);
  if (found === undefined) return { status: 'ignore_rule_not_found' };
  await deps.db
    .update(ignoreRules)
    .set({ deletedAt: deps.clock.nowDate(), deletedBy: actorLabel(actor) })
    .where(eq(ignoreRules.id, found.row.id));
  return { status: 'deleted', id: found.row.id, project: found.project?.key ?? null };
}

export type IgnorePreviewExample = { key: string; headline: string; errors: number };

export type IgnorePreview = {
  errors: number;
  tickets: number;
  closed: number;
  days: number;
  total: number;
  examples: IgnorePreviewExample[];
};

export async function previewIgnoreRule(
  deps: IgnoreRuleDeps & { redact: IgnoreRuleRedact },
  projectKey: string,
  match: IgnoreMatch,
): Promise<({ status: 'ok' } & IgnorePreview) | Unknown | IgnoreRuleRefused> {
  const project = await visibleProject(deps, projectKey);
  if (project === undefined) return { status: 'project_not_found' };
  const failures = patternFailures(deps.redact, project, match.pattern);
  if (failures.length > 0) return { status: 'text_refused', failures };
  const column = {
    service: errorEvents.service,
    operation: errorEvents.operation,
    message: errorEvents.messageRedacted,
    environment: errorEvents.environment,
  }[match.field];
  const since = deps.clock.toDate(deps.clock.now().subtract({ hours: IGNORE_PREVIEW_DAYS * 24 }));
  const looked = and(
    eq(errorSources.projectId, project.id),
    gte(errorEvents.occurredAt, since),
    isNull(errorEvents.deletedAt),
  );
  const matched = ilike(column, globToLike(match.pattern));
  const held = and(
    eq(tickets.fingerprintId, errorEvents.fingerprintId),
    isNull(tickets.deletedAt),
    visibleTickets(deps.access),
  );
  const events = sql<number>`count(*)::int`;
  return deps.db.transaction(
    async (tx) => {
      const [counted] = await tx
        .select({ total: events, errors: sql<number>`(count(*) filter (where ${matched}))::int` })
        .from(errorEvents)
        .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
        .where(looked);
      const errors = counted?.errors ?? 0;
      const reached =
        errors === 0
          ? []
          : await tx
              .select({
                id: tickets.id,
                key: tickets.key,
                title: tickets.title,
                source: tickets.source,
                evidence: tickets.evidence,
                errors: events,
                ticketsReached: sql<number>`(count(*) over ())::int`,
                closedReached: sql<number>`(sum((${workflowStatuses.category} = 'done')::int) over ())::int`,
              })
              .from(errorEvents)
              .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
              .innerJoin(tickets, held)
              .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
              .where(and(looked, matched))
              .groupBy(tickets.id, workflowStatuses.category)
              .orderBy(desc(events), ...ticketKeyOrder(tickets))
              .limit(IGNORE_PREVIEW_EXAMPLES);
      const titles = await loadTitleFacts({ db: tx, clock: deps.clock, access: deps.access }, reached);
      return {
        status: 'ok' as const,
        errors,
        tickets: reached[0]?.ticketsReached ?? 0,
        closed: reached[0]?.closedReached ?? 0,
        days: IGNORE_PREVIEW_DAYS,
        total: counted?.total ?? 0,
        examples: reached.map((ticket) => ({
          key: ticket.key,
          headline: titles.get(ticket.id)?.headline ?? ticket.title,
          errors: ticket.errors,
        })),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function ignoreSuggestion(
  deps: Pick<TicketDeps, 'db' | 'access'>,
  ticketKey: string,
): Promise<
  | { status: 'ok'; project: string; values: Record<IgnoreMatch['field'], string | null> }
  | { status: 'no_reported_error' }
> {
  const [found] = await deps.db
    .select({
      projectId: errorSources.projectId,
      service: errorEvents.service,
      operation: errorEvents.operation,
      message: errorEvents.messageRedacted,
      environment: errorEvents.environment,
    })
    .from(tickets)
    .innerJoin(errorEvents, eq(errorEvents.fingerprintId, tickets.fingerprintId))
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(and(eq(tickets.key, ticketKey), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .orderBy(sql`${errorEvents.occurredAt} desc`)
    .limit(1);
  const project = (await loadProjectRecords(deps.db, deps.access)).find((record) => record.id === found?.projectId);
  if (found === undefined || project === undefined) return { status: 'no_reported_error' };
  const { projectId: _source, message, ...values } = found;
  return { status: 'ok', project: project.key, values: { ...values, message: message === '' ? null : message } };
}
