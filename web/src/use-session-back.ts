import { SessionWatchContext } from '@web/session.tsx';
import { useContext, useEffect, useRef } from 'react';

export function useSessionBack(run: () => void): void {
  const watch = useContext(SessionWatchContext);
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    if (watch === null) return undefined;
    let away = watch.snapshot() !== 'open';
    return watch.subscribe(() => {
      const out = watch.snapshot() !== 'open';
      const back = away && !out;
      away = out;
      if (back) latest.current();
    });
  }, [watch]);
}
