import { useEffect, useLayoutEffect, useRef, useState } from 'react';

const SHOWN_PX = 24;

function edgeOfView(): number {
  const box = document.querySelector('[data-comment-box]')?.getBoundingClientRect().top;
  const main = document.getElementById('main')?.getBoundingClientRect().bottom;
  return Math.min(window.innerHeight, ...[box, main].filter((edge) => edge !== undefined));
}

function hasBeenSeen(line: Element): boolean {
  const { top, height } = line.getBoundingClientRect();
  return height > 0 && top + Math.min(height, SHOWN_PX) <= edgeOfView();
}

export function useSeen(line: () => HTMLElement | null, waiting: boolean, seen: () => void): void {
  const latest = useRef({ line, waiting, seen });
  latest.current = { line, waiting, seen };
  const [check] = useState(() => () => {
    const held = latest.current;
    const node = held.waiting ? held.line() : null;
    if (node !== null && hasBeenSeen(node)) held.seen();
  });
  useLayoutEffect(check);
  useEffect(() => {
    document.addEventListener('scroll', check, { capture: true, passive: true });
    window.addEventListener('resize', check);
    return () => {
      document.removeEventListener('scroll', check, true);
      window.removeEventListener('resize', check);
    };
  }, [check]);
}
