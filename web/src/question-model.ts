import type { Ticket, TicketDetail, TicketQuestions } from '@web/api.ts';
import { epochMs } from '@web/format.ts';
import { plainWords } from '@web/markdown-model.ts';
import { count, firstName } from '@web/say.ts';

export type OpenQuestion = TicketQuestions['open'][number];
export type AnsweredQuestion = TicketQuestions['answered'][number];
export type Answer = AnsweredQuestion['answers'][number];
export type RowQuestion = NonNullable<Ticket['question']>;

export type Aim = string | null | undefined;

type Asked = Pick<OpenQuestion, 'by' | 'for'>;
type Holder = Pick<Ticket, 'assignees'>;

const COMMENT_AIM = 'comment';
const FIRST_WORDS = 8;
const FIRST_CHARACTERS = 60;

export function asksReader(question: Pick<Asked, 'for'>, ticket: Holder, meId: string): boolean {
  if (question.for === null) return ticket.assignees.some((person) => person.id === meId);
  return question.for.userId === meId;
}

export function questionFor(ticket: Pick<Ticket, 'question' | 'assignees'>, meId: string): RowQuestion | null {
  const { question } = ticket;
  return question != null && asksReader(question, ticket, meId) ? question : null;
}

export function askerOf({ by }: Pick<Asked, 'by'>, meId: string): string {
  return by.userId === meId ? 'Your AI' : `${firstName(by.name)}'s AI`;
}

export function answerLabel({ by }: Pick<Asked, 'by'>, meId: string): string {
  return by.userId === meId ? 'Answer your AI' : `Answer ${firstName(by.name)}'s AI`;
}

export function forAnother(question: Asked, meId: string): boolean {
  const asked = question.for;
  return asked !== null && asked.userId !== meId && asked.userId !== question.by.userId;
}

export function askedOf(question: Asked, meId: string): string {
  const asks = `${askerOf(question, meId)} asks`;
  if (question.for === null || !forAnother(question, meId)) return asks;
  return `${asks} ${firstName(question.for.name)}`;
}

export function moreQuestions(open: number): string | null {
  return open > 1 ? count(open - 1, 'more question') : null;
}

export function orderedForReader(questions: readonly OpenQuestion[], ticket: Holder, meId: string): OpenQuestion[] {
  const oldest = [...questions].sort(
    (left, right) => epochMs(left.at) - epochMs(right.at) || left.id.localeCompare(right.id),
  );
  const mine = oldest.filter((question) => asksReader(question, ticket, meId));
  return [...mine, ...oldest.filter((question) => !mine.includes(question))];
}

export function firstWords(text: string): string {
  const whole = plainWords(text);
  const cut = [...whole.split(' ').slice(0, FIRST_WORDS).join(' ')].slice(0, FIRST_CHARACTERS).join('');
  return cut === whole ? whole : `${cut.replace(/[.,;:?!]+$/, '')}…`;
}

export function aimFrom(stored: string): Aim {
  if (stored === '') return undefined;
  return stored === COMMENT_AIM ? null : stored;
}

export function storedAim(aim: Aim): string {
  if (aim === undefined) return '';
  return aim ?? COMMENT_AIM;
}

export function targetOf({
  aim,
  picked,
  open,
  answered,
  ticket,
  meId,
}: {
  aim: Aim;
  picked: string | null;
  open: readonly OpenQuestion[];
  answered: readonly AnsweredQuestion[];
  ticket: Holder;
  meId: string;
}): OpenQuestion | null {
  if (aim === null) return null;
  if (aim !== undefined) {
    return open.find((question) => question.id === aim) ?? answered.find((question) => question.id === aim) ?? null;
  }
  return (
    open.find((question) => question.id === picked) ??
    open.find((question) => asksReader(question, ticket, meId)) ??
    null
  );
}

function answererOf(answer: Answer | undefined, meId: string): string | null {
  if (answer === undefined) return null;
  const client = answer.via === 'mcp';
  if (answer.by.userId === meId) return client ? 'Your AI' : 'You';
  const name = firstName(answer.by.name);
  return client ? `${name}'s AI` : name;
}

export function answeredNote(answer: Answer | undefined, meId: string): string {
  return `${answererOf(answer, meId) ?? 'Somebody'} answered first.`;
}

export function yourAnswerCameLate(answer: Answer | undefined, meId: string): string {
  const kept = answererOf(answer, meId) === 'You' ? 'Both are there.' : 'Yours is there too.';
  return `${answeredNote(answer, meId)} ${kept}`;
}

export function withAnswer(ticket: TicketDetail, questionId: string, answer: Answer, meId: string): TicketDetail {
  const { questions } = ticket;
  const found = questions?.open.find((question) => question.id === questionId);
  if (questions == null || found === undefined) return ticket;
  const open = questions.open.filter((question) => question.id !== questionId);
  const [next] = orderedForReader(open, ticket, meId);
  return {
    ...ticket,
    questions: { open, answered: [{ ...found, answers: [answer] }, ...questions.answered] },
    question: next === undefined ? null : { ...next, textCut: false },
    openQuestions: open.length,
  };
}
