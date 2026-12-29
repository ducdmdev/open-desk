import type { ClosingTickets } from '@web/api.ts';
import { closingQuestion } from '@web/closing-model.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useState } from 'react';

type Asking = { also?: string | undefined; since?: string | undefined; again?: (() => void) | undefined };

export function useClosingQuestion(values: () => string) {
  const [asked, setAsked] = useState<ClosingTickets | null>(null);
  const question = useQuestionAbout(values);
  const forget = () => setAsked(null);

  const put = (closing: ClosingTickets, close: () => void, { also = '', since, again }: Asking = {}) => {
    setAsked(closing);
    question.put({
      text: `${closingQuestion(closing)}${also}`,
      yes: {
        name: 'Save and close',
        run: () => {
          forget();
          close();
        },
      },
      no: { name: 'Keep editing', main: true, escape: true, run: forget },
      since,
      again,
    });
  };

  const drop = () => {
    question.drop();
    forget();
  };

  return { asked, put, drop, now: question.now, offer: question.offer };
}

export type ClosingQuestion = ReturnType<typeof useClosingQuestion>;
