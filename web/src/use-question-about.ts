import { type Act, ask, failed, offer as offered } from '@web/bar.ts';
import { useEffect, useRef } from 'react';

type Question = {
  text: string;
  yes: Act;
  no: Act;
  subject?: string | undefined;
  since?: string | undefined;
  again?: (() => void) | undefined;
  conflict?: boolean | undefined;
};

type Standing = { moved: () => boolean; leave: () => void };

export function useQuestionAbout(values: (subject: string) => string) {
  const latest = useRef(values);
  latest.current = values;
  const standing = useRef<Standing | null>(null);
  const left = useRef(false);

  const now = (subject = '') => latest.current(subject);

  const drop = () => {
    const held = standing.current;
    standing.current = null;
    held?.leave();
  };

  useEffect(() => {
    if (standing.current?.moved() === true) drop();
  });

  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      standing.current?.leave();
      standing.current = null;
    };
  }, []);

  const put = ({ text, yes, no, subject = '', since = now(subject), again, conflict = false }: Question) => {
    drop();
    const moved = () => now(subject) !== since;
    const without = no.escape === true ? no.run : () => undefined;
    if (left.current || moved()) return without();
    const answered = (run: () => void) => () => {
      standing.current = null;
      run();
    };
    const late = () => {
      without();
      again?.();
    };
    const dismiss = (conflict ? offered : ask)(
      text,
      { ...yes, run: answered(() => (moved() ? late() : yes.run())) },
      { ...no, run: answered(no.run) },
    );
    standing.current = {
      moved,
      leave: () => {
        dismiss();
        without();
      },
    };
  };

  const offer = (text: string, ...acts: Act[]) => {
    drop();
    if (left.current) failed(text);
    else standing.current = { moved: () => false, leave: offered(text, ...acts) };
  };

  return { now, put, drop, offer };
}
