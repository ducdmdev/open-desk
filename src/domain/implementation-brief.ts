import type { TicketLinkKind } from '@desk/database/schemas/ticket-links.ts';
import { loadProjectRecords, projectIdOfTicket } from '@desk/domain/projects.ts';
import { loadTicketQuestions, type TicketQuestions } from '@desk/domain/questions.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { type SectionValue, sectionValue, type TemplateField, templateFor } from '@desk/domain/ticket-templates.ts';
import {
  type CommentView,
  getTicketWithLinks,
  selectCommentWindow,
  type TicketLinkView,
  type TicketView,
} from '@desk/domain/tickets.ts';
import { loadWorkContext, type WorkContext } from '@desk/domain/work-context.ts';
import type { Temporal } from 'temporal-polyfill';

export const BRIEF_COMMENT_LIMIT = 50;

export type BriefTicket = Pick<
  TicketView,
  | 'key'
  | 'title'
  | 'type'
  | 'source'
  | 'status'
  | 'severity'
  | 'priority'
  | 'assignee'
  | 'assignees'
  | 'labels'
  | 'environments'
  | 'component'
  | 'summary'
  | 'reproduction'
  | 'expectedResult'
  | 'acceptanceCriteria'
  | 'suspectedRootCause'
  | 'suggestedFix'
  | 'canonicalKey'
  | 'regressedAt'
  | 'createdAt'
  | 'updatedAt'
>;

export type BriefSection = {
  id: string;
  field: TemplateField;
  label: string;
  required: boolean;
  value: SectionValue;
};

export type ImplementationBrief = {
  ticket: BriefTicket;
  sections: BriefSection[];
  links: Record<TicketLinkKind, TicketLinkView[]>;
  workContext: WorkContext;
  repositories: string[];
  comments: CommentView[];
  omittedComments: number;
  questions: TicketQuestions;
};

export type ImplementationBriefResult = { status: 'ok'; brief: ImplementationBrief } | { status: 'not_found' };

function briefTicket(ticket: TicketView): BriefTicket {
  return {
    key: ticket.key,
    title: ticket.title,
    type: ticket.type,
    source: ticket.source,
    status: ticket.status,
    severity: ticket.severity,
    priority: ticket.priority,
    assignee: ticket.assignee,
    assignees: ticket.assignees,
    labels: ticket.labels,
    environments: ticket.environments,
    component: ticket.component,
    summary: ticket.summary,
    reproduction: ticket.reproduction,
    expectedResult: ticket.expectedResult,
    acceptanceCriteria: ticket.acceptanceCriteria,
    suspectedRootCause: ticket.suspectedRootCause,
    suggestedFix: ticket.suggestedFix,
    canonicalKey: ticket.canonicalKey,
    regressedAt: ticket.regressedAt,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

function briefSections(ticket: TicketView): BriefSection[] {
  if (ticket.type === null) return [];
  return templateFor(ticket.type).sections.map((section) => ({
    id: section.id,
    field: section.field,
    label: section.label,
    required: section.required,
    value: sectionValue(ticket, section.field),
  }));
}

function groupLinks(links: readonly TicketLinkView[]): Record<TicketLinkKind, TicketLinkView[]> {
  const grouped: Record<TicketLinkKind, TicketLinkView[]> = { pr: [], issue: [], commit: [], trace: [] };
  for (const link of links) grouped[link.kind].push(link);
  return grouped;
}

async function repositoriesOf(deps: TicketDeps, ticketId: string): Promise<string[]> {
  const projectId = await projectIdOfTicket(deps.db, ticketId);
  const project = (await loadProjectRecords(deps.db, deps.access)).find((record) => record.id === projectId);
  return project?.repos.map((setting) => setting.repo) ?? [];
}

async function selectBriefComments(deps: TicketDeps, ticketId: string, after: Temporal.Instant | null) {
  return selectCommentWindow(deps, deps.db, ticketId, { after, limit: BRIEF_COMMENT_LIMIT });
}

export async function getImplementationBrief(
  deps: TicketDeps,
  input: { key: string; commentsSince: Temporal.Instant | null },
): Promise<ImplementationBriefResult> {
  return deps.db.transaction(
    async (tx): Promise<ImplementationBriefResult> => {
      const scoped: TicketDeps = { ...deps, db: tx };
      const ticket = await getTicketWithLinks(scoped, input.key);
      if (ticket === null) return { status: 'not_found' };
      const work = await loadWorkContext(scoped, { key: ticket.key });
      if (work.status === 'not_found') return { status: 'not_found' };
      const window = await selectBriefComments(scoped, ticket.id, input.commentsSince);
      return {
        status: 'ok',
        brief: {
          ticket: briefTicket(ticket),
          sections: briefSections(ticket),
          links: groupLinks(ticket.links),
          workContext: work.context,
          repositories: await repositoriesOf(scoped, ticket.id),
          comments: window.comments,
          omittedComments: window.omitted,
          questions: await loadTicketQuestions(scoped, ticket.id),
        },
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
