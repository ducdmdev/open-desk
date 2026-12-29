import { projects } from '@desk/database/schemas/projects.ts';
import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { type HistoryVia, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type UserRole, users } from '@desk/database/schemas/users.ts';
import { type WorkflowCategory, workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { amongMany } from '@desk/domain/among-many.ts';
import { ofVisibleTicket, visibleTickets } from '@desk/domain/project-access.ts';
import type { DbExecutor, TicketDeps } from '@desk/domain/ticket-context.ts';
import { and, asc, eq, inArray, isNotNull, isNull, ne, notExists, or, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

export const QUESTION_HISTORY_FIELD = 'question';
export const QUESTION_MAX_LENGTH = 2_000;
export const OPEN_QUESTION_LIMIT = 5;
export const ANSWERED_SHOWN = 5;
export const ANSWERED_RECENT_DAYS = 14;
export const QUESTION_EXCERPT_LENGTH = 300;

export type QuestionPerson = { userId: string; handle: string; name: string };

export type QuestionView = { id: string; text: string; by: QuestionPerson; for: QuestionPerson | null; at: string };

export type AnswerView = { id: string; text: string; by: QuestionPerson; via: HistoryVia | null; at: string };

export type AnsweredQuestionView = QuestionView & { answers: AnswerView[] };

export type TicketQuestions = { open: QuestionView[]; answered: AnsweredQuestionView[] };

export type RowQuestion = QuestionView & { textCut: boolean };

export type QuestionRowFacts = { question: RowQuestion | null; openQuestions: number };

export type TicketQuestion = { key: string; project: { key: string; name: string }; title: string };

export type QueuedQuestion = TicketQuestion & QuestionView;

export type QueuedAnswer = TicketQuestion & AnsweredQuestionView;

export type QuestionQueue = {
  forYou: { total: number; questions: QueuedQuestion[] };
  answered: { total: number; questions: QueuedAnswer[] };
};

type ReadDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

type PersonRow = {
  id: string;
  handle: string;
  displayName: string | null;
  role: UserRole;
  disabled: boolean;
  deletedAt: Date | null;
};

const asked = alias(users, 'asked_person');
const asker = alias(users, 'asking_person');
const answer = alias(ticketComments, 'answer_comment');

function personColumns(table: typeof asked | typeof asker | typeof users) {
  return {
    id: table.id,
    handle: table.handle,
    displayName: table.displayName,
    role: table.role,
    disabled: table.disabled,
    deletedAt: table.deletedAt,
  };
}

function person(row: PersonRow): QuestionPerson {
  return { userId: row.id, handle: row.handle, name: row.displayName?.trim() || row.handle };
}

function canSignIn(row: PersonRow): boolean {
  return row.role !== 'collector' && !row.disabled && row.deletedAt === null;
}

function cannotSignIn(table: typeof asked | typeof asker): SQL | undefined {
  return or(eq(table.role, 'collector'), eq(table.disabled, true), isNotNull(table.deletedAt));
}

function recipientOf(row: { asked: PersonRow; asker: PersonRow }): QuestionPerson | null {
  if (canSignIn(row.asked)) return person(row.asked);
  return canSignIn(row.asker) ? person(row.asker) : null;
}

function selectQuestions(deps: ReadDeps, where: SQL | undefined) {
  return deps.db
    .select({
      id: ticketComments.id,
      ticketId: ticketComments.ticketId,
      text: ticketComments.body,
      createdAt: ticketComments.createdAt,
      key: tickets.key,
      title: tickets.title,
      projectKey: projects.key,
      projectName: projects.name,
      category: workflowStatuses.category,
      asked: personColumns(asked),
      asker: personColumns(asker),
    })
    .from(ticketComments)
    .innerJoin(tickets, eq(tickets.id, ticketComments.ticketId))
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .innerJoin(asked, eq(asked.id, sql`coalesce(${ticketComments.askedUserId}, ${ticketComments.authorUserId})`))
    .innerJoin(asker, eq(asker.id, ticketComments.authorUserId))
    .where(
      and(
        eq(ticketComments.kind, 'question'),
        isNull(ticketComments.deletedAt),
        isNull(tickets.deletedAt),
        visibleTickets(deps.access),
        where,
      ),
    )
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
}

type QuestionRow = Awaited<ReturnType<typeof selectQuestions>>[number];

function questionView(deps: ReadDeps, row: QuestionRow): QuestionView {
  return {
    id: row.id,
    text: row.text,
    by: person(row.asker),
    for: recipientOf(row),
    at: deps.clock.fromDate(row.createdAt).toString(),
  };
}

function ticketOf(row: QuestionRow): TicketQuestion {
  return { key: row.key, project: { key: row.projectKey, name: row.projectName }, title: row.title };
}

function isFinished(row: { category: WorkflowCategory }): boolean {
  return row.category === 'done';
}

function unanswered(db: DbExecutor): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(answer)
      .where(and(eq(answer.answersCommentId, ticketComments.id), isNull(answer.deletedAt))),
  );
}

type Answer = AnswerView & { answeredAt: Date };

async function answersOf(deps: ReadDeps, rows: readonly QuestionRow[]): Promise<Map<string, Answer[]>> {
  const found = new Map<string, Answer[]>();
  if (rows.length === 0) return found;
  const comments = await deps.db
    .select({
      id: ticketComments.id,
      questionId: ticketComments.answersCommentId,
      ticketId: ticketComments.ticketId,
      text: ticketComments.body,
      createdAt: ticketComments.createdAt,
      author: personColumns(users),
    })
    .from(ticketComments)
    .innerJoin(users, eq(users.id, ticketComments.authorUserId))
    .where(
      and(
        amongMany(
          ticketComments.answersCommentId,
          rows.map((row) => row.id),
        ),
        isNull(ticketComments.deletedAt),
      ),
    )
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
  if (comments.length === 0) return found;
  const commentId = sql<string>`${ticketHistory.toValue} ->> 'commentId'`;
  const written = await deps.db
    .select({ commentId, via: ticketHistory.via })
    .from(ticketHistory)
    .where(
      and(
        amongMany(ticketHistory.ticketId, [...new Set(comments.map((comment) => comment.ticketId))]),
        inArray(ticketHistory.field, ['comment', QUESTION_HISTORY_FIELD]),
        amongMany(
          commentId,
          comments.map((comment) => comment.id),
        ),
      ),
    );
  const vias = new Map(written.map((entry) => [entry.commentId, entry.via]));
  for (const comment of comments) {
    if (comment.questionId === null) continue;
    const view: Answer = {
      id: comment.id,
      text: comment.text,
      by: person(comment.author),
      via: vias.get(comment.id) ?? null,
      at: deps.clock.fromDate(comment.createdAt).toString(),
      answeredAt: comment.createdAt,
    };
    found.set(comment.questionId, [...(found.get(comment.questionId) ?? []), view]);
  }
  return found;
}

function shownAnswers(answers: readonly Answer[]): AnswerView[] {
  return answers.map(({ answeredAt: _answeredAt, ...view }) => view);
}

type Answered = { row: QuestionRow; answers: Answer[]; first: Date };

function answeredFirst(rows: readonly QuestionRow[], answers: ReadonlyMap<string, Answer[]>): Answered[] {
  return rows
    .flatMap((row) => {
      const held = answers.get(row.id) ?? [];
      const [first] = held;
      return first === undefined ? [] : [{ row, answers: held, first: first.answeredAt }];
    })
    .sort((left, right) => right.first.getTime() - left.first.getTime());
}

export async function loadTicketQuestions(deps: ReadDeps, ticketId: string): Promise<TicketQuestions> {
  const rows = await selectQuestions(deps, eq(ticketComments.ticketId, ticketId));
  const answers = await answersOf(deps, rows);
  return {
    open: rows
      .filter((row) => !answers.has(row.id) && !isFinished(row))
      .reverse()
      .map((row) => questionView(deps, row)),
    answered: answeredFirst(rows, answers)
      .slice(0, ANSWERED_SHOWN)
      .map((entry) => ({ ...questionView(deps, entry.row), answers: shownAnswers(entry.answers) })),
  };
}

export async function unansweredQuestions(deps: ReadDeps, ticketId: string): Promise<QuestionView[]> {
  const rows = await selectQuestions(deps, and(eq(ticketComments.ticketId, ticketId), unanswered(deps.db)));
  return rows.map((row) => questionView(deps, row));
}

export type QuestionToAnswer = { id: string; askerUserId: string; answered: boolean };

export async function questionToAnswer(
  deps: Pick<TicketDeps, 'db' | 'access'>,
  ticketId: string,
  commentId: string,
): Promise<QuestionToAnswer | null> {
  const [question] = await deps.db
    .select({ id: ticketComments.id, askerUserId: ticketComments.authorUserId })
    .from(ticketComments)
    .where(
      and(
        eq(ticketComments.id, commentId),
        eq(ticketComments.ticketId, ticketId),
        eq(ticketComments.kind, 'question'),
        isNull(ticketComments.deletedAt),
        ofVisibleTicket(deps.db, deps.access, ticketComments.ticketId),
      ),
    )
    .limit(1);
  if (question === undefined || question.askerUserId === null) return null;
  const [first] = await deps.db
    .select({ id: ticketComments.id })
    .from(ticketComments)
    .where(and(eq(ticketComments.answersCommentId, commentId), isNull(ticketComments.deletedAt)))
    .limit(1);
  return { id: question.id, askerUserId: question.askerUserId, answered: first !== undefined };
}

function excerptOf(view: QuestionView): RowQuestion {
  const characters = [...view.text];
  return characters.length > QUESTION_EXCERPT_LENGTH
    ? { ...view, text: characters.slice(0, QUESTION_EXCERPT_LENGTH).join(''), textCut: true }
    : { ...view, textCut: false };
}

function forNobodyOnTicketsOf(db: DbExecutor, userId: string): SQL | undefined {
  const held = db
    .select({ ticketId: ticketAssignees.ticketId })
    .from(ticketAssignees)
    .where(and(eq(ticketAssignees.userId, userId), isNull(ticketAssignees.deletedAt)));
  return and(inArray(ticketComments.ticketId, held), cannotSignIn(asked), cannotSignIn(asker));
}

async function assignedOf(deps: ReadDeps, userId: string, ticketIds: readonly string[]): Promise<Set<string>> {
  if (ticketIds.length === 0) return new Set();
  const rows = await deps.db
    .select({ ticketId: ticketAssignees.ticketId })
    .from(ticketAssignees)
    .where(
      and(
        eq(ticketAssignees.userId, userId),
        inArray(ticketAssignees.ticketId, [...ticketIds]),
        isNull(ticketAssignees.deletedAt),
      ),
    );
  return new Set(rows.map((row) => row.ticketId));
}

export async function loadQuestionFacts(
  deps: ReadDeps,
  ticketIds: readonly string[],
  readerId: string,
): Promise<Map<string, QuestionRowFacts>> {
  const facts = new Map<string, QuestionRowFacts>();
  if (ticketIds.length === 0) return facts;
  const rows = await selectQuestions(
    deps,
    and(inArray(ticketComments.ticketId, [...ticketIds]), ne(workflowStatuses.category, 'done'), unanswered(deps.db)),
  );
  const open = new Map<string, QuestionRow[]>();
  for (const row of rows) open.set(row.ticketId, [...(open.get(row.ticketId) ?? []), row]);
  const askingNobody = rows.filter((row) => recipientOf(row) === null).map((row) => row.ticketId);
  const assigned = await assignedOf(deps, readerId, askingNobody);
  for (const ticketId of ticketIds) {
    const views = (open.get(ticketId) ?? []).map((row) => questionView(deps, row));
    const own = (view: QuestionView) => (view.for === null ? assigned.has(ticketId) : view.for.userId === readerId);
    const shown = views.find(own) ?? views[0];
    facts.set(ticketId, { question: shown === undefined ? null : excerptOf(shown), openQuestions: views.length });
  }
  return facts;
}

export async function loadQuestionQueue(
  deps: ReadDeps,
  input: { userId: string; limit: number; project?: string | undefined },
): Promise<QuestionQueue> {
  const rows = await selectQuestions(
    deps,
    and(
      or(
        eq(ticketComments.askedUserId, input.userId),
        eq(ticketComments.authorUserId, input.userId),
        forNobodyOnTicketsOf(deps.db, input.userId),
      ),
      ne(workflowStatuses.category, 'done'),
      input.project === undefined ? undefined : eq(projects.key, input.project),
    ),
  );
  const answers = await answersOf(deps, rows);
  const forYou = rows.filter((row) => {
    const asks = recipientOf(row);
    return !answers.has(row.id) && (asks === null || asks.userId === input.userId);
  });
  const since = deps.clock.toDate(deps.clock.now().subtract({ hours: 24 * ANSWERED_RECENT_DAYS }));
  const answered = answeredFirst(
    rows.filter((row) => row.asker.id === input.userId),
    answers,
  ).filter((entry) => entry.first.getTime() >= since.getTime());
  return {
    forYou: {
      total: forYou.length,
      questions: forYou.slice(0, input.limit).map((row) => ({ ...ticketOf(row), ...questionView(deps, row) })),
    },
    answered: {
      total: answered.length,
      questions: answered.slice(0, input.limit).map((entry) => ({
        ...ticketOf(entry.row),
        ...questionView(deps, entry.row),
        answers: shownAnswers(entry.answers),
      })),
    },
  };
}
