import { scrollerOf } from '@web/use-list-order.ts';
import { useState } from 'react';
import { flushSync } from 'react-dom';

type Again = () => HTMLElement | null | undefined;

export function useUnderPointer(open: unknown) {
  const [kept, setKept] = useState({ open, room: 0 });
  if (kept.open !== open) setKept({ open, room: 0 });

  const keep = (pressed: HTMLElement, again: Again, change: () => void): void => {
    const before = pressed.getBoundingClientRect().top;
    flushSync(change);
    const gap = () => (again()?.getBoundingClientRect().top ?? before) - before;
    const scroll = () => {
      const now = again();
      if (now != null) scrollerOf(now).scrollBy(0, gap());
    };
    scroll();
    const short = Math.ceil(gap());
    if (short <= 0) return;
    flushSync(() => setKept((now) => ({ ...now, room: now.room + short })));
    scroll();
  };

  return { keep, room: kept.room };
}

export type Keep = ReturnType<typeof useUnderPointer>['keep'];
