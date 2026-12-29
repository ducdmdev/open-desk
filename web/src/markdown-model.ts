import { safeExternalUrl } from '@web/board-model.ts';
import type { Told } from '@web/story-beat.ts';

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold'; parts: Inline[] }
  | { kind: 'link'; href: string; parts: Inline[] };

type ListBlock = { kind: 'list'; ordered: boolean; start: number; items: Block[][] };

export type Block =
  | { kind: 'text'; parts: Inline[] }
  | { kind: 'heading'; parts: Inline[] }
  | { kind: 'code'; text: string }
  | ListBlock;

type Token = Inline | { kind: 'mark'; opens: boolean; closes: boolean };

type Reading = { links: boolean; cut: boolean };

const CANDIDATE = /`+|\*+|\[|https:\/\//g;
const LINK = /\[((?:[^[\]\n`]|`[^`\n]*`)+)\]\((https:\/\/[^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)\)/y;
const ADDRESS = /https:\/\/[^\s<>"'`|]+/y;
const SCHEME = 'https://';

function codeEnds(text: string): ReadonlyMap<number, number> {
  const runs = [...text.matchAll(/`+/g)].reverse();
  const later = new Map<number, number>();
  const ends = new Map<number, number>();
  for (const run of runs) {
    const end = later.get(run[0].length);
    if (end !== undefined) ends.set(run.index, end);
    later.set(run[0].length, run.index);
  }
  return ends;
}

function unpadded(text: string): string {
  const padded = text.startsWith(' ') && text.endsWith(' ') && text.trim() !== '';
  return padded ? text.slice(1, -1) : text;
}

function count(text: string, sign: string): number {
  return text.split(sign).length - 1;
}

function trimmedAddress(address: string): string {
  const spare = { ')': count(address, ')') - count(address, '('), ']': count(address, ']') - count(address, '[') };
  let end = address.length;
  while (end > 0) {
    const last = address.charAt(end - 1);
    if (last === ')' || last === ']') {
      if (spare[last] <= 0) break;
      spare[last] -= 1;
    } else if (!'.,;:!?*'.includes(last)) break;
    end -= 1;
  }
  return address.slice(0, end);
}

type Found = { end: number; token: Inline };

function linkAt(text: string, at: number, reading: Reading): Found | null {
  LINK.lastIndex = at;
  const found = LINK.exec(text);
  const href = safeExternalUrl(found?.[2]);
  if (found === null || href === null) return null;
  const parts = readInline(found[1] ?? '', { ...reading, links: false });
  return { end: at + found[0].length, token: { kind: 'link', href, parts } };
}

function addressAt(text: string, at: number): Found | null {
  if (/[\p{L}\p{N}]/u.test(text.charAt(at - 1))) return null;
  ADDRESS.lastIndex = at;
  const address = trimmedAddress(ADDRESS.exec(text)?.[0] ?? '');
  const href = address.length > SCHEME.length ? safeExternalUrl(address) : null;
  if (href === null) return null;
  return { end: at + address.length, token: { kind: 'link', href, parts: [{ kind: 'text', text: address }] } };
}

function markAt(text: string, at: number): Token {
  const solid = (sign: string) => sign !== '' && !/\s/.test(sign);
  return { kind: 'mark', opens: solid(text.charAt(at + 2)), closes: solid(text.charAt(at - 1)) };
}

function tokensOf(text: string, reading: Reading): Token[] {
  const ends = codeEnds(text);
  const tokens: Token[] = [];
  let plain = 0;
  const take = (at: number, end: number, token: Token | null) => {
    if (at > plain) tokens.push({ kind: 'text', text: text.slice(plain, at) });
    if (token !== null) tokens.push(token);
    plain = end;
  };
  for (const match of text.matchAll(CANDIDATE)) {
    const at = match.index;
    const [sign] = match;
    if (at < plain) continue;
    if (sign.startsWith('`')) {
      const end = ends.get(at);
      if (end !== undefined) {
        take(at, end + sign.length, { kind: 'code', text: unpadded(text.slice(at + sign.length, end)) });
      } else if (reading.cut) take(at, at + sign.length, null);
    } else if (sign === '**') take(at, at + 2, markAt(text, at));
    else if (reading.links && (sign === '[' || sign === SCHEME)) {
      const found = sign === '[' ? linkAt(text, at, reading) : addressAt(text, at);
      if (found !== null) take(at, found.end, found.token);
    }
  }
  take(text.length, text.length, null);
  return tokens;
}

function joined(parts: readonly Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (part.kind === 'text' && part.text === '') continue;
    if (part.kind === 'text' && last?.kind === 'text') {
      out[out.length - 1] = { kind: 'text', text: last.text + part.text };
    } else out.push(part);
  }
  return out;
}

function paired(tokens: readonly Token[], reading: Reading): Inline[] {
  const out: Inline[] = [];
  let open: number | null = null;
  for (const token of tokens) {
    if (token.kind !== 'mark') {
      out.push(token);
    } else if (open !== null && token.closes && out.length > open + 1) {
      out.push({ kind: 'bold', parts: joined(out.splice(open).slice(1)) });
      open = null;
    } else {
      if (token.opens) open = out.length;
      out.push({ kind: 'text', text: reading.cut ? '' : '**' });
    }
  }
  return joined(out);
}

function readInline(text: string, reading: Reading): Inline[] {
  return paired(tokensOf(text, reading), reading);
}

export function inlineOf(text: string): Inline[] {
  return readInline(text, { links: true, cut: false });
}

const FENCE = /^([ \t]*)(?:(`{3,})[^`]*|(~{3,}).*)$/;
const CLOSING = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}[ \t]+/;
const ITEM = /^([ \t]*)([-*]|\d{1,9}[.)])[ \t]+(\S.*)$/;
const RULE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

function columns(line: string): number {
  const space = /^[ \t]*/.exec(line)?.[0] ?? '';
  return space.length + 3 * count(space, '\t');
}

type Fence = { indent: number; lines: string[]; end: number };

function fenceAt(lines: readonly string[], at: number): Fence | null {
  const found = FENCE.exec(lines[at] ?? '');
  if (found === null) return null;
  const marks = found[2] ?? found[3] ?? '';
  const end = lines.findIndex((line, index) => {
    const closing = index > at ? CLOSING.exec(line)?.[1] : undefined;
    return closing?.startsWith(marks) === true;
  });
  if (end === -1) return null;
  const indent = columns(found[0]);
  const margin = new RegExp(`^[ \\t]{0,${indent}}`);
  return { indent, lines: lines.slice(at + 1, end).map((line) => line.replace(margin, '')), end };
}

function headingOf(line: string): string | null {
  const found = HEADING.exec(line);
  if (found === null) return null;
  const words = line
    .slice(found[0].length)
    .trimEnd()
    .replace(/[ \t]#+$/, '')
    .trim();
  return words === '' ? null : words;
}

type Open = { indent: number; list: ListBlock };

type Writing = { reading: Reading; root: Block[]; open: Open[]; paragraph: string[]; into: Block[] };

function flush(writing: Writing): void {
  if (writing.paragraph.length === 0) return;
  writing.into.push({ kind: 'text', parts: readInline(writing.paragraph.join('\n'), writing.reading) });
  writing.paragraph = [];
}

function itemOf({ open, root }: Writing): Block[] {
  return open.at(-1)?.list.items.at(-1) ?? root;
}

function holderOf(writing: Writing, indent: number): Block[] {
  while (writing.open.length > 0 && indent <= (writing.open.at(-1)?.indent ?? 0)) writing.open.pop();
  return itemOf(writing);
}

function addItem(writing: Writing, found: RegExpExecArray): boolean {
  const [, space = '', marker = '', words = ''] = found;
  const ordered = /\d/.test(marker);
  const start = ordered ? Number.parseInt(marker, 10) : 1;
  const { open } = writing;
  if (ordered && start !== 1 && open.length === 0 && writing.paragraph.length > 0) return false;
  flush(writing);
  const indent = columns(space);
  while (indent < (open.at(-1)?.indent ?? 0)) open.pop();
  const level = open.at(-1);
  const nested = level !== undefined && indent >= level.indent + 2;
  if (level !== undefined && !nested && level.list.ordered === ordered) level.list.items.push([]);
  else {
    if (!nested) open.pop();
    const list: ListBlock = { kind: 'list', ordered, start, items: [[]] };
    itemOf(writing).push(list);
    open.push({ indent, list });
  }
  writing.into = itemOf(writing);
  writing.paragraph = [words];
  return true;
}

function addLine(writing: Writing, line: string): void {
  const indent = columns(line);
  const level = writing.open.at(-1);
  const goesOn = writing.paragraph.length > 0 && (level === undefined || indent > level.indent);
  if (!goesOn) {
    flush(writing);
    writing.into = holderOf(writing, indent);
  }
  writing.paragraph.push(writing.open.length === 0 ? line : line.trimStart());
}

function readBlocks(text: string, reading: Reading): Block[] {
  const lines = text.split(/\r\n?|\n/);
  const root: Block[] = [];
  const writing: Writing = { reading, root, open: [], paragraph: [], into: root };
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? '';
    if (line.trim() === '') {
      flush(writing);
      continue;
    }
    const fence = fenceAt(lines, at);
    if (fence !== null) {
      flush(writing);
      holderOf(writing, fence.indent).push({ kind: 'code', text: fence.lines.join('\n') });
      at = fence.end;
      continue;
    }
    const heading = headingOf(line);
    if (heading !== null) {
      flush(writing);
      writing.open.length = 0;
      root.push({ kind: 'heading', parts: readInline(heading, reading) });
      continue;
    }
    const item = RULE.test(line) ? null : ITEM.exec(line);
    if (item === null || !addItem(writing, item)) addLine(writing, line);
  }
  flush(writing);
  return root;
}

export function blocksOf(text: string): Block[] {
  return readBlocks(text, { links: true, cut: false });
}

const SHOWN_LINES = 12;
const SHOWN_CHARACTERS = 1_200;

type Room = { lines: number; characters: number; cut: boolean };

function takeText(text: string, room: Room): string {
  const lines = text.split('\n');
  const kept = lines.slice(0, room.lines + 1).join('\n');
  const shown = kept.slice(0, room.characters).replace(/[\uD800-\uDBFF]$/, '');
  room.cut = lines.length > room.lines + 1 || kept.length > room.characters;
  room.characters -= shown.length;
  room.lines -= count(shown, '\n');
  return shown;
}

function clipInline(parts: readonly Inline[], room: Room): Inline[] {
  const out: Inline[] = [];
  for (const part of parts) {
    if (room.cut) break;
    if (part.kind === 'text' || part.kind === 'code') out.push({ ...part, text: takeText(part.text, room) });
    else out.push({ ...part, parts: clipInline(part.parts, room) });
  }
  return out;
}

function startsLine(room: Room): boolean {
  if (room.lines <= 0 || room.characters <= 0) room.cut = true;
  else room.lines -= 1;
  return !room.cut;
}

function clipList(list: ListBlock, room: Room): Block[] {
  const items: Block[][] = [];
  for (const item of list.items) {
    const kept = room.cut ? [] : clipBlocks(item, room);
    if (kept.length > 0) items.push(kept);
  }
  return items.length === 0 ? [] : [{ ...list, items }];
}

function clipBlocks(blocks: readonly Block[], room: Room): Block[] {
  const out: Block[] = [];
  for (const block of blocks) {
    if (room.cut) break;
    if (block.kind === 'list') out.push(...clipList(block, room));
    else if (startsLine(room)) {
      if (block.kind === 'code') out.push({ ...block, text: takeText(block.text, room) });
      else out.push({ ...block, parts: clipInline(block.parts, room) });
    }
  }
  return out;
}

function withDots(parts: readonly Inline[]): Inline[] {
  const last = parts.at(-1);
  if (last === undefined) return [{ kind: 'text', text: '…' }];
  const marked =
    last.kind === 'text' || last.kind === 'code'
      ? { ...last, text: `${last.text}…` }
      : { ...last, parts: withDots(last.parts) };
  return [...parts.slice(0, -1), marked];
}

function endedByDots(blocks: readonly Block[]): Block[] {
  const last = blocks.at(-1);
  if (last === undefined) return [{ kind: 'text', parts: withDots([]) }];
  const marked = ((): Block => {
    if (last.kind === 'code') return { ...last, text: `${last.text}…` };
    if (last.kind !== 'list') return { ...last, parts: withDots(last.parts) };
    return { ...last, items: [...last.items.slice(0, -1), endedByDots(last.items.at(-1) ?? [])] };
  })();
  return [...blocks.slice(0, -1), marked];
}

export function clippedBlocks(blocks: Block[]): { blocks: Block[]; cut: boolean } {
  const room: Room = { lines: SHOWN_LINES, characters: SHOWN_CHARACTERS, cut: false };
  const kept = clipBlocks(blocks, room);
  return room.cut ? { blocks: endedByDots(kept), cut: true } : { blocks, cut: false };
}

function wordsOf(parts: readonly Inline[]): string {
  return parts.map((part) => (part.kind === 'text' || part.kind === 'code' ? part.text : wordsOf(part.parts))).join('');
}

function linesOf(blocks: readonly Block[], points: boolean): string[] {
  return blocks.flatMap((block) => {
    if (block.kind === 'code') return block.text.split('\n');
    if (block.kind !== 'list') return wordsOf(block.parts).split('\n');
    return block.items.flatMap((item, index) => {
      const [first = '', ...more] = linesOf(item, points);
      if (!points) return [first, ...more];
      const mark = block.ordered ? `${block.start + index}.` : '•';
      return [`${mark} ${first}`, ...more.map((line) => `  ${line}`)];
    });
  });
}

export function plainLines(text: string): string {
  return linesOf(blocksOf(text), true).join('\n');
}

function blockWords(block: Block): string {
  if (block.kind === 'code') return block.text;
  if (block.kind !== 'list') return wordsOf(block.parts);
  return block.items.map((item) => inOneLine(item, true)).join(' • ');
}

function leadOf(block: Block, index: number, inItem: boolean): string {
  if (index === 0) return '';
  return inItem && block.kind === 'list' ? ' • ' : ' ';
}

function inOneLine(blocks: readonly Block[], inItem: boolean): string {
  return blocks
    .map((block, index) => {
      const words = `${leadOf(block, index, inItem)}${blockWords(block)}`;
      const leads = block.kind === 'heading' && index < blocks.length - 1;
      return leads ? words.replace(/(?<=[\p{L}\p{N}])$/u, ':') : words;
    })
    .join('');
}

export function plainWords(text: string, cut = false): string {
  const whole = cut ? text.replace(/\[([^[\]\n]*)\]\([^()\s]*$/, '$1') : text;
  return inOneLine(readBlocks(whole, { links: true, cut }), false)
    .replace(/\s+/g, ' ')
    .trim();
}

export function ledBy(blocks: readonly Block[], lead: string): Block[] {
  const start: Inline[] = [{ kind: 'bold', parts: [{ kind: 'text', text: lead }] }];
  const [first, ...rest] = blocks;
  if (first?.kind !== 'text') return [{ kind: 'text', parts: start }, ...blocks];
  return [{ ...first, parts: [...start, { kind: 'text', text: ' ' }, ...first.parts] }, ...rest];
}

export function toldBlocks(text: string, shape: Told['shape']): Block[] {
  const blocks = blocksOf(text);
  if (shape !== 'bullets' || blocks.some((block) => block.kind === 'list' || block.kind === 'code')) return blocks;
  const items = text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line): Block[] => [{ kind: 'text', parts: inlineOf(line.trim()) }]);
  return [{ kind: 'list', ordered: false, start: 1, items }];
}
