import { scrollerOf } from '@web/use-list-order.ts';
import { Component } from 'react';

const LINES = '[data-lines] > *';
const PICTURES = '[data-lines] img';
const DECORATION = '[aria-hidden="true"]';
const ONE_PIECE = 'figure, svg';
const LEAST_SEEN = 8;
const FIELD = 'input, textarea, select, [contenteditable]';
const ACTS = ['wheel', 'pointerdown', 'keydown', 'input', 'touchmove'];
const REST_MS = 200;
const TYPING_REST_MS = 1_000;

type Reader = { busy: () => boolean; stop: () => void };

type Side = 'top' | 'bottom';

type Mark = { node: Element; line: number; side: Side; was: number };

type Place = {
  scroller: Element | Window;
  offset: number;
  lines: readonly Element[];
  read: Mark;
  words: string;
  others: readonly Mark[];
};

function watchReader(): Reader {
  let moving = 0;
  let typing = 0;
  let touching = false;
  const moved = () => {
    window.clearTimeout(moving);
    moving = window.setTimeout(() => {
      moving = 0;
    }, REST_MS);
  };
  const typed = () => {
    window.clearTimeout(typing);
    typing = window.setTimeout(() => {
      typing = 0;
    }, TYPING_REST_MS);
  };
  const acted = ({ type, target }: Event) => {
    const written = type === 'keydown' || type === 'input';
    if (written && target instanceof Element && target.closest(FIELD) !== null) typed();
    else moved();
  };
  const scrolled = () => {
    if (moving !== 0) moved();
  };
  const touched = ({ target }: Event) => {
    touching = true;
    const lifted = () => {
      touching = false;
      moved();
    };
    target?.addEventListener('touchend', lifted, { once: true });
    target?.addEventListener('touchcancel', lifted, { once: true });
  };
  const options = { capture: true, passive: true };
  for (const act of ACTS) window.addEventListener(act, acted, options);
  window.addEventListener('scroll', scrolled, options);
  window.addEventListener('touchstart', touched, options);
  return {
    busy: () => touching || moving !== 0 || typing !== 0,
    stop: () => {
      for (const act of ACTS) window.removeEventListener(act, acted, options);
      window.removeEventListener('scroll', scrolled, options);
      window.removeEventListener('touchstart', touched, options);
      window.clearTimeout(moving);
      window.clearTimeout(typing);
    },
  };
}

function boxed(node: Element): boolean {
  if (node.getClientRects().length === 0 || node.matches(DECORATION)) return false;
  const { display, position } = getComputedStyle(node);
  return position !== 'absolute' && position !== 'fixed' && !display.startsWith('inline');
}

function partsOf(node: Element): Element[] {
  return [...node.children].flatMap((part) => (getComputedStyle(part).display === 'contents' ? partsOf(part) : [part]));
}

function holderOf(node: Element): Element | null {
  const parent = node.parentElement;
  if (parent === null) return null;
  return getComputedStyle(parent).display === 'contents' ? holderOf(parent) : parent;
}

function seen(box: DOMRect, edge: number): boolean {
  return box.bottom > edge + LEAST_SEEN;
}

function showsItsOwn(node: Element, edge: number): boolean {
  if (node.childNodes.length === 0) return true;
  const range = document.createRange();
  return [...node.childNodes].some((child) => {
    if (child instanceof Element) {
      return getComputedStyle(child).display.startsWith('inline') && seen(child.getBoundingClientRect(), edge);
    }
    if ((child.textContent ?? '').trim() === '') return false;
    range.selectNodeContents(child);
    return seen(range.getBoundingClientRect(), edge);
  });
}

function standingAt(node: Element, edge: number): Element | null {
  if (!boxed(node)) return null;
  const box = node.getBoundingClientRect();
  if (!seen(box, edge) || box.top >= window.innerHeight) return null;
  if (box.top >= edge || node.matches(ONE_PIECE)) return node;
  for (const part of partsOf(node)) {
    const found = standingAt(part, edge);
    if (found !== null) return found;
  }
  return showsItsOwn(node, edge) ? node : null;
}

function wordsOf(node: Node): string {
  if (node instanceof Element && node.matches(DECORATION)) return '';
  return node.childNodes.length === 0 ? (node.textContent ?? '') : [...node.childNodes].map(wordsOf).join('');
}

function markOf(node: Element, line: number, side: Side): Mark {
  return { node, line, side, was: node.getBoundingClientRect()[side] };
}

function around(lines: readonly Element[], at: number, read: Element, edge: number): Mark[] {
  const line = lines[at];
  const after: Element[] = [];
  const before: Element[] = [];
  const holders: Element[] = [];
  for (let node = read; node !== line; ) {
    const holder = holderOf(node);
    if (holder === null) break;
    const parts = partsOf(holder);
    const index = parts.indexOf(node);
    after.push(...parts.slice(index + 1).filter(boxed));
    before.push(...parts.slice(0, index).reverse().filter(boxed));
    holders.push(holder);
    node = holder;
  }
  const inside = line !== undefined && line.getBoundingClientRect().top < edge;
  const below = inside ? lines.slice(at + 1).map((next, index) => markOf(next, at + 1 + index, 'top')) : [];
  const above = lines.slice(0, at).map((previous, index) => markOf(previous, index, 'bottom'));
  return [
    ...(inside ? after.map((node) => markOf(node, at, 'top')) : []),
    ...below,
    ...before.map((node) => markOf(node, at, 'bottom')),
    ...above.reverse(),
    ...holders.map((node) => markOf(node, at, 'top')),
  ];
}

function offsetOf(scroller: Element | Window): number {
  return scroller instanceof Element ? scroller.scrollTop : window.scrollY;
}

function placeNow(): Place | null {
  const lines = [...document.querySelectorAll<HTMLElement>(LINES)];
  const [first] = lines;
  if (first === undefined) return null;
  const scroller = scrollerOf(first);
  const edge = scroller instanceof Element ? scroller.getBoundingClientRect().top : 0;
  if (first.getBoundingClientRect().top >= edge) return null;
  for (const [at, line] of lines.entries()) {
    const read = standingAt(line, edge);
    if (read === null) continue;
    const offset = offsetOf(scroller);
    return {
      scroller,
      offset,
      lines,
      read: markOf(read, at, 'top'),
      words: wordsOf(read),
      others: around(lines, at, read, edge),
    };
  }
  return null;
}

function stayed(lines: readonly Element[], index: number): boolean {
  const line = lines[index];
  if (line === undefined || !line.isConnected) return false;
  const next = lines[index + 1];
  if (next === undefined || !next.isConnected) return true;
  return (line.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function readNow({ lines, read, words }: Place): Element | null {
  if (!stayed(lines, read.line)) return null;
  const { node } = read;
  if (node.isConnected && wordsOf(node) === words) return node;
  const alike = words === '' ? [] : [...(lines[read.line]?.querySelectorAll(node.tagName) ?? [])];
  return alike.find((other) => wordsOf(other) === words) ?? (node.isConnected ? node : null);
}

function driftOf(place: Place): number {
  const read = readNow(place);
  if (read !== null) return read.getBoundingClientRect().top - place.read.was;
  const mark = place.others.find((other) => other.node.isConnected && stayed(place.lines, other.line));
  return mark === undefined ? 0 : mark.node.getBoundingClientRect()[mark.side] - mark.was;
}

function shift(scroller: Element | Window, by: number): void {
  if (Math.abs(by) >= 1) scroller.scrollBy({ top: by, behavior: 'instant' });
}

export class ReadingPlace extends Component<object, unknown, Place | null> {
  private reader: Reader | null = null;

  private kept: Place | null = null;

  private rest = 0;

  override componentDidMount(): void {
    this.reader = watchReader();
    window.addEventListener('scroll', this.scrolled, { capture: true, passive: true });
    document.addEventListener('load', this.loaded, true);
    this.keep();
  }

  override componentWillUnmount(): void {
    this.reader?.stop();
    window.removeEventListener('scroll', this.scrolled, true);
    document.removeEventListener('load', this.loaded, true);
    window.clearTimeout(this.rest);
  }

  override getSnapshotBeforeUpdate(): Place | null {
    return this.reader?.busy() === false ? placeNow() : null;
  }

  override componentDidUpdate(_props: object, _state: unknown, place?: Place | null): void {
    if (place != null) shift(place.scroller, driftOf(place));
    this.keep();
  }

  private keep = (): void => {
    this.kept = document.querySelector(PICTURES) === null ? null : placeNow();
  };

  private scrolled = (): void => {
    window.clearTimeout(this.rest);
    this.rest = window.setTimeout(this.keep, REST_MS);
  };

  private loaded = ({ target }: Event): void => {
    const place = this.kept;
    if (place === null || this.reader?.busy() !== false) return;
    if (!(target instanceof HTMLImageElement) || target.closest('[data-lines]') === null) return;
    const drift = driftOf(place);
    if (offsetOf(place.scroller) !== place.offset) return;
    shift(place.scroller, drift);
    this.keep();
  };

  override render(): null {
    return null;
  }
}
