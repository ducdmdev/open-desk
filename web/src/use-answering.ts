import type { TicketDetail } from '@web/api.ts';
import { browserDrafts } from '@web/browser-drafts.ts';
import { answerDraftName, commentDraftName, keepDraft, readDraft } from '@web/draft-store.ts';
import {
  type Aim,
  aimFrom,
  answeredNote,
  type OpenQuestion,
  orderedForReader,
  storedAim,
  targetOf,
} from '@web/question-model.ts';
import { useRefusedDrafts } from '@web/refused-drafts.ts';
import { useRef, useState } from 'react';

export type Answering = {
  target: OpenQuestion | null;
  choices: readonly OpenQuestion[];
  note: string | null;
  choose: (id: string) => void;
  begin: () => void;
  release: () => void;
};

export function useAnswering({
  ticket,
  ticketKey,
  meId,
}: {
  ticket: TicketDetail | null;
  ticketKey: string;
  meId: string;
}): Answering {
  const [storage] = useState(browserDrafts);
  const refused = useRefusedDrafts();
  const name = answerDraftName(meId, ticketKey);
  const [aim, setAim] = useState<Aim>(() => {
    const written = commentDraftName(meId, ticketKey);
    const typed = refused.comment(written)?.text ?? readDraft(storage, written);
    return typed === '' ? undefined : aimFrom(readDraft(storage, name));
  });
  const held = useRef(aim);
  const [picked, setPicked] = useState<string | null>(null);

  const keep = (next: Aim) => {
    held.current = next;
    setAim(next);
    keepDraft(storage, name, storedAim(next));
  };

  const open = ticket === null ? [] : orderedForReader(ticket.questions?.open ?? [], ticket, meId);
  const answered = ticket?.questions?.answered ?? [];
  const target = ticket === null ? null : targetOf({ aim, picked, open, answered, ticket, meId });
  const settled = answered.find((question) => question.id === target?.id);

  return {
    target,
    choices: open,
    note: settled === undefined ? null : answeredNote(settled.answers[0], meId),
    choose: (id) => {
      setPicked(id);
      if (held.current !== undefined) keep(id);
    },
    begin: () => {
      if (held.current === undefined) keep(target?.id ?? null);
    },
    release: () => keep(undefined),
  };
}
