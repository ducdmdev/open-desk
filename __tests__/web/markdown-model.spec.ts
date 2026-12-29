import {
  type Block,
  blocksOf,
  clippedBlocks,
  type Inline,
  inlineOf,
  plainLines,
  plainWords,
  toldBlocks,
} from '@web/markdown-model.ts';
import { describe, expect, test } from 'vitest';

const t = (text: string): Inline => ({ kind: 'text', text });
const code = (text: string): Inline => ({ kind: 'code', text });
const bold = (...parts: Inline[]): Inline => ({ kind: 'bold', parts });
const link = (href: string, ...parts: Inline[]): Inline => ({ kind: 'link', href, parts });
const words = (...parts: Inline[]): Block => ({ kind: 'text', parts });
const list = (ordered: boolean, start: number, ...items: Block[][]): Block => ({ kind: 'list', ordered, start, items });
const item = (text: string, ...more: Block[]): Block[] => [words(t(text)), ...more];

function textOf(parts: readonly Inline[]): string {
  return parts.map((part) => ('parts' in part ? textOf(part.parts) : part.text)).join('');
}

function written(blocks: readonly Block[]): string {
  return blocks
    .map((block) => {
      if (block.kind === 'code') return block.text;
      if (block.kind === 'list') return block.items.map(written).join('\n');
      return textOf(block.parts);
    })
    .join('\n');
}

describe('a line that an AI client wrote', () => {
  test.concurrent.each<[string, string, Inline[]]>([
    ['code in backticks', 'run `basketTotal` twice', [t('run '), code('basketTotal'), t(' twice')]],
    ['code with backticks in it', 'a `` `x` `` mark', [t('a '), code('`x`'), t(' mark')]],
    ['bold', '**Cause**: the guard', [bold(t('Cause')), t(': the guard')]],
    ['bold around code', '**the `sum` call**', [bold(t('the '), code('sum'), t(' call'))]],
    [
      'a link with words',
      'see [the log](https://x.dev/a?b=1).',
      [t('see '), link('https://x.dev/a?b=1', t('the log')), t('.')],
    ],
    [
      'a bare address',
      '(https://x.dev/a_(1)).',
      [t('('), link('https://x.dev/a_(1)', t('https://x.dev/a_(1)')), t(').')],
    ],
    ['an address in bold', '**https://x.dev**', [bold(link('https://x.dev/', t('https://x.dev')))]],
  ])('shows %s', (_name, text, parts) => {
    expect(inlineOf(text)).toEqual(parts);
  });

  test.concurrent.each([
    'a lone ` backtick',
    'two ** stars ** apart',
    'x**2 is a power',
    'an open **bold',
    '[no address] (here)',
    '[a page](/tickets/DESK-1)',
    '[plain](http://x.dev)',
    '[script](javascript:alert(1))',
    'http://x.dev',
    'mail me at a@https://',
    '***three***',
    '_under_ and *one*',
  ])('keeps as typed: %s', (text) => {
    expect(inlineOf(text)).toEqual([t(text)]);
  });

  test.concurrent('keeps a thousand stars and a long tail of marks as typed', () => {
    const stars = '*'.repeat(5_000);
    const marks = '[** '.repeat(4_000);

    expect(inlineOf(stars)).toEqual([t(stars)]);
    expect(textOf(inlineOf(marks))).toBe(marks);
  });
});

describe('a text that an AI client wrote', () => {
  test.concurrent('keeps line breaks and parts paragraphs at blank lines', () => {
    expect(blocksOf('one\ntwo\n\n\nthree')).toEqual([words(t('one\ntwo')), words(t('three'))]);
  });

  test.concurrent('reads lists, nested ones and numbered ones', () => {
    const text = [
      'Steps:',
      '- open the cart',
      '  - with a voucher',
      '    and two items',
      '* pay',
      '1. then',
      '  - again',
      '2. and again',
    ].join('\n');

    expect(blocksOf(text)).toEqual([
      words(t('Steps:')),
      list(false, 1, item('open the cart', list(false, 1, [words(t('with a voucher\nand two items'))])), item('pay')),
      list(true, 1, item('then', list(false, 1, item('again'))), item('and again')),
    ]);
  });

  test.concurrent('keeps a list together across blank lines', () => {
    expect(blocksOf('3) one\n\n4) two\n\n   more on two')).toEqual([
      list(true, 3, item('one'), item('two', words(t('more on two')))),
    ]);
  });

  test.concurrent.each([
    '2.15.1 is out',
    '#12 is merged',
    '*nix - the guard',
    'It failed on\n2026. Nothing else.',
    '---',
    '* * *',
    '-',
    '| a | b |\n|---|---|\n| 1 | 2 |',
    '> quoted',
    '    indented code',
  ])('keeps as typed: %s', (text) => {
    expect(blocksOf(text)).toEqual([words(t(text))]);
  });

  test.concurrent('takes a heading as a bold line', () => {
    expect(blocksOf('## The `sum` ##\nbelow')).toEqual([
      { kind: 'heading', parts: [t('The '), code('sum')] },
      words(t('below')),
    ]);
  });

  test.concurrent('sets fenced blocks apart and reads nothing in them', () => {
    const text = 'Try:\n```ts\nconst a = `**x**`;\n\n- no list\n```\nafter\n~~~\n```\n~~~';

    expect(blocksOf(text)).toEqual([
      words(t('Try:')),
      { kind: 'code', text: 'const a = `**x**`;\n\n- no list' },
      words(t('after')),
      { kind: 'code', text: '```' },
    ]);
  });

  test.concurrent('takes a fence inside a list item as part of it, without its indent', () => {
    expect(blocksOf('1. run\n   ```sh\n   task test\n     -- x\n   ```\n2. read')).toEqual([
      list(true, 1, item('run', { kind: 'code', text: 'task test\n  -- x' }), item('read')),
    ]);
  });

  test.concurrent('keeps a fence that never closes as typed, and reads on', () => {
    expect(blocksOf('```ts\nconst a = 1;\n\n**done**')).toEqual([
      words(t('```ts\nconst a = 1;')),
      words(bold(t('done'))),
    ]);
  });
});

describe('Show all', () => {
  const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');

  test.concurrent('is not offered for a short text, also where its marks make it long', () => {
    const text = `see [the log](https://x.dev/${'a'.repeat(1_300)})`;

    expect(clippedBlocks(blocksOf(text))).toEqual({ blocks: blocksOf(text), cut: false });
    expect(clippedBlocks(blocksOf(lines(12))).cut).toBe(false);
  });

  test.concurrent('cuts after 12 lines, inside a list and a fence, and says so', () => {
    const text = `intro\n${Array.from({ length: 4 }, (_, index) => `- item ${index}`).join('\n')}\n\`\`\`\n${lines(20)}\n\`\`\`\nafter`;

    const found = clippedBlocks(blocksOf(text));

    expect(found.cut).toBe(true);
    expect(found.blocks.map((block) => block.kind)).toEqual(['text', 'list', 'code']);
    const last = found.blocks.at(-1);
    expect(last?.kind === 'code' ? last.text : '').toBe(`${lines(7)}…`);
  });

  test.concurrent('cuts 20,000 characters and thousands of stars at 1,200', () => {
    for (const text of ['word '.repeat(4_000), '*'.repeat(20_000), '**a** '.repeat(3_000)]) {
      const found = clippedBlocks(blocksOf(text));
      expect(found.cut).toBe(true);
      expect(written(found.blocks).length).toBeLessThanOrEqual(1_201);
      expect(written(found.blocks).endsWith('…')).toBe(true);
    }
  });

  test.concurrent('does not split a sign of two code units', () => {
    const found = clippedBlocks(blocksOf(`${'a'.repeat(1_199)}\u{1F600}b`));

    expect(written(found.blocks)).toBe(`${'a'.repeat(1_199)}…`);
  });
});

describe('the words without the marks', () => {
  const text = '## Cause\n**The** `sum` [reads](https://x.dev) a voucher.\n\n- one\n  1. two\n\n```\nthree\n```';

  test.concurrent('stand on lines, where the lists keep their points', () => {
    expect(plainLines(text)).toBe('Cause\nThe sum reads a voucher.\n• one\n  1. two\nthree');
  });

  test.concurrent('stand in one line for an excerpt', () => {
    expect(plainWords(text)).toBe('Cause: The sum reads a voucher. one • two three');
  });

  test.concurrent.each([
    ['## What I found\n\nThe basket is empty.', 'What I found: The basket is empty.'],
    ['## Why does it fail?\nThe basket is empty.', 'Why does it fail? The basket is empty.'],
    ['## Call `total()`\nIt is empty.', 'Call total() It is empty.'],
    ['## What I found', 'What I found'],
  ])('keep a heading apart from what it leads: %s', (written, said) => {
    expect(plainWords(written)).toBe(said);
  });

  test.concurrent('keep the items of a list apart in one line', () => {
    expect(plainWords('Steps:\n- open the basket\n- add a voucher\n  - press Pay\n1. wait\nDone.')).toBe(
      'Steps: open the basket • add a voucher • press Pay wait Done.',
    );
  });

  test.concurrent.each([
    ['**The total is', 'The total is'],
    ['call `basketTot', 'call basketTot'],
    ['see [the log](https://x.de', 'see the log'],
    ['run ```sh\nls', 'run sh ls'],
  ])('drop a mark that a cut left open: %s', (cut, said) => {
    expect(plainWords(cut, true)).toBe(said);
  });
});

describe('a told section', () => {
  test.concurrent('makes points of criteria that have none, with their marks read', () => {
    expect(toldBlocks('the `sum` is right\n\nno voucher twice', 'bullets')).toEqual([
      list(false, 1, [words(t('the '), code('sum'), t(' is right'))], item('no voucher twice')),
    ]);
  });

  test.concurrent('keeps the lists and fences it has', () => {
    expect(toldBlocks('- a\n- b', 'bullets')).toEqual(blocksOf('- a\n- b'));
    expect(toldBlocks('1. a\n2. b', 'steps')).toEqual(blocksOf('1. a\n2. b'));
    expect(toldBlocks('- [ ] a\n```\nb\n```', 'bullets')).toEqual(blocksOf('- [ ] a\n```\nb\n```'));
  });
});
