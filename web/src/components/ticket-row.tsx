import type { OverviewProject, Ticket, Workflow } from '@web/api.ts';
import { safeExternalUrl } from '@web/board-model.ts';
import { Level } from '@web/components/level.tsx';
import { StepText } from '@web/components/step-text.tsx';
import { TicketMenu } from '@web/components/ticket-menu.tsx';
import { plainWords } from '@web/markdown-model.ts';
import type { NextStep, StepTone } from '@web/next-step-model.ts';
import { askedOf, moreQuestions, type RowQuestion } from '@web/question-model.ts';
import { glue } from '@web/say.ts';
import { answerPath, newsPath } from '@web/ticket-key.ts';
import { headlineText, onlyOn, peopleLine, type Standing } from '@web/today-model.ts';
import { lately } from '@web/today-words.ts';
import { Button } from '@web/ui/button.tsx';
import { Faces } from '@web/ui/face.tsx';
import { Row } from '@web/ui/row.tsx';
import type { TicketActions } from '@web/use-ticket-actions.ts';
import { ClipboardCopy } from 'lucide-react';
import { Link } from 'react-router';

export type RowContext = {
  meId: string;
  admin: boolean;
  seesGithub: boolean;
  now: string;
  workflow: Workflow;
  names: ReadonlyMap<string, string>;
  projects: readonly OverviewProject[];
  actions: TicketActions;
};

const TONES: Readonly<Record<StepTone, string | undefined>> = {
  bad: 'text-danger-ink',
  warn: 'text-warning-ink',
  good: 'text-success-ink',
  calm: undefined,
};

const DEED_LINK =
  'inline-flex h-control-compact items-center rounded-full px-4 text-sm font-semibold whitespace-nowrap pointer-coarse:min-h-target';

function reviewOf(ticket: Ticket, step: NextStep, seesGithub: boolean): { url: string; number: number } | null {
  const pull = seesGithub ? ticket.pullRequest : null;
  if (step.turn !== 'review' || pull == null) return null;
  const url = safeExternalUrl(pull.url);
  return url === null ? null : { url, number: pull.number };
}

const HANDED_ON: ReadonlySet<NextStep['turn']> = new Set(['release', 'done', 'quiet']);

function Deed({ ticket, step, context }: { ticket: Ticket; step: NextStep; context: RowContext }) {
  const review = reviewOf(ticket, step, context.seesGithub);
  if (review !== null) {
    return (
      <a href={review.url} target="_blank" rel="noreferrer" className={DEED_LINK} data-variant="ghost">
        Review #{review.number}
      </a>
    );
  }
  if (HANDED_ON.has(step.turn)) return null;
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`Copy the prompt for ${ticket.key}`}
      title="Copy prompt, for your AI client"
      onClick={() => context.actions.copy(ticket)}
    >
      <ClipboardCopy className="size-4.25" aria-hidden />
    </Button>
  );
}

function Answer({ ticket, question }: { ticket: Ticket; question: RowQuestion }) {
  return (
    <Link
      to={answerPath(ticket.key, question.id)}
      className={DEED_LINK}
      data-variant="ghost"
      aria-label={`Answer ${ticket.key}`}
    >
      Answer
    </Link>
  );
}

function Quoted({ ticket, question, meId }: { ticket: Ticket; question: RowQuestion; meId: string }) {
  const more = moreQuestions(ticket.openQuestions ?? 1);
  const words = plainWords(question.text, question.textCut);
  return (
    <p data-testid="row-question">
      <b>{askedOf(question, meId)}:</b>{' '}
      <q className="text-ink wrap-anywhere">{question.textCut ? `${words}…` : words}</q>
      {more === null ? null : <span className="ml-3 whitespace-nowrap">{more}</span>}
    </p>
  );
}

function Meta({ ticket, context }: { ticket: Ticket; context: RowContext }) {
  const { key, project, assignees } = ticket;
  const environments = context.projects.find((found) => found.key === project.key)?.environments ?? [];
  const only = onlyOn(ticket, environments);
  const people = assignees.map((person) => ({
    id: person.id,
    name: context.names.get(person.id) ?? person.handle,
    kind: person.id === context.meId ? ('you' as const) : ('person' as const),
  }));
  return (
    <>
      <span title={project.name}>{key}</span>
      {key.startsWith(`${project.key}-`) ? null : <span>{project.name}</span>}
      <span>{ticket.status.name}</span>
      {only === null ? null : <span>{only}</span>}
      {people.length === 0 ? null : (
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden>
            <Faces people={people} size={21} max={3} />
          </span>
          {peopleLine(assignees, context.meId, context.names)}
        </span>
      )}
    </>
  );
}

export function TicketRow({
  standing,
  why = false,
  context,
}: {
  standing: Standing;
  why?: boolean;
  context: RowContext;
}) {
  const { ticket, step, asks } = standing;
  const said = !step.plain || (why && step.turn === 'nobody');
  const mine = ticket.assignees.some((person) => person.id === context.meId);
  const textDeed = asks !== null || reviewOf(ticket, step, context.seesGithub) !== null;
  return (
    <Row
      data-ticket={ticket.key}
      data-testid="today-row"
      level={<Level value={ticket.severity} />}
      title={glue(headlineText(ticket))}
      to={newsPath(ticket.key)}
      meta={<Meta ticket={ticket} context={context} />}
      stacked={!textDeed}
      actions={
        <>
          {asks === null ? (
            <Deed ticket={ticket} step={step} context={context} />
          ) : (
            <Answer ticket={ticket} question={asks} />
          )}
          <TicketMenu
            ticket={ticket}
            mine={mine}
            workflow={context.workflow}
            admin={context.admin}
            seesGithub={context.seesGithub}
            actions={context.actions}
          />
        </>
      }
    >
      {asks === null ? (
        <p>
          {lately(ticket, context.now)}
          {said ? (
            <>
              {' '}
              <span className={TONES[step.tone]}>
                <StepText text={step.text} pull={context.seesGithub ? ticket.pullRequest : null} />
              </span>
            </>
          ) : null}
        </p>
      ) : (
        <Quoted ticket={ticket} question={asks} meId={context.meId} />
      )}
    </Row>
  );
}
