import { MODES } from '@web/theme/neutrals.ts';
import { applyTheme } from '@web/theme/theme.ts';
import axe from 'axe-core';
import { expect } from 'vitest';
import { userEvent } from 'vitest/browser';

const FOCUS_SENTINEL = '[data-radix-focus-guard]';
const BEHIND_A_MODAL = '[data-aria-hidden="true"]';
const CLIPPED = 'elmPartiallyObscured';
const OVERLAPPED = 'bgOverlap';
const STUCK_AT_THE_FOOT = '[data-comment-box]';

function described(rules: readonly axe.Result[], judged: (node: axe.NodeResult) => boolean): string[] {
  return rules.flatMap((rule) =>
    rule.nodes.filter(judged).map((node) => `${rule.id} ${node.target.join(' ')}: ${node.failureSummary ?? ''}`),
  );
}

function moving(animation: Animation): boolean {
  const ends = animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY;
  return ends && (animation.pending || animation.playState === 'running');
}

export async function settled(): Promise<void> {
  for (let waiting = document.getAnimations().filter(moving); waiting.length > 0; ) {
    await Promise.race([
      Promise.all(waiting.map((animation) => animation.finished.catch(() => undefined))),
      new Promise((later) => setTimeout(later, 100)),
    ]);
    waiting = document.getAnimations().filter(moving);
  }
}

export async function findingsWithin(layer: Element): Promise<string[]> {
  await settled();
  const result = await axe.run(layer, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
  });
  return described(result.violations, () => true);
}

function scrollersOf(element: Element): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY;
    if (overflow === 'auto' || overflow === 'scroll') found.push(parent);
  }
  return found;
}

function footTop(element: Element): number {
  const foot = document.querySelector(STUCK_AT_THE_FOOT);
  return foot === null || foot.contains(element) ? Number.POSITIVE_INFINITY : foot.getBoundingClientRect().top;
}

function underTheFoot(element: Element): boolean {
  return element.getBoundingClientRect().bottom > footTop(element);
}

function clippedByAScroller(node: axe.NodeResult): boolean {
  const { element } = node;
  if (element === undefined) return false;
  const inScroller = scrollersOf(element).length > 0;
  return node.any.some(
    (check) =>
      (inScroller && check.data?.messageKey === CLIPPED) ||
      (underTheFoot(element) && check.data?.messageKey === OVERLAPPED),
  );
}

function targetUnderTheFoot(rule: axe.Result, node: axe.NodeResult): boolean {
  return rule.id === 'target-size' && node.element !== undefined && underTheFoot(node.element);
}

function inView(element: Element): boolean {
  const box = element.getBoundingClientRect();
  return [document.documentElement, ...scrollersOf(element)].every((scroller) => {
    const frame = scroller === document.documentElement ? null : scroller.getBoundingClientRect();
    const top = Math.max(0, frame?.top ?? 0);
    const bottom = Math.min(window.innerHeight, frame?.bottom ?? window.innerHeight, footTop(element));
    return box.top >= top && box.bottom <= bottom;
  });
}

async function judgedInView(
  elements: readonly Element[],
  rule: 'color-contrast' | 'target-size',
  block: ScrollLogicalPosition,
): Promise<string[]> {
  const found: string[] = [];
  const places = new Map(
    [document.documentElement, ...elements.flatMap(scrollersOf)].map((scroller) => [scroller, scroller.scrollTop]),
  );
  let waiting = elements;
  while (waiting.length > 0) {
    waiting[0]?.scrollIntoView({ block });
    const shown = waiting.filter(inView);
    const judged = shown.length === 0 ? waiting.slice(0, 1) : shown;
    const again = await axe.run({ include: [...judged] }, { runOnly: [rule], elementRef: true });
    found.push(...described([...again.violations, ...again.incomplete], () => true));
    waiting = waiting.filter((element) => !judged.includes(element));
  }
  for (const [scroller, top] of places) scroller.scrollTop = top;
  return found;
}

export async function contrastOfClipped(
  incomplete: readonly axe.Result[],
): Promise<{ clipped: ReadonlySet<Element>; found: string[] }> {
  const elements = incomplete
    .filter((rule) => rule.id === 'color-contrast')
    .flatMap((rule) => rule.nodes)
    .filter(clippedByAScroller)
    .flatMap((node) => (node.element === undefined ? [] : [node.element]));
  return { clipped: new Set(elements), found: await judgedInView(elements, 'color-contrast', 'start') };
}

export async function findings(): Promise<string[]> {
  await settled();
  const result = await axe.run(
    { include: [['html']], exclude: [[FOCUS_SENTINEL]] },
    {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
      rules: { 'focus-order-semantics': { enabled: true } },
      elementRef: true,
    },
  );
  const open = (node: axe.NodeResult) => node.element?.closest(BEHIND_A_MODAL) == null;
  const { clipped, found } = await contrastOfClipped(
    result.incomplete.map((rule) => ({ ...rule, nodes: rule.nodes.filter(open) })),
  );
  const covered = result.violations.flatMap((rule) =>
    rule.nodes.filter((node) => targetUnderTheFoot(rule, node)).flatMap((node) => node.element ?? []),
  );
  const uncovered = await judgedInView(covered, 'target-size', 'center');
  return [
    ...result.violations.flatMap((rule) => described([rule], (node) => !targetUnderTheFoot(rule, node))),
    ...described(result.incomplete, (node) => open(node) && !(node.element !== undefined && clipped.has(node.element))),
    ...found,
    ...uncovered,
  ];
}

export async function expectFocusHeld(): Promise<void> {
  const dialog = document.querySelector(`[role="dialog"]:not(${BEHIND_A_MODAL} *)`);
  expect(dialog).not.toBeNull();
  for (let step = 0; step < 14; step += 1) {
    await userEvent.tab();
    expect(dialog?.contains(document.activeElement), `focus left the dialog at step ${step}`).toBe(true);
  }
}

export async function inBothModes(): Promise<void> {
  for (const mode of MODES) {
    applyTheme(mode);
    expect(await findings(), mode).toEqual([]);
  }
}

export function placeholderCut(field: Element): number {
  if (!(field instanceof HTMLInputElement)) throw new Error('not a field');
  const style = getComputedStyle(field, '::placeholder');
  const pen = document.createElement('canvas').getContext('2d');
  if (pen === null) throw new Error('no canvas');
  pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  pen.letterSpacing = style.letterSpacing;
  return Math.max(0, pen.measureText(field.placeholder).width - field.clientWidth);
}

export function sideways(): string[] {
  const found: string[] = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth) found.push(`page ${root.scrollWidth - root.clientWidth}`);
  for (const half of document.querySelectorAll('main, [data-testid="panel"]')) {
    if (half.scrollWidth > half.clientWidth) found.push(`${half.tagName} ${half.scrollWidth - half.clientWidth}`);
  }
  for (const layer of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
    const box = layer.getBoundingClientRect();
    const name = layer.getAttribute('data-testid') ?? layer.getAttribute('aria-label') ?? layer.tagName;
    if (box.left < -0.5 || box.right > window.innerWidth + 0.5) found.push(`layer outside ${name}`);
    for (const part of [layer, ...layer.querySelectorAll('*')]) {
      const style = getComputedStyle(part);
      const scrolls = style.overflowX === 'auto' || style.overflowX === 'scroll' || part === layer;
      if (scrolls && part.scrollWidth > part.clientWidth) found.push(`layer scrolls sideways ${name}`);
    }
  }
  return found;
}
