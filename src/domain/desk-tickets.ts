import type { TicketPriority, TicketType } from '@desk/database/schemas/tickets.ts';
import { privacyOfProject } from '@desk/domain/privacy.ts';
import {
  type AssignableUser,
  type AssigneeProblem,
  listAssignableUsers,
  resolveAssignees,
} from '@desk/domain/ticket-assignees.ts';
import type { DbExecutor, TicketActor, TicketDeps } from '@desk/domain/ticket-context.ts';
import {
  sectionValue,
  TEMPLATE_FIELDS,
  type TemplateField,
  type TemplateValues,
  TICKET_TEMPLATE_LIST,
  type TicketTemplate,
  templateFor,
  ticketTitleHelp,
} from '@desk/domain/ticket-templates.ts';
import { createTicket, type TicketView } from '@desk/domain/tickets.ts';
import type { FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import type { ProfileRules, RedactUtility } from '@desk/utilities/redact.ts';

export type DeskTicketInput = TemplateValues & {
  type: TicketType;
  title: string;
  priority?: TicketPriority | null | undefined;
  assigneeUserId?: string | null | undefined;
  assignees?: readonly string[] | null | undefined;
  labels?: readonly string[] | null | undefined;
  project?: string | null | undefined;
};

export type GateField = 'title' | 'labels' | TemplateField;
export type GateFailure = { field: GateField; rule: FreeTextRule };

export type DeskGateRedact = Pick<RedactUtility, 'forProfile' | 'strictestOf' | 'secretGate'>;

export type DeskTicketPorts = { redact: DeskGateRedact };

export type AssignableUsersResult = { users: AssignableUser[] };

export async function listAssignable(db: DbExecutor): Promise<AssignableUsersResult> {
  return { users: await listAssignableUsers(db) };
}

export type DeskTicketDeps = TicketDeps & { redact: DeskGateRedact };

export type DeskTicketResult =
  | { status: 'created'; ticket: TicketView }
  | { status: 'template_section_missing'; sections: TemplateField[] }
  | { status: 'template_section_unknown'; fields: TemplateField[] }
  | { status: 'text_refused'; failures: GateFailure[] }
  | { status: 'assignee_invalid'; problems?: AssigneeProblem[] }
  | { status: 'unknown_project' }
  | { status: 'no_initial_status' };

export function describeTemplates(): {
  templates: readonly TicketTemplate[];
  title: { help: string };
  repositories: null;
} {
  return { templates: TICKET_TEMPLATE_LIST, title: { help: ticketTitleHelp() }, repositories: null };
}

export function missingSections(type: TicketType, values: TemplateValues): TemplateField[] {
  return templateFor(type)
    .sections.filter((section) => section.required && sectionValue(values, section.field) === null)
    .map((section) => section.field);
}

export function unknownSections(type: TicketType, values: TemplateValues): TemplateField[] {
  const known = new Set<TemplateField>(templateFor(type).sections.map((section) => section.field));
  return TEMPLATE_FIELDS.filter((field) => !known.has(field) && sectionValue(values, field) !== null);
}

export function typedFailures<Field extends string>(
  gate: ProfileRules['gate'],
  entries: readonly (readonly [Field, readonly string[]])[],
): { field: Field; rule: FreeTextRule }[] {
  return entries.flatMap(([field, texts]) => {
    for (const text of texts) {
      const verdict = gate(text, [], { ignoreLeadingListMarker: true });
      if (!verdict.ok) return [{ field, rule: verdict.rule }];
    }
    return [];
  });
}

export function deskGateFailures(
  rules: Pick<ProfileRules, 'gate'>,
  input: {
    type: TicketType;
    title: string;
    values: TemplateValues;
    labels?: readonly string[] | null | undefined;
  },
): GateFailure[] {
  const sections = templateFor(input.type).sections.flatMap((section): [GateField, readonly string[]][] => {
    const value = sectionValue(input.values, section.field);
    if (value === null || section.field === 'severity') return [];
    return [[section.field, typeof value === 'string' ? [value] : value]];
  });
  return typedFailures<GateField>(rules.gate, [['title', [input.title]], ...sections, ['labels', input.labels ?? []]]);
}

function trimmedOrNull(value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  return text === '' ? null : text;
}

export async function createDeskTicket(
  deps: DeskTicketDeps,
  input: DeskTicketInput,
  actor: TicketActor,
): Promise<DeskTicketResult> {
  const unknown = unknownSections(input.type, input);
  if (unknown.length > 0) return { status: 'template_section_unknown', fields: unknown };
  const missing = missingSections(input.type, input);
  if (missing.length > 0) return { status: 'template_section_missing', sections: missing };
  const title = input.title.trim();
  const privacy = await privacyOfProject(deps.db, deps.access, input.project ?? null);
  if (privacy === null && input.project != null) return { status: 'unknown_project' };
  const rules = deps.redact.forProfile(privacy);
  const failures = deskGateFailures(rules, { type: input.type, title, values: input, labels: input.labels });
  if (failures.length > 0) return { status: 'text_refused', failures };
  if (input.assigneeUserId !== undefined && input.assignees !== undefined) {
    return { status: 'assignee_invalid', problems: [{ reason: 'both_fields', index: null }] };
  }
  const environments = sectionValue(input, 'environments');
  return deps.db.transaction(async (tx): Promise<DeskTicketResult> => {
    const resolved = input.assignees == null ? null : await resolveAssignees(tx, input.assignees);
    if (resolved !== null && resolved.status === 'invalid') {
      return { status: 'assignee_invalid', problems: resolved.problems };
    }
    const created = await createTicket(
      { ...deps, db: tx },
      {
        source: 'desk',
        actor,
        ...(resolved === null ? {} : { assigneeUserIds: resolved.userIds }),
        ...(input.project == null ? {} : { project: { key: input.project } }),
        fields: {
          title,
          type: input.type,
          summary: trimmedOrNull(input.summary),
          reproduction: trimmedOrNull(input.reproduction),
          expectedResult: trimmedOrNull(input.expectedResult),
          acceptanceCriteria: trimmedOrNull(input.acceptanceCriteria),
          component: trimmedOrNull(input.component),
          environments: environments === null ? [] : [...environments],
          severity: input.severity ?? null,
          priority: input.priority ?? null,
          ...(resolved === null ? { assigneeUserId: input.assigneeUserId ?? null } : {}),
          labels: input.labels === undefined || input.labels === null ? [] : [...input.labels],
        },
      },
    );
    return created;
  });
}
