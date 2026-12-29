import type { TicketDetail } from '@web/api.ts';
import { useCallback, useRef, useState } from 'react';

export type DetailChange = (ticket: TicketDetail) => TicketDetail;

type Held = { id: number; change: DetailChange };

export function useAtOnce() {
  const [held, setHeld] = useState<readonly Held[]>([]);
  const count = useRef(0);
  const atOnce = useCallback((_key: string, change: DetailChange) => {
    count.current += 1;
    const id = count.current;
    setHeld((current) => [...current, { id, change }]);
    return () => setHeld((current) => current.filter((entry) => entry.id !== id));
  }, []);
  const apply = (ticket: TicketDetail): TicketDetail => held.reduce((shown, { change }) => change(shown), ticket);
  return { atOnce, apply, changing: held.length > 0 };
}
