import type { Presence } from '@web/presence.ts';

const SIGNS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

export function watchPresence(presence: Presence, page: Window): () => void {
  const touched = () => presence.touched();
  let place = '';
  const moved = (event: PointerEvent) => {
    const next = `${event.screenX} ${event.screenY}`;
    if (next === place) return;
    place = next;
    presence.touched();
  };
  for (const sign of SIGNS) page.addEventListener(sign, touched, { capture: true, passive: true });
  page.addEventListener('pointermove', moved, { capture: true, passive: true });
  page.addEventListener('focus', touched);
  return () => {
    for (const sign of SIGNS) page.removeEventListener(sign, touched, { capture: true });
    page.removeEventListener('pointermove', moved, { capture: true });
    page.removeEventListener('focus', touched);
  };
}
