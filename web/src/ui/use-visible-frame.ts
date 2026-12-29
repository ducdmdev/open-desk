import { type CSSProperties, useLayoutEffect, useState } from 'react';

export function useVisibleFrame(active: boolean): CSSProperties | undefined {
  const [frame, setFrame] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const view = window.visualViewport;
    if (!active || view === null) return undefined;
    const read = () => setFrame(view.scale > 1 ? undefined : { top: view.offsetTop, height: view.height });
    read();
    view.addEventListener('resize', read);
    view.addEventListener('scroll', read);
    return () => {
      view.removeEventListener('resize', read);
      view.removeEventListener('scroll', read);
    };
  }, [active]);
  return active ? frame : undefined;
}
