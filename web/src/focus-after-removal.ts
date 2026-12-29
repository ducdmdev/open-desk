import { BAR_REGION } from '@web/ui/bar-region.ts';

const CONTROLS = '[data-row], button:not(:disabled), a[href]';

export const COMMENT_BOX = '[data-testid="comment-input"]';

function isLost(active: Element | null, row: Element | null): boolean {
  if (active === null || active === document.body) return true;
  return (row?.contains(active) ?? false) || active.closest(`[${BAR_REGION}]`) !== null;
}

function firstOf(selectors: readonly string[]): HTMLElement | null {
  for (const selector of selectors) {
    const found = document.querySelector<HTMLElement>(selector);
    if (found !== null) return found;
  }
  return null;
}

export function focusAfterRemoval(from: Element | null, ...headings: string[]): () => void {
  const row = from?.closest('li') ?? null;
  const next = row?.nextElementSibling ?? null;
  return () => {
    if (!isLost(document.activeElement, row)) return;
    const control = next?.isConnected === true ? next.querySelector<HTMLElement>(CONTROLS) : null;
    const goal = control ?? firstOf(headings);
    if (goal === null) return;
    if (control === null && goal.tabIndex < 0) goal.tabIndex = -1;
    goal.focus();
  };
}

export function focusInList(from: Element | null, items: string, control: string, fallback: string): () => void {
  const item = from?.closest(items) ?? null;
  const at = item === null ? -1 : [...document.querySelectorAll(items)].indexOf(item);
  return () => {
    const active = document.activeElement;
    if (!isLost(active, item) && active?.getAttribute('role') !== 'dialog') return;
    const next = at === -1 ? null : document.querySelectorAll(items)[at]?.querySelector<HTMLElement>(control);
    (next ?? document.querySelector<HTMLElement>(fallback))?.focus();
  };
}

export const UPLOAD_LINES = '[data-testid="upload-line"]';
export const PAPERCLIP = '[data-testid="attach-files"]';

export function focusHeadingAt(selector: string): void {
  const active = document.activeElement;
  if (active !== null && active !== document.body) return;
  const heading = document.querySelector<HTMLElement>(selector);
  if (heading === null) return;
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}

const AFTER_UNDO = '[data-after-undo] button, b[data-after-undo]';

export function focusAfterUndo(pressed: Element): void {
  if (document.activeElement !== pressed) return;
  document.querySelector<HTMLElement>(AFTER_UNDO)?.focus();
}

export function focusAfterWord(word: HTMLElement | null, box: string): () => void {
  const words = [...(word?.closest('p')?.querySelectorAll<HTMLElement>('[data-word]') ?? [])];
  const next = word === null ? undefined : words[words.indexOf(word) + 1];
  return () => {
    if (document.activeElement !== word && !isLost(document.activeElement, null)) return;
    const goal = next?.isConnected === true ? next : document.querySelector<HTMLElement>(box);
    goal?.focus();
  };
}
