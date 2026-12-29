import { useEffect, useRef } from 'react';

type Asked = { at: number; from: Element };

export function useNewRows<T extends HTMLElement>(shown: number, follows: 'always' | 'removed') {
  const list = useRef<T>(null);
  const asked = useRef<Asked | null>(null);

  useEffect(() => {
    const held = asked.current;
    if (held === null || shown <= held.at) return;
    asked.current = null;
    if (follows === 'removed' && held.from.isConnected) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active !== held.from) return;
    list.current?.querySelectorAll<HTMLElement>('[data-row]')[held.at]?.focus();
  }, [shown, follows]);

  const note = (from: Element | null) => {
    asked.current = from !== null && from === document.activeElement ? { at: shown, from } : null;
  };

  return { list, note };
}
