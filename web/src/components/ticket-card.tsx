import type { OverviewProject, Ticket, Workflow } from '@web/api.ts';
import { cardFacts } from '@web/card-model.ts';
import { BreakableText } from '@web/components/breakable-text.tsx';
import { Level } from '@web/components/level.tsx';
import { hasMoves, StatusMoves } from '@web/components/status-moves.tsx';
import { nowIso } from '@web/format.ts';
import { nextStep, type StepTone } from '@web/next-step-model.ts';
import { glue, number } from '@web/say.ts';
import { cn } from '@web/ui/cn.ts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@web/ui/dropdown-menu.tsx';
import { Faces } from '@web/ui/face.tsx';
import { memo } from 'react';
import { Link } from 'react-router';

export const TICKET_MIME = 'text/x-desk-ticket';

export type CardContext = {
  meId: string;
  seesGithub: boolean;
  admin: boolean;
  workflow: Workflow;
  names: ReadonlyMap<string, { name: string }>;
  environments: ReadonlyMap<string, OverviewProject['environments']>;
};

const TONES: Readonly<Record<StepTone, string | undefined>> = {
  bad: 'text-danger-ink',
  warn: 'text-warning-ink',
  good: 'text-success-ink',
  calm: undefined,
};

function CardMove({
  ticket,
  context,
  pending,
  onMove,
}: {
  ticket: Ticket;
  context: CardContext;
  pending: boolean;
  onMove: (ticket: Ticket, status: string) => void;
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Move ${ticket.key}`}
          disabled={pending}
          data-testid={`move-menu-${ticket.key}`}
          data-word
          className="hit-target inline-flex h-6 cursor-pointer items-center rounded-entry border-y-2 border-transparent bg-surface-active bg-clip-padding px-2.25 text-sm font-semibold text-ink underline decoration-2 decoration-accent-line underline-offset-4 shadow-float hover:bg-line disabled:cursor-wait disabled:text-ink-disabled data-[state=open]:bg-line pointer-coarse:h-9 pointer-coarse:border-y-0 pointer-coarse:shadow-none max-tablet:pointer-coarse:bg-transparent max-tablet:pointer-coarse:px-0 max-tablet:pointer-coarse:text-accent-ink"
        >
          Move
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <StatusMoves
          workflow={context.workflow}
          ticket={ticket}
          admin={context.admin}
          onMove={(status) => onMove(ticket, status)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const TicketCard = memo(function TicketCard({
  ticket,
  context,
  pending,
  onDrag,
  onMove,
}: {
  ticket: Ticket;
  context: CardContext;
  pending: boolean;
  onDrag: (ticket: Ticket | null) => void;
  onMove: (ticket: Ticket, status: string) => void;
}) {
  const facts = cardFacts(ticket, context.environments.get(ticket.project.key));
  const reader = { id: context.meId, seesGithub: context.seesGithub };
  const step = nextStep(ticket, reader, context.workflow, nowIso());
  const people = ticket.assignees.map((person) => ({
    id: person.id,
    name: context.names.get(person.id)?.name ?? person.handle,
    kind: person.id === context.meId ? ('you' as const) : ('person' as const),
  }));
  const to = `/tickets/${ticket.key}`;
  return (
    <li
      draggable={!pending}
      onDragStart={(event) => {
        event.dataTransfer.setData(TICKET_MIME, ticket.key);
        event.dataTransfer.effectAllowed = 'move';
        onDrag(ticket);
      }}
      onDragEnd={() => onDrag(null)}
      data-testid="ticket-card"
      data-ticket={ticket.key}
      data-key={ticket.key}
      aria-busy={pending || undefined}
      className={cn(
        'group/card relative grid grid-cols-[minmax(0,1fr)_auto] content-start gap-x-2.5 gap-y-0.75 rounded-control bg-surface-page px-3 pt-2.25 pb-3 hover:shadow-[0_0_0_2px_var(--accent-line)] has-[[data-row]:focus-visible]:outline-[2.5px] has-[[data-row]:focus-visible]:-outline-offset-[2.5px] has-[[data-row]:focus-visible]:outline-accent-line has-[[data-row]:focus-visible]:outline-solid',
        pending ? 'cursor-wait' : 'cursor-grab active:cursor-grabbing',
      )}
    >
      <Link
        to={to}
        data-row
        data-testid="card-title"
        draggable={false}
        title={facts.headline}
        className="col-start-1 line-clamp-3 min-w-0 text-base leading-[1.35] font-semibold text-ink-strong wrap-anywhere after:absolute after:inset-0 after:rounded-control focus-visible:outline-none"
      >
        <BreakableText text={glue(facts.headline)} />
      </Link>
      <p className="col-start-1 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-sm text-ink-quiet">
        <Level value={ticket.severity} />
        <Link
          to={to}
          tabIndex={-1}
          draggable={false}
          title={ticket.project.name}
          data-testid="card-key"
          className="hit-target z-1 whitespace-nowrap underline-offset-3 hover:underline"
        >
          {ticket.key}
        </Link>
        {facts.project === null ? null : <span data-testid="project-chip">{facts.project}</span>}
        {facts.only === null ? null : <span>{facts.only}</span>}
        {facts.today === 0 ? null : (
          <span data-testid="card-errors" className="whitespace-nowrap">
            {glue(`${number(facts.today)} in 24 h`)}
          </span>
        )}
        <span data-testid="card-step" className={TONES[step.tone]}>
          {glue(step.short)}
        </span>
      </p>
      {people.length === 0 ? null : (
        <Link
          to={to}
          tabIndex={-1}
          draggable={false}
          data-testid="card-faces"
          className="relative z-1 col-start-2 row-span-2 row-start-1 flex self-end max-tablet:row-end-2 max-tablet:self-start"
        >
          <Faces people={people} />
        </Link>
      )}
      {hasMoves(context.workflow, ticket, context.admin) ? (
        <div className="pointer-events-none absolute right-2 bottom-0 z-2 translate-y-1/2 opacity-0 group-hover/card:pointer-events-auto group-hover/card:opacity-100 group-has-[:focus-visible]/card:pointer-events-auto group-has-[:focus-visible]/card:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:static pointer-coarse:col-span-full pointer-coarse:row-start-3 pointer-coarse:translate-y-0 pointer-coarse:justify-self-start pointer-coarse:opacity-100">
          <CardMove ticket={ticket} context={context} pending={pending} onMove={onMove} />
        </div>
      ) : null}
    </li>
  );
});
