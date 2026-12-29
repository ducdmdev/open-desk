import { type RefObject, useEffect, useRef } from 'react';
import { useLocation } from 'react-router';

const HEADING = 'h1';
const PAGE_PARTS = '[data-page]';
const LAYERS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

function focusHeading(container: HTMLElement, focused?: (heading: HTMLElement) => void): () => void {
  let observer: MutationObserver | null = null;
  const settled = (): boolean => {
    const active = document.activeElement;
    if (active?.closest(LAYERS) != null) return false;
    if (active?.closest(PAGE_PARTS) != null) return true;
    const heading = container.querySelector(HEADING);
    if (!(heading instanceof HTMLElement)) return false;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    focused?.(heading);
    return true;
  };
  const stop = () => {
    observer?.disconnect();
    document.removeEventListener('focusin', again);
  };
  const again = () => {
    if (settled()) stop();
  };
  const timer = window.setTimeout(() => {
    if (settled()) return;
    observer = new MutationObserver(again);
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('focusin', again);
  }, 0);
  return () => {
    window.clearTimeout(timer);
    stop();
  };
}

function onceGone(from: Element, then: () => void): void {
  const observer = new MutationObserver(() => {
    if (from.isConnected) return;
    observer.disconnect();
    then();
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

function keptOn(heading: HTMLElement): void {
  onceGone(heading, () => {
    if (document.activeElement === document.body) focusHeading(document.body, keptOn);
  });
}

export function focusHeadingOnceGone(from: Element): void {
  onceGone(from, () => focusHeading(document.body, keptOn));
}

export function focusingHeading(act: () => void): (event: { currentTarget: Element }) => void {
  return ({ currentTarget }) => {
    focusHeadingOnceGone(currentTarget);
    act();
  };
}

export function sectionHeading(from: Element): Element | null | undefined {
  return from.closest('section')?.querySelector('h2');
}

export function menuOf(from: Element): Element | null {
  return from.closest('[role="menu"]');
}

export function focusingNear(
  near: (from: Element) => Element | null | undefined,
  act?: () => void,
): (event: { currentTarget: EventTarget | null }) => void {
  return ({ currentTarget }) => {
    if (!(currentTarget instanceof Element)) return;
    const goal = near(currentTarget);
    onceGone(currentTarget, () => {
      if (!(goal instanceof HTMLElement) || !goal.isConnected || document.activeElement !== document.body) return;
      if (goal.tabIndex < 0) goal.tabIndex = -1;
      goal.focus();
    });
    act?.();
  };
}

export function useViewFocus(view: string): void {
  const shown = useRef(view);
  useEffect(() => {
    if (shown.current === view) return undefined;
    shown.current = view;
    window.scrollTo(0, 0);
    for (const part of document.querySelectorAll('main, [data-testid="panel"]')) part.scrollTop = 0;
    return focusHeading(document.body);
  }, [view]);
}

export function usePageFocus(container: RefObject<HTMLElement | null>): void {
  const { pathname, hash } = useLocation();
  const previous = useRef(pathname);
  const stop = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (previous.current === pathname) return;
    previous.current = pathname;
    stop.current?.();
    stop.current = hash !== '' || container.current === null ? null : focusHeading(container.current);
  }, [pathname, hash, container]);

  useEffect(() => () => stop.current?.(), []);
}
