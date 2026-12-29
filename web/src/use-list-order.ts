import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react';

type Spot = { group: string | null; before: string | null };

type OrderRules = {
  start?: (id: string) => void;
  over?: (id: string, spot: Spot) => void;
  end?: (id: string, spot: Spot | null) => void;
  step: (id: string, by: -1 | 1) => void;
};

const EDGE_TOP = 70;
const EDGE_BOTTOM = 110;
const SCROLL_BY = 9;
const EVERY_MS = 16;
const HEADING = '#';

const STEPS = new Map<string, -1 | 1>([
  ['ArrowUp', -1],
  ['ArrowDown', 1],
]);

function spotAt(box: HTMLElement, id: string, y: number): Spot | null {
  const entries = [...box.querySelectorAll<HTMLElement>('[data-entry]')].filter((entry) => entry.dataset.entry !== id);
  const names = entries.map((entry) => entry.dataset.entry ?? '');
  const below = entries.findIndex((entry) => {
    const { top, height } = (entry.querySelector('[data-entry-head]') ?? entry).getBoundingClientRect();
    return y < top + height / 2;
  });
  const grouped = names.some((name) => name.startsWith(HEADING));
  const found = below === -1 ? names.length : below;
  const at = grouped ? Math.max(1, found) : found;
  const heading = names
    .slice(0, at)
    .reverse()
    .find((name) => name.startsWith(HEADING));
  if (grouped && heading === undefined) return null;
  const after = names[at];
  return {
    group: heading === undefined ? null : heading.slice(HEADING.length),
    before: after === undefined || after.startsWith(HEADING) ? null : after,
  };
}

export function scrollerOf(node: HTMLElement): Element | Window {
  for (let at: HTMLElement | null = node; at !== null; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if ((overflowY === 'auto' || overflowY === 'scroll') && at.scrollHeight > at.clientHeight) return at;
  }
  return window;
}

function rollingBy(y: number): number {
  if (y < EDGE_TOP) return -SCROLL_BY;
  return y > window.innerHeight - EDGE_BOTTOM ? SCROLL_BY : 0;
}

export function useListOrder(box: RefObject<HTMLElement | null>, rules: OrderRules) {
  const [held, setHeld] = useState<string | null>(null);
  const [aim, setAim] = useState<Spot | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const latest = useRef(rules);
  latest.current = rules;

  useEffect(() => () => stop.current?.(), []);

  const focusHandle = (id: string) =>
    requestAnimationFrame(() => box.current?.querySelector<HTMLElement>(`[data-handle="${CSS.escape(id)}"]`)?.focus());

  const press = (id: string) => (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || event.currentTarget.matches(':disabled')) return;
    event.preventDefault();
    event.currentTarget.focus();
    stop.current?.();
    setHeld(id);
    latest.current.start?.(id);
    let y: number | null = null;
    let spot: Spot | null = null;
    const follow = () => {
      const found = box.current === null || y === null ? null : spotAt(box.current, id, y);
      if (found === null) return;
      spot = found;
      setAim((known) => (known?.group === found.group && known.before === found.before ? known : found));
      latest.current.over?.(id, found);
    };
    const move = (moved: PointerEvent) => {
      y = moved.clientY;
      follow();
    };
    const rolling = window.setInterval(() => {
      const by = y === null ? 0 : rollingBy(y);
      if (by === 0 || box.current === null) return;
      scrollerOf(box.current).scrollBy(0, by);
      follow();
    }, EVERY_MS);
    const finish = (placed: Spot | null) => {
      window.clearInterval(rolling);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      stop.current = null;
      setHeld(null);
      setAim(null);
      latest.current.end?.(id, placed);
      focusHandle(id);
    };
    const up = () => finish(spot);
    const cancel = () => finish(null);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    stop.current = cancel;
  };

  const keys = (id: string) => (event: KeyboardEvent) => {
    const by = STEPS.get(event.key);
    if (by === undefined) return;
    event.preventDefault();
    latest.current.step(id, by);
    focusHandle(id);
  };

  return {
    held,
    aim,
    handle: (id: string) => ({ 'data-handle': id, onPointerDown: press(id), onKeyDown: keys(id) }),
  };
}
