import type { DeskPerson, Priority, Severity, TicketDetail, Workflow } from '@web/api.ts';
import { PRIORITIES, SEVERITIES } from '@web/api.ts';
import { hasMoves, StatusMoves } from '@web/components/status-moves.tsx';
import { COMMENT_BOX, focusAfterWord } from '@web/focus-after-removal.ts';
import {
  PEOPLE_LIMIT,
  type PersonChoice,
  peopleChange,
  peopleChoices,
  SEVERITY_HINTS,
} from '@web/ticket-choices-model.ts';
import type { Segment } from '@web/ticket-panel-model.ts';
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from '@web/ui/dropdown-menu.tsx';
import { Face } from '@web/ui/face.tsx';
import { Word } from '@web/ui/word.tsx';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router';

export type PeopleChange = { add: string[]; remove: string[] };

export type TicketWords = {
  move: (status: string) => void;
  severity: (value: Severity | null) => void;
  priority: (value: Priority | null) => void;
  people: (change: PeopleChange) => void;
  takeOutParent: (parent: string) => void;
  unblock: (blocker: string) => void;
};

export type WordContext = {
  ticket: TicketDetail;
  workflow: Workflow;
  admin: boolean;
  meId: string;
  people: readonly DeskPerson[];
  words: TicketWords;
};

export function SeverityItems({
  value,
  onSelect,
}: {
  value: Severity | null | undefined;
  onSelect: (value: Severity | null) => void;
}) {
  return (
    <>
      {SEVERITIES.map((severity) => (
        <DropdownMenuItem
          key={severity}
          checked={value === severity}
          hint={SEVERITY_HINTS[severity]}
          onSelect={() => onSelect(severity)}
        >
          {severity}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem checked={value == null} onSelect={() => onSelect(null)}>
        No severity
      </DropdownMenuItem>
    </>
  );
}

export function PriorityItems({
  value,
  onSelect,
}: {
  value: Priority | null | undefined;
  onSelect: (value: Priority | null) => void;
}) {
  return (
    <>
      {PRIORITIES.map((priority) => (
        <DropdownMenuItem key={priority} checked={value === priority} onSelect={() => onSelect(priority)}>
          {priority}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem checked={value == null} onSelect={() => onSelect(null)}>
        No priority
      </DropdownMenuItem>
    </>
  );
}

export function PeopleItems({
  choices,
  meId,
  onToggle,
}: {
  choices: readonly PersonChoice[];
  meId: string;
  onToggle: (id: string) => void;
}) {
  const full = choices.filter((choice) => choice.chosen).length >= PEOPLE_LIMIT;
  return (
    <>
      {choices.map((choice) => (
        <DropdownMenuItem
          key={choice.id}
          stay
          checked={choice.chosen}
          disabled={choice.off}
          hint={choice.hint ?? undefined}
          onSelect={() => onToggle(choice.id)}
        >
          <Face name={choice.face} kind={choice.id === meId ? 'you' : 'person'} size={22} />
          {choice.name}
        </DropdownMenuItem>
      ))}
      {full ? <DropdownMenuLabel data-testid="people-full">At most {PEOPLE_LIMIT} people.</DropdownMenuLabel> : null}
    </>
  );
}

function PeopleWord({ text, context }: { text: string; context: WordContext }) {
  const { ticket, people, meId, words } = context;
  const current = ticket.assignees.map((person) => person.id);
  const [open, setOpen] = useState<{ before: string[]; chosen: string[] } | null>(null);
  const choices = peopleChoices({
    people,
    assignees: ticket.assignees,
    chosen: open?.chosen ?? current,
    lockedOut: ticket.lockedOut ?? [],
    meId,
  });
  const toggle = (id: string) =>
    setOpen((state) =>
      state === null
        ? state
        : {
            ...state,
            chosen: state.chosen.includes(id) ? state.chosen.filter((held) => held !== id) : [...state.chosen, id],
          },
    );
  return (
    <Word
      what="who is on it"
      open={open !== null}
      onOpenChange={(next) => {
        if (next) return setOpen({ before: current, chosen: current });
        if (open !== null) {
          const change = peopleChange(open.before, open.chosen);
          if (change.add.length + change.remove.length > 0) words.people(change);
        }
        setOpen(null);
      }}
      items={<PeopleItems choices={choices} meId={meId} onToggle={toggle} />}
    >
      {text}
    </Word>
  );
}

function RelationWord({ text, what, onTakeOut }: { text: string; what: string; onTakeOut: () => void }) {
  const navigate = useNavigate();
  const word = useRef<HTMLButtonElement>(null);
  const leaving = useRef(false);
  return (
    <Word
      ref={word}
      what={what}
      onCloseAutoFocus={(event) => {
        if (!leaving.current) return;
        leaving.current = false;
        event.preventDefault();
        const refocus = focusAfterWord(word.current, COMMENT_BOX);
        word.current?.focus();
        onTakeOut();
        window.setTimeout(refocus, 0);
      }}
      items={
        <>
          <DropdownMenuItem onSelect={() => void navigate(`/tickets/${text}`)}>Open {text}</DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              leaving.current = true;
            }}
          >
            Take it out
          </DropdownMenuItem>
        </>
      }
    >
      {text}
    </Word>
  );
}

export function TicketWord({ segment, context }: { segment: Segment; context: WordContext }) {
  const { ticket, workflow, admin, words } = context;
  const { text } = segment;
  switch (segment.word) {
    case 'status':
      if (!hasMoves(workflow, ticket, admin)) {
        return (
          <b className="text-deep-on" tabIndex={-1} data-after-undo="">
            {text}
          </b>
        );
      }
      return (
        <span data-after-undo="">
          <Word
            what="the status"
            items={<StatusMoves workflow={workflow} ticket={ticket} admin={admin} onMove={words.move} />}
          >
            {text}
          </Word>
        </span>
      );
    case 'severity':
      return (
        <Word what="the severity" items={<SeverityItems value={ticket.severity} onSelect={words.severity} />}>
          {text}
        </Word>
      );
    case 'priority':
      return (
        <Word what="the priority" items={<PriorityItems value={ticket.priority} onSelect={words.priority} />}>
          {text}
        </Word>
      );
    case 'people':
      return <PeopleWord text={text} context={context} />;
    case 'parent':
      return <RelationWord text={text} what="the parent" onTakeOut={() => words.takeOutParent(text)} />;
    case 'blocker':
      return <RelationWord text={text} what="the blocker" onTakeOut={() => words.unblock(text)} />;
    default:
      return <b className="text-deep-on">{text}</b>;
  }
}
