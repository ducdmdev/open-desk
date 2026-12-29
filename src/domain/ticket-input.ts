import type { TicketCommentKind } from '@desk/database/schemas/ticket-comments.ts';
import type { TicketLinkKind } from '@desk/database/schemas/ticket-links.ts';
import {
  releaseTrackingEnum,
  ticketPriorityEnum,
  ticketSeverityEnum,
  ticketSourceEnum,
  ticketTypeEnum,
  triageConfidenceEnum,
} from '@desk/database/schemas/tickets.ts';
import { parseRepoSlug } from '@desk/domain/repo-routing.ts';
import { ASSIGNEE_LIMIT } from '@desk/domain/ticket-assignees.ts';
import { TICKET_KEY_ANY_CASE_PATTERN, upperCaseTicketKey } from '@desk/domain/ticket-key.ts';
import { TICKET_TITLE } from '@desk/domain/ticket-templates.ts';
import { TICKET_STATES, type TicketFieldsPatch } from '@desk/domain/tickets.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { z } from 'zod';

const MAX_PR_NUMBER = 2_147_483_647;
const MAX_INSTANT_FRACTION_DIGITS = 9;
const BEYOND_INSTANT_PRECISION = new RegExp(`\\.\\d{${MAX_INSTANT_FRACTION_DIGITS + 1}}`);

export const isoInstantInput = z.iso
  .datetime({ offset: true })
  .refine((value) => !BEYOND_INSTANT_PRECISION.test(value));
export const shortText = z.string().trim().max(200);
export const longText = z.string().max(20_000);
export const labelList = z.array(z.string().overwrite(oneSpaced).nonempty().max(64)).max(50);
export const statusKeyInput = z.string().nonempty().max(64);
export const commentBodyInput = longText.trim().nonempty();
const WRITTEN_COMMENT_KINDS = ['comment', 'feedback'] as const satisfies readonly TicketCommentKind[];
export const commentKindInput = z.enum(WRITTEN_COMMENT_KINDS);
export const commentIdInput = z.string().nonempty().max(64);
export const linkUrlInput = z.url({ protocol: /^https?$/ }).max(2_000);
const LINK_TICKET_KINDS = ['issue', 'commit', 'trace'] as const satisfies readonly TicketLinkKind[];
export const linkTicketKindInput = z.enum(LINK_TICKET_KINDS);
export const pullNumberInput = z.number().int().min(1).max(MAX_PR_NUMBER);
export const linkStateInput = z
  .string()
  .trim()
  .max(32)
  .transform((value) => (value === '' ? null : value));
export const ticketStateInput = z.enum(TICKET_STATES);
export const ticketKeyInput = z
  .string()
  .regex(TICKET_KEY_ANY_CASE_PATTERN)
  .describe('Ticket key, e.g. SHOP-12 (lower case is accepted too)')
  .transform(upperCaseTicketKey);
export const userIdInput = z.string().nonempty().max(64);
export const assigneeSelectorInput = z.string().trim().nonempty().max(100);
export const assigneeListInput = z.array(assigneeSelectorInput).max(ASSIGNEE_LIMIT);
export const ASSIGNEES_HELP = `Desk users by user id, handle or GitHub login (any case), at most ${ASSIGNEE_LIMIT} (list_assignable_users); id:<user id> matches only an id, for when a handle or login looks like one`;
export const fixRequiredReasonInput = z.string().trim().max(500);
export const ticketSourceInput = z.enum(ticketSourceEnum.enumValues);
export const ticketTypeInput = z.enum(ticketTypeEnum.enumValues);
export const repoFilterInput = z
  .string()
  .max(200)
  .refine((value) => parseRepoSlug(value) !== null);
export const projectKeyInput = z.string().trim().nonempty().max(200);

export const TICKET_PATCH_FIELDS = {
  title: shortText.nonempty().nullish(),
  summary: longText.nullish(),
  severity: z.enum(ticketSeverityEnum.enumValues).nullish(),
  priority: z.enum(ticketPriorityEnum.enumValues).nullish(),
  assigneeUserId: userIdInput.nullish(),
  labels: labelList.nullish(),
  environments: labelList.nullish(),
  project: projectKeyInput.describe('Key of the project the ticket belongs to (list_projects)').exactOptional(),
  component: z.string().max(200).nullish(),
  suspectedRootCause: longText.nullish(),
  reproduction: longText.nullish(),
  suggestedFix: longText.nullish(),
  expectedResult: longText.nullish(),
  acceptanceCriteria: longText.nullish(),
  confidence: z.enum(triageConfidenceEnum.enumValues).nullish(),
  releaseTracking: z
    .enum(releaseTrackingEnum.enumValues)
    .describe('Release tracking override: auto follows the Settings rules, tracked or untracked forces the verdict')
    .exactOptional(),
};

const PATCH_SHAPE = {
  ...TICKET_PATCH_FIELDS,
  title: shortText.nonempty().exactOptional(),
  labels: labelList.exactOptional(),
  environments: labelList.exactOptional(),
};

const changesSomething = (patch: object): boolean => Object.values(patch).some((value) => value !== undefined);

export const TicketPatchInput = z.object(PATCH_SHAPE).strict().refine(changesSomething, { message: 'empty patch' });

export const AgentTicketPatchInput = z
  .object({ ...PATCH_SHAPE, addLabels: labelList.exactOptional(), removeLabels: labelList.exactOptional() })
  .strict()
  .refine(changesSomething, { message: 'empty patch' })
  .refine(
    (patch) => patch.labels === undefined || (patch.addLabels === undefined && patch.removeLabels === undefined),
    { message: 'labels goes without addLabels and removeLabels' },
  );

export const DeskTicketCreateInput = z
  .object({
    type: ticketTypeInput.describe('Template of the ticket: bug, feature or task (see list_ticket_templates)'),
    title: shortText
      .nonempty()
      .describe(
        `${TICKET_TITLE.help} Never put a password or key in it; a project with the healthcare-de privacy profile takes no patient data.`,
      ),
    summary: TICKET_PATCH_FIELDS.summary,
    reproduction: TICKET_PATCH_FIELDS.reproduction,
    expectedResult: TICKET_PATCH_FIELDS.expectedResult,
    acceptanceCriteria: TICKET_PATCH_FIELDS.acceptanceCriteria,
    environments: TICKET_PATCH_FIELDS.environments,
    severity: TICKET_PATCH_FIELDS.severity,
    priority: TICKET_PATCH_FIELDS.priority,
    assigneeUserId: TICKET_PATCH_FIELDS.assigneeUserId,
    assignees: assigneeListInput
      .nullish()
      .describe(`${ASSIGNEES_HELP}; replaces assigneeUserId, which names one user id (send one of the two, not both)`),
    labels: TICKET_PATCH_FIELDS.labels,
    project: projectKeyInput
      .nullish()
      .describe('Key of the project the ticket belongs to (list_projects); omitted means the default project'),
    component: TICKET_PATCH_FIELDS.component,
  })
  .strict();

export type TicketPatchBody = z.infer<typeof TicketPatchInput>;

export function toTicketPatch(body: TicketPatchBody): TicketFieldsPatch {
  const patch: TicketFieldsPatch = {};
  if (body.title != null) patch.title = body.title;
  if (body.labels != null) patch.labels = body.labels;
  if (body.environments != null) patch.environments = body.environments;
  if (body.project !== undefined) patch.project = body.project;
  if (body.summary !== undefined) patch.summary = body.summary;
  if (body.severity !== undefined) patch.severity = body.severity;
  if (body.priority !== undefined) patch.priority = body.priority;
  if (body.assigneeUserId !== undefined) patch.assigneeUserId = body.assigneeUserId;
  if (body.component !== undefined) patch.component = body.component;
  if (body.suspectedRootCause !== undefined) patch.suspectedRootCause = body.suspectedRootCause;
  if (body.reproduction !== undefined) patch.reproduction = body.reproduction;
  if (body.suggestedFix !== undefined) patch.suggestedFix = body.suggestedFix;
  if (body.expectedResult !== undefined) patch.expectedResult = body.expectedResult;
  if (body.acceptanceCriteria !== undefined) patch.acceptanceCriteria = body.acceptanceCriteria;
  if (body.confidence !== undefined) patch.confidence = body.confidence;
  if (body.releaseTracking !== undefined) patch.releaseTracking = body.releaseTracking;
  return patch;
}

export function assigneeFilter(assignee: string | null | undefined, selfId: string): string | null | undefined {
  if (assignee == null) return undefined;
  const word = assignee.toLowerCase();
  if (word === 'none') return null;
  if (word === 'me') return selfId;
  return assignee;
}
