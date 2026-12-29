import type { Place } from '@web/view-memory.ts';

function side(): HTMLElement | null {
  return document.getElementById('main');
}

export function readPlace(): Place {
  return { main: side()?.scrollTop ?? 0, window: window.scrollY };
}

export function applyPlace(place: Place): void {
  const main = side();
  if (main !== null) main.scrollTop = place.main;
  window.scrollTo(0, place.window);
}

export function watchPlace(moved: () => void): () => void {
  const main = side();
  window.addEventListener('scroll', moved, { passive: true });
  main?.addEventListener('scroll', moved, { passive: true });
  return () => {
    window.removeEventListener('scroll', moved);
    main?.removeEventListener('scroll', moved);
  };
}
