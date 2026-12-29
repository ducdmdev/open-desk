import { projects } from '@desk/database/schemas/projects.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type DeskTicketDeps, typedFailures } from '@desk/domain/desk-tickets.ts';
import { type SetFixRequiredInput, type SetFixRequiredResult, setFixRequired } from '@desk/domain/fix-requirements.ts';
import { privacyOfProject, privacyOfTicket } from '@desk/domain/privacy.ts';
import { visibleTickets } from '@desk/domain/project-access.ts';
import type { TicketActor } from '@desk/domain/ticket-context.ts';
import {
  type AddCommentResult,
  type AddLinkInput,
  type AddLinkResult,
  type AskPersonDeps,
  type AskPersonInput,
  type AskPersonResult,
  addComment,
  addLink,
  askPerson,
  type ChangeLabelsInput,
  type ChangeLabelsResult,
  changeTicketLabels,
  type EditCommentInput,
  type EditCommentResult,
  editComment,
  type LabelledUpdateInput,
  type LabelledUpdateResult,
  type MoveTicketInput,
  type MoveTicketResult,
  moveTicket,
  type TicketFieldsPatch,
  type UpdateFieldsResult,
  updateFields,
  updateFieldsAndLabels,
} from '@desk/domain/tickets.ts';
import type { FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import type { ProfileRules } from '@desk/utilities/redact.ts';
import { and, eq, isNull } from 'drizzle-orm';

export type TypedTextField =
  | 'title'
  | 'summary'
  | 'labels'
  | 'environments'
  | 'component'
  | 'suspectedRootCause'
  | 'reproduction'
  | 'suggestedFix'
  | 'expectedResult'
  | 'acceptanceCriteria'
  | 'body'
  | 'comment'
  | 'question'
  | 'url'
  | 'state'
  | 'reason';

export type TextRefused = { status: 'text_refused'; failures: { field: TypedTextField; rule: FreeTextRule }[] };

const TEXT_FIELDS = [
  'title',
  'summary',
  'component',
  'suspectedRootCause',
  'reproduction',
  'suggestedFix',
  'expectedResult',
  'acceptanceCriteria',
] as const;

const LIST_FIELDS = ['labels', 'environments'] as const;

type Typed = readonly (readonly [TypedTextField, readonly string[]])[];

function changedText(next: string | null | undefined, stored: string | null | undefined): string[] {
  const text = next?.trim() ?? '';
  return text === '' || text === (stored?.trim() ?? '') ? [] : [text];
}

function addedEntries(next: readonly string[] | null | undefined, stored: readonly string[]): string[] {
  return (next ?? []).map((entry) => entry.trim()).filter((entry) => entry !== '' && !stored.includes(entry));
}

function refusal(gate: ProfileRules['gate'], typed: Typed): TextRefused | null {
  const failures = typedFailures<TypedTextField>(gate, typed);
  return failures.length === 0 ? null : { status: 'text_refused', failures };
}

async function patchRefusal(deps: DeskTicketDeps, key: string, patch: TicketFieldsPatch): Promise<TextRefused | null> {
  const [stored] = await deps.db
    .select({
      privacy: projects.privacy,
      title: tickets.title,
      summary: tickets.summary,
      labels: tickets.labels,
      environments: tickets.environments,
      component: tickets.component,
      suspectedRootCause: tickets.suspectedRootCause,
      reproduction: tickets.reproduction,
      suggestedFix: tickets.suggestedFix,
      expectedResult: tickets.expectedResult,
      acceptanceCriteria: tickets.acceptanceCriteria,
    })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(eq(tickets.key, key), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .limit(1);
  if (stored === undefined) return null;
  const destination = patch.project === undefined ? null : await privacyOfProject(deps.db, deps.access, patch.project);
  const rules =
    destination === null
      ? deps.redact.forProfile(stored.privacy)
      : deps.redact.strictestOf([stored.privacy, destination]);
  return refusal(rules.gate, [
    ...TEXT_FIELDS.map((field) => [field, changedText(patch[field], stored[field])] as const),
    ...LIST_FIELDS.map((field) => [field, addedEntries(patch[field], stored[field])] as const),
  ]);
}

async function ticketTextRefusal(deps: DeskTicketDeps, key: string, typed: Typed): Promise<TextRefused | null> {
  if (typed.every(([, texts]) => texts.length === 0)) return null;
  const privacy = await privacyOfTicket(deps.db, deps.access, { key });
  return privacy === null ? null : refusal(deps.redact.forProfile(privacy).gate, typed);
}

export async function updateDeskTicket(
  deps: DeskTicketDeps,
  input: { key: string; patch: TicketFieldsPatch; actor: TicketActor },
): Promise<UpdateFieldsResult | TextRefused> {
  return (await patchRefusal(deps, input.key, input.patch)) ?? updateFields(deps, input);
}

export async function changeDeskLabels(
  deps: DeskTicketDeps,
  input: ChangeLabelsInput,
): Promise<ChangeLabelsResult | TextRefused> {
  return (await patchRefusal(deps, input.key, { labels: [...input.add] })) ?? changeTicketLabels(deps, input);
}

export async function updateDeskTicketAndLabels(
  deps: DeskTicketDeps,
  input: LabelledUpdateInput,
): Promise<LabelledUpdateResult | TextRefused> {
  const typed = { ...input.patch, labels: [...input.add] };
  return (await patchRefusal(deps, input.key, typed)) ?? updateFieldsAndLabels(deps, input);
}

export async function moveDeskTicket(
  deps: DeskTicketDeps,
  input: MoveTicketInput,
): Promise<MoveTicketResult | TextRefused> {
  const typed: Typed = [['comment', changedText(input.comment, null)]];
  return (await ticketTextRefusal(deps, input.key, typed)) ?? moveTicket(deps, input);
}

export async function addDeskComment(
  deps: DeskTicketDeps,
  input: Parameters<typeof addComment>[1],
): Promise<AddCommentResult | TextRefused> {
  const typed: Typed = [['body', changedText(input.body, null)]];
  return (await ticketTextRefusal(deps, input.key, typed)) ?? addComment(deps, input);
}

export async function askDeskPerson(
  deps: DeskTicketDeps & Pick<AskPersonDeps, 'accessOf'>,
  input: AskPersonInput,
): Promise<AskPersonResult | TextRefused> {
  const typed: Typed = [['question', changedText(input.question, null)]];
  return (await ticketTextRefusal(deps, input.key, typed)) ?? askPerson(deps, input);
}

export async function editDeskComment(
  deps: DeskTicketDeps,
  input: EditCommentInput,
): Promise<EditCommentResult | TextRefused> {
  const [stored] = await deps.db
    .select({ body: ticketComments.body })
    .from(ticketComments)
    .innerJoin(tickets, eq(tickets.id, ticketComments.ticketId))
    .where(
      and(
        eq(ticketComments.id, input.commentId),
        eq(tickets.key, input.key),
        isNull(ticketComments.deletedAt),
        visibleTickets(deps.access),
      ),
    )
    .limit(1);
  const typed: Typed = [['body', stored === undefined ? [] : changedText(input.body, stored.body)]];
  return (await ticketTextRefusal(deps, input.key, typed)) ?? editComment(deps, input);
}

export async function addDeskLink(deps: DeskTicketDeps, input: AddLinkInput): Promise<AddLinkResult | TextRefused> {
  const address = refusal(deps.redact.secretGate, [['url', changedText(input.url, null)]]);
  if (address !== null) return address;
  const typed: Typed = [['state', changedText(input.state, null)]];
  return (await ticketTextRefusal(deps, input.key, typed)) ?? addLink(deps, input);
}

export async function setDeskFixRequired(
  deps: DeskTicketDeps,
  input: SetFixRequiredInput,
): Promise<SetFixRequiredResult | TextRefused> {
  const address = refusal(deps.redact.secretGate, [['url', changedText(input.url, null)]]);
  if (address !== null) return address;
  const typed: Typed = [['reason', changedText(input.reason, null)]];
  return (await ticketTextRefusal(deps, input.key, typed)) ?? setFixRequired(deps, input);
}
