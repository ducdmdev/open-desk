import { useCallback, useEffect, useRef } from 'react';

const INPUT = ['pointerdown', 'keydown'] as const;

export function usePointedLast(): () => boolean {
  const pointed = useRef(false);
  useEffect(() => {
    const note = (event: Event) => {
      pointed.current = event.type === 'pointerdown';
    };
    for (const name of INPUT) document.addEventListener(name, note, true);
    return () => {
      for (const name of INPUT) document.removeEventListener(name, note, true);
    };
  }, []);
  return useCallback(() => pointed.current, []);
}
