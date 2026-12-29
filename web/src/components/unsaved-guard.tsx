import { ask } from '@web/bar.ts';
import { UnsavedContext } from '@web/unsaved-work.ts';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useRef } from 'react';
import { useBlocker } from 'react-router';

type Guard = { set: (id: string, dirty: boolean, question?: string) => void; release: () => void };

type Place = { pathname: string; search: string };

const GuardContext = createContext<Guard | null>(null);

export function UnsavedGuard({
  children,
  question = 'Leave without saving?',
  queryViews = false,
}: {
  children: ReactNode;
  question?: string;
  queryViews?: boolean;
}) {
  const dirty = useRef(new Map<string, string | undefined>());
  const blocker = useBlocker(
    useCallback(
      ({ currentLocation, nextLocation }: { currentLocation: Place; nextLocation: Place }) =>
        dirty.current.size > 0 &&
        (currentLocation.pathname !== nextLocation.pathname ||
          (queryViews && currentLocation.search !== nextLocation.search)),
      [queryViews],
    ),
  );

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty.current.size > 0) event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  const asked = useCallback(() => [...dirty.current.values()].find((own) => own !== undefined) ?? question, [question]);

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    return ask(
      asked(),
      {
        name: 'Leave',
        run: () => {
          dirty.current.clear();
          blocker.proceed();
        },
      },
      { name: 'Stay', main: true, escape: true, run: () => blocker.reset() },
    );
  }, [blocker, asked]);

  const place = useContext(UnsavedContext);
  useEffect(() => {
    const work = () => (dirty.current.size === 0 ? null : { question: asked(), leave: () => dirty.current.clear() });
    place.current = work;
    return () => {
      if (place.current === work) place.current = null;
    };
  }, [place, asked]);

  const guard = useMemo(
    (): Guard => ({
      set: (id, changed, own) => {
        if (changed) dirty.current.set(id, own);
        else dirty.current.delete(id);
      },
      release: () => dirty.current.clear(),
    }),
    [],
  );

  return <GuardContext.Provider value={guard}>{children}</GuardContext.Provider>;
}

export function useUnsaved(changed: boolean, question?: string): () => void {
  const guard = useContext(GuardContext);
  const id = useId();
  useEffect(() => {
    guard?.set(id, changed, question);
  }, [guard, id, changed, question]);
  useEffect(() => () => guard?.set(id, false), [guard, id]);
  return useCallback(() => guard?.release(), [guard]);
}
