import { scrollerOf } from '@web/use-list-order.ts';
import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { settled, sideways } from './axe-checks.ts';
import {
  changeOf,
  commentOf,
  errorTicket,
  type FakeTicket,
  openPages,
  type PagesDesk,
  type PagesState,
  ticketOf,
} from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';
import { ago, EVERYONE } from './story-cases.ts';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const rect = (element: Element) => element.getBoundingClientRect();
const box = () => rect(testId('comment-box').element());
const main = () => {
  const found = document.getElementById('main');
  if (found === null) throw new Error('no main');
  return found;
};
const refresh = () => window.dispatchEvent(new Event('focus'));
const storyLine = (id: string) => document.getElementById(`story-${id}`);
const lineWith = (text: string) =>
  [...document.querySelectorAll('[data-testid="story-beat"]')].find((line) => line.textContent?.includes(text));

const LINES = Array.from({ length: 5 }, () => 'The retry of the voucher client hides the real error of the sum.');

const note = (number: number, hours: number, long = false) => ({
  ...commentOf(`c-old-${number}`, `Old note ${number}. ${long ? LINES.join('\n\n') : LINES[0]}`),
  createdAt: ago(hours),
});

const commented = (count: number, fields: Record<string, unknown> = {}) =>
  errorTicket(1, 'ready', {
    createdAt: ago(200),
    occurrences: { count: 12, firstSeenAt: ago(200), lastSeenAt: ago(1) },
    analysis: null,
    triageModel: null,
    suspectedRootCause: null,
    comments: Array.from({ length: count }, (_, index) => note(index + 1, 100 - index)),
    ...fields,
  });

async function open(ticket: FakeTicket, options: Partial<PagesState> = {}): Promise<PagesDesk> {
  const desk = await openPages(`/tickets/${ticket.key}`, { tickets: [ticket], people: EVERYONE, ...options });
  await expect.element(testId('story-now')).toBeVisible();
  await settled();
  return desk;
}

function change(desk: PagesDesk, fields: (ticket: FakeTicket) => Record<string, unknown>): void {
  const [ticket] = desk.state.tickets;
  if (ticket === undefined) throw new Error('no ticket');
  desk.state.tickets[0] = Object.assign({}, ticket, fields(ticket));
}

const later = (id: string, hours: number, text: string) => ({ ...commentOf(id, text), createdAt: ago(hours) });

const written = (desk: PagesDesk, ...texts: string[]) =>
  change(desk, (ticket) => ({
    comments: [...ticket.comments, ...texts.map((text, at) => later(`c-new-${at}`, 0.5 - at / 100, text))],
  }));

const triaged = (desk: PagesDesk) =>
  change(desk, (ticket) => ({
    history: [
      { ...changeOf('h-s', 'severity', 'S1', 'S2'), createdAt: ago(0.5) },
      { ...changeOf('h-p', 'priority', 'P1', 'P3'), createdAt: ago(0.5) },
      ...ticket.history,
    ],
  }));

const LONG_NAMED = [
  ...EVERYONE.filter((person) => person.id !== 'u-bob'),
  { id: 'u-bob', handle: 'bob', displayName: 'Bartholomew-Maximilian Miller' },
];

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

describe('the button above the comment box', () => {
  test('on a phone stays inside the column, on one line that is cut', async () => {
    await page.viewport(390, 700);
    const desk = await open(commented(14), { people: LONG_NAMED });

    triaged(desk);
    refresh();

    const pill = testId('arrived');
    await expect.element(pill).toHaveTextContent('set the priority to P3 and set the severity to S2');
    await settled();
    const column = rect(testId('ticket-detail').element());
    const shown = rect(pill.element());
    expect(shown.left).toBeGreaterThanOrEqual(column.left - 1);
    expect(shown.right).toBeLessThanOrEqual(column.right + 1);
    expect(shown.height).toBeLessThan(60);
    expect(sideways()).toEqual([]);
    expect(box().right).toBeLessThanOrEqual(390);
    expect(box().bottom).toBeLessThanOrEqual(700 + 1);
  });

  test('on a phone keeps the box and the bar whole when 3 lines come at once', async () => {
    await page.viewport(390, 700);
    const desk = await open(commented(14), { people: LONG_NAMED });

    written(desk, 'First of 3.', 'Second of 3.', 'Third of 3.');
    refresh();

    await expect.element(testId('arrived')).toHaveTextContent('3 new lines');
    await testId('ticket-key').click();
    await barSays('copied');
    await settled();
    const bar = document.querySelector('[data-bar-body]');
    if (bar === null) throw new Error('no bar');
    for (const whole of [box(), rect(testId('arrived').element()), rect(bar)]) {
      expect(whole.left).toBeGreaterThanOrEqual(0);
      expect(whole.right).toBeLessThanOrEqual(390);
    }
    expect(sideways()).toEqual([]);
  });

  test.each([
    ['a phone', 390, 700],
    ['a wide screen', 1440, 900],
  ])('says how many lines came, and leaves once the newest was on %s', async (_name, width, height) => {
    await page.viewport(width, height);
    const desk = await open(commented(14));

    written(desk, 'First of 3.', 'Second of 3.', 'Third of 3.');
    refresh();

    await expect.element(testId('arrived')).toHaveTextContent('3 new lines');
    main().scrollTop = main().scrollHeight;
    window.scrollTo(0, document.documentElement.scrollHeight);
    await expect.poll(() => testId('arrived').query()).toBeNull();
  });

  test('names a single new line as it is, and stays while it is out of sight', async () => {
    const desk = await open(commented(14));

    written(desk, 'Same on my phone.');
    refresh();

    await expect.element(testId('arrived')).toHaveTextContent('Bob wrote a comment');
    await settled();
    await expect.element(testId('arrived')).toBeVisible();
  });

  test.each([
    ['a phone', 390, 700],
    ['a wide screen', 1440, 900],
  ])('for the last visit leaves after a jump to the end of the story on %s', async (_name, width, height) => {
    await page.viewport(width, height);
    const long = Array.from({ length: 14 }, (_, index) => note(index + 1, 100 - index, true));
    await open(commented(0, { comments: long }), { me: { lastVisitAt: ago(93.5) } });
    await expect.element(testId('arrived')).toHaveTextContent(/^New since /);

    main().scrollTop = main().scrollHeight;
    window.scrollTo(0, document.documentElement.scrollHeight);

    await expect.poll(() => testId('arrived').query()).toBeNull();
    expect(rect(testId('story-new').element()).bottom).toBeLessThan(0);
  });

  test.each([
    ['a phone', 390, 700],
    ['a wide screen', 1440, 900],
  ])('is not covered by the bar on %s', async (_name, width, height) => {
    await page.viewport(width, height);
    const desk = await open(commented(14));
    written(desk, 'Same on my phone.');
    refresh();
    await expect.element(testId('arrived')).toBeVisible();

    await testId('ticket-key').click();

    await barSays('copied');
    await settled();
    const bar = document.querySelector('[data-bar-body]');
    if (bar === null) throw new Error('no bar');
    await expect.poll(() => rect(bar).bottom).toBeLessThanOrEqual(rect(testId('arrived').element()).top);
  });
});

describe('a short comment sent while the end of the story lies just under the box', () => {
  test.each([
    ['a phone', 390, 700],
    ['a wide screen', 1440, 900],
  ])('stands whole above the box on %s', async (_name, width, height) => {
    await page.viewport(width, height);
    await open(commented(14));
    const now = () => rect(testId('story-now').element());
    const under = () => now().bottom - box().top + 8;
    main().scrollTop += under();
    window.scrollBy(0, under());
    await userEvent.click(testId('comment-input'));
    await userEvent.keyboard('Short.');

    await userEvent.keyboard('{Control>}{Enter}{/Control}');

    await expect.element(testId('comment-input')).toHaveValue('');
    await expect
      .poll(() => {
        const line = lineWith('Short.');
        if (line === undefined) return 'no line';
        const { top, bottom } = rect(line);
        return top >= 0 && bottom <= box().top + 1 ? 'above the box' : `at ${top} to ${bottom}, box ${box().top}`;
      })
      .toBe('above the box');
  });
});

const RUN = '2026-11-20T10:02:00.000Z';

const analysed = () =>
  errorTicket(1, 'ready', {
    createdAt: ago(900),
    occurrences: { count: 12, firstSeenAt: ago(900), lastSeenAt: ago(1) },
    analysis: { model: 'model-a', finishedAt: RUN, confidenceReason: 'One frame in every event' },
    suspectedRootCause: 'The voucher is read before it is loaded (src/cart/total.ts:41).',
    comments: [
      {
        ...commentOf('c-run', 'AI agent run (model model-a).\n\nSeverity S1: The checkout fails.'),
        author: { kind: 'agent', userId: null, handle: null },
        createdAt: RUN,
      },
      ...Array.from({ length: 10 }, (_, index) => note(index + 1, 100 - index, true)),
    ],
  });

const rerun = (desk: PagesDesk) =>
  change(desk, (ticket) => {
    const at = new Date(Date.now() - 60_000).toISOString();
    const agent = { kind: 'agent', userId: null, handle: null };
    return {
      analysis: { model: 'model-a', finishedAt: at, confidenceReason: 'The same frame again' },
      suspectedRootCause: 'A second guess, longer than the first one was.',
      comments: [
        ...ticket.comments,
        { ...commentOf('c-run-2', 'AI agent run (model model-a).'), author: agent, createdAt: at },
      ],
      history: [
        { ...changeOf('h-run', 'suspectedRootCause', 'x', 'y'), actor: agent, via: 'job', createdAt: at },
        ...ticket.history,
      ],
    };
  });

describe('the guess that a second run replaces', () => {
  const atTop = (element: Element) => rect(element).top - rect(main()).top;

  test('takes its small form where it stood, at the top of the window', async () => {
    const desk = await open(analysed());
    const guess = storyLine('guess');
    if (guess === null) throw new Error('no guess');
    main().scrollTop += atTop(guess) - 4;
    const before = atTop(guess);

    rerun(desk);
    refresh();

    await expect.poll(() => storyLine('comment-c-run')).not.toBeNull();
    await settled();
    const small = storyLine('comment-c-run');
    if (small === null) throw new Error('no line');
    await expect.poll(() => Math.abs(atTop(small) - before)).toBeLessThanOrEqual(1);
  });

  test('leaves the line at the top of the window where it is', async () => {
    const desk = await open(analysed());
    const line = storyLine('comment-c-old-3');
    if (line === null) throw new Error('no line');
    main().scrollTop += atTop(line) - 4;
    const before = atTop(line);

    rerun(desk);
    refresh();

    await expect.poll(() => storyLine('comment-c-run')).not.toBeNull();
    await settled();
    expect(Math.abs(atTop(line) - before)).toBeLessThanOrEqual(1);
  });
});

function typing(field: Element): () => void {
  const press = () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
  press();
  const keys = window.setInterval(press, 20);
  return () => window.clearInterval(keys);
}

describe('the place of a reader whose browser keeps none', () => {
  const atTop = (element: Element) => rect(element).top - rect(main()).top;

  async function onPhone(run: () => Promise<void>): Promise<void> {
    await page.viewport(390, 844);
    const whole = [document.documentElement, document.body];
    for (const part of whole) part.style.overflowAnchor = 'none';
    try {
      await run();
    } finally {
      for (const part of whole) part.style.overflowAnchor = '';
      window.scrollTo(0, 0);
    }
  }

  async function reading(line: string): Promise<{ desk: PagesDesk; line: HTMLElement; before: number }> {
    const desk = await open(analysed());
    main().style.overflowAnchor = 'none';
    const found = storyLine(line);
    if (found === null) throw new Error('no line');
    main().scrollTop += atTop(found) - 4;
    return { desk, line: found, before: atTop(found) };
  }

  const redrawn = async () => {
    await expect.poll(() => storyLine('comment-c-run')).not.toBeNull();
    await settled();
  };

  test('is held at the line at the top of the window while the guess above shrinks', async () => {
    const { desk, line, before } = await reading('comment-c-old-3');

    rerun(desk);
    refresh();

    await redrawn();
    expect(Math.abs(atTop(line) - before)).toBeLessThanOrEqual(1);
  });

  test('is held while a line arrives above it', async () => {
    const { desk, line, before } = await reading('comment-c-old-6');

    change(desk, (ticket) => ({ comments: [...ticket.comments, later('c-late', 98.5, 'Said earlier, seen late.')] }));
    refresh();

    await expect.poll(() => storyLine('comment-c-late')).not.toBeNull();
    await settled();
    expect(Math.abs(atTop(line) - before)).toBeLessThanOrEqual(1);
  });

  test('has the small form of the guess where the guess stood', async () => {
    const { desk, before } = await reading('guess');

    rerun(desk);
    refresh();

    await redrawn();
    const small = storyLine('comment-c-run');
    if (small === null) throw new Error('no line');
    expect(Math.abs(atTop(small) - before)).toBeLessThanOrEqual(1);
  });

  test('is left alone while the reader types', async () => {
    const { desk, line, before } = await reading('comment-c-old-3');
    const stop = typing(testId('comment-input').element());

    rerun(desk);
    refresh();

    await redrawn();
    stop();
    expect(before - atTop(line)).toBeGreaterThan(20);
  });

  test('is left alone while a finger is on the screen', async () => {
    const { desk, line, before } = await reading('comment-c-old-3');
    main().dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));

    rerun(desk);
    refresh();

    await redrawn();
    main().dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    expect(before - atTop(line)).toBeGreaterThan(20);
  });

  test('is left alone while the top of a phone still shows the panel', async () => {
    await onPhone(async () => {
      const desk = await open(analysed());
      window.scrollTo(0, 10);
      const top = () => rect(testId('ticket-title').element()).top;
      const before = top();

      change(desk, () => ({ title: 'checkout: the sum of a cart with a voucher cannot be read by the till' }));
      refresh();

      await expect.element(testId('ticket-title')).toHaveTextContent('cannot be read by the till');
      await settled();
      expect(Math.abs(top() - before)).toBeLessThanOrEqual(1);
    });
  });

  test('is held on a phone, where the window scrolls', async () => {
    await onPhone(async () => {
      const desk = await open(analysed());
      const line = storyLine('comment-c-old-3');
      if (line === null) throw new Error('no line');
      window.scrollBy(0, rect(line).top - 4);
      const before = rect(line).top;

      rerun(desk);
      refresh();

      await redrawn();
      expect(Math.abs(rect(line).top - before)).toBeLessThanOrEqual(1);
    });
  });
});

const edgeOf = (element: HTMLElement) => {
  const scroller = scrollerOf(element);
  return scroller instanceof Element ? rect(scroller).top : 0;
};
const fromTop = (element: HTMLElement) => rect(element).top - edgeOf(element);
const readAt = (element: HTMLElement, from: number) =>
  scrollerOf(element).scrollBy({ top: fromTop(element) - from, behavior: 'instant' });

const found = (selector: string, words = '') => {
  const element = [...document.querySelectorAll<HTMLElement>(selector)].find((node) =>
    node.textContent?.includes(words),
  );
  if (element === undefined) throw new Error(`no ${selector} with ${words}`);
  return element;
};

const SENTENCE = 'The retry of the voucher client hides the real error of the sum, so the total is read too soon.';
const paragraphs = (count: number) =>
  Array.from({ length: count }, (_, index) => `Paragraph ${index + 1}. ${SENTENCE}`).join('\n\n');
const sentences = (count: number) => Array.from({ length: count }, () => SENTENCE).join(' ');
const code = (count: number) =>
  ['```', ...Array.from({ length: count }, (_, index) => `const total${index} = sumOf(cart, voucher);`), '```'].join(
    '\n',
  );
const steps = (count: number, first = 1) =>
  Array.from({ length: count }, (_, index) => `${index + first}. Open the cart and press pay, step ${index + 1}.`).join(
    '\n',
  );

const longNotes = (count: number) => Array.from({ length: count }, (_, index) => note(index + 1, 100 - index, true));

const aroundOne = (body: string) =>
  commented(0, {
    comments: [
      note(1, 100),
      { ...commentOf('c-long', body), createdAt: ago(99), editedAt: null },
      ...Array.from({ length: 8 }, (_, index) => note(index + 3, 98 - index, true)),
    ],
  });

const edited = (desk: PagesDesk, body: string) =>
  change(desk, (ticket) => ({
    comments: ticket.comments.map((comment) =>
      comment.id === 'c-long' ? { ...comment, body, editedAt: ago(0.1) } : comment,
    ),
  }));

const WRITTEN = '[data-testid="story-beat"] :is(p, li, pre)';

type Growth = {
  ticket: () => FakeTicket;
  options?: Partial<PagesState>;
  height?: number;
  ready?: () => Promise<void>;
  read: () => HTMLElement;
  from: number;
  stays?: () => HTMLElement;
  grow: (desk: PagesDesk) => void;
  quiet?: boolean;
  grown: () => Promise<void>;
};

const says = (selector: string, words: string) => async () => {
  await expect
    .poll(() => [...document.querySelectorAll(selector)].map((node) => node.textContent).join())
    .toContain(words);
};

const PENDING = { verdict: 'pending', passed: 30, failed: 0, pending: 13 };

const pullAt = (checks: typeof PENDING, failing: string[]) => {
  const url = 'https://github.com/acme/shop/pull/7';
  const author = { login: 'bob', person: { id: 'u-bob', name: 'Bob Miller' } };
  const named = { url, number: 7, state: 'open', title: 'Load the basket again before the total', author };
  const reviews = { decision: 'none', approvals: 0, changesRequested: 0 };
  return {
    ...named,
    id: 'l-7',
    kind: 'pr',
    createdAt: ago(98.5),
    evidence: { ...named, repo: 'acme/shop', headSha: 'a'.repeat(40), failing, checks, reviews, closingIssues: [] },
  };
};

const withPull = () =>
  commented(0, {
    comments: longNotes(10),
    links: [pullAt(PENDING, [])],
    history: [
      {
        ...changeOf('h-link', 'link', null, null),
        to: { kind: 'pr', url: 'https://github.com/acme/shop/pull/7', state: 'open' },
        actor: { kind: 'github', userId: null, handle: null },
        via: 'github',
        createdAt: ago(98.5),
      },
    ],
  });

const guessed = (at: string) =>
  errorTicket(1, 'ready', {
    createdAt: ago(900),
    occurrences: { count: 12, firstSeenAt: ago(900), lastSeenAt: ago(1) },
    analysis: { model: 'model-a', finishedAt: at, confidenceReason: 'One frame in every event' },
    suspectedRootCause: paragraphs(3),
    suggestedFix: 'Load it again before the sum.',
    comments: [
      {
        ...commentOf('c-run', 'AI agent run (model model-a).'),
        author: { kind: 'agent', userId: null, handle: null },
        createdAt: at,
      },
      ...longNotes(10),
    ],
  });

const production = (key: string, name: string, position: number) => ({
  key,
  name,
  position,
  isClosing: false,
  enabled: true,
  runningVersion: '2.15.0',
  fixed: null,
  lapsed: null,
  coverage: { covered: 0, total: 0 },
});

const runsOn = (...names: string[]) => ({
  configured: true,
  fixMergedAt: ago(3),
  fixes: [],
  environments: names.map((name, position) => production(name.toLowerCase(), name, position)),
});

const PICTURE = {
  id: 'a-1',
  fileName: 'till.png',
  contentType: 'image/png',
  sizeBytes: 12,
  createdAt: ago(99.5),
  uploadedBy: { userId: 'u-bob', handle: 'bob' },
};

const pictureOf = (height: number) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="340" height="${height}"/>`)}`;

const picture = () => {
  const image = found('[data-testid="story-file"]').querySelector('img');
  if (image === null) throw new Error('no picture');
  return image;
};

const atRest = () => new Promise((later) => setTimeout(later, 500));

const GROWTHS: Readonly<Record<string, Growth>> = {
  'an edited comment gains text below the paragraph read': {
    ticket: () => aroundOne(paragraphs(4)),
    read: () => found('#story-comment-c-long p', 'Paragraph 3.'),
    from: 4,
    grow: (desk) => edited(desk, paragraphs(6)),
    grown: says('#story-comment-c-long', 'Paragraph 6.'),
  },
  'a paragraph read in its middle grows at its end': {
    ticket: () => aroundOne(sentences(8)),
    read: () => found('#story-comment-c-long p', 'The retry'),
    from: -60,
    grow: (desk) => edited(desk, `${sentences(11)} The end.`),
    grown: says('#story-comment-c-long', 'The end.'),
  },
  'a paragraph is added above the one read': {
    ticket: () => aroundOne(paragraphs(4)),
    read: () => found('#story-comment-c-long p', 'Paragraph 3.'),
    from: 4,
    grow: (desk) => edited(desk, `First of all, ${SENTENCE}\n\n${paragraphs(4)}`),
    grown: says('#story-comment-c-long', 'First of all'),
  },
  'a step is added above the one read': {
    ticket: () => aroundOne(steps(6, 2)),
    read: () => found('#story-comment-c-long li', 'step 4.'),
    from: 4,
    grow: (desk) => edited(desk, `1. Sign in first.\n${steps(6, 2)}`),
    grown: says('#story-comment-c-long', 'Sign in first.'),
  },
  'code grows while it is read': {
    ticket: () => aroundOne(code(6)),
    read: () => found('#story-comment-c-long pre'),
    from: -40,
    grow: (desk) => edited(desk, code(11)),
    grown: says('#story-comment-c-long', 'total10'),
  },
  'an AI client adds criteria below the steps read': {
    ticket: () =>
      commented(6, {
        source: 'desk',
        type: null,
        evidence: null,
        author: { userId: 'u-bob', handle: 'bob', kind: 'user', via: 'ui' },
        summary: 'Checkout fails for carts with a voucher.',
        reproduction: steps(6),
        expectedResult: 'The sum is shown with the voucher taken off.',
        acceptanceCriteria: steps(2),
      }),
    read: () => found(WRITTEN, 'step 3.'),
    from: 4,
    grow: (desk) => change(desk, () => ({ acceptanceCriteria: steps(8) })),
    grown: says('[data-testid="story"]', 'step 8.'),
  },
  'a pull request gains checks': {
    ticket: withPull,
    read: () => found('[data-testid="pull-evidence"]'),
    from: 4,
    grow: (desk) =>
      change(desk, () => ({
        links: [
          pullAt({ verdict: 'failure', passed: 41, failed: 2, pending: 0 }, [
            'unit / checkout with the voucher client',
            'end to end / guest order with a slow voucher',
          ]),
        ],
      })),
    grown: says('[data-testid="pull-evidence"]', 'slow voucher'),
  },
  'the guess being read is folded': {
    ticket: () => guessed(ago(500)),
    read: () => found('[data-testid="analysis-fix"] p', 'Try this'),
    from: 4,
    stays: () => found('#story-comment-c-old-1'),
    grow: (desk) => {
      desk.state.personFields = [{ field: 'suspectedRootCause', by: 'bob' }];
      change(desk, (ticket) => ({
        history: [...ticket.history, { ...changeOf('h-fix', 'suspectedRootCause', 'x', 'y'), createdAt: ago(0.2) }],
      }));
    },
    grown: says('[data-testid="story"]', 'corrected since'),
  },
  'a second run replaces the guess read in its middle': {
    ticket: () => guessed(ago(500)),
    read: () => found('[data-testid="analysis"] p', 'Paragraph 2.'),
    from: 4,
    stays: () => found('#story-comment-c-old-1'),
    grow: rerun,
    grown: async () => {
      await expect.poll(() => storyLine('comment-c-run')).not.toBeNull();
    },
  },
  'the environments gain a row below the one read': {
    ticket: () => commented(0, { comments: longNotes(10) }),
    options: { lifecycles: { 'DESK-1': runsOn('Dev', 'Staging') } },
    height: 320,
    ready: async () => {
      await button('Details').click();
      await expect.element(testId('ticket-details')).toBeVisible();
    },
    read: () => found('[data-testid="release-environment"]', 'Dev'),
    from: 4,
    grow: (desk) => {
      desk.state.lifecycles = { 'DESK-1': runsOn('Dev', 'Staging', 'Production') };
    },
    grown: says('[data-testid="release-environments"]', 'Production'),
  },
  'a picture above loads late': {
    ticket: () => commented(0, { comments: longNotes(10) }),
    options: { files: { 'DESK-1': [PICTURE] } },
    ready: async () => {
      await expect.element(testId('story')).toHaveTextContent('till.png');
      await expect.poll(() => picture().complete).toBe(true);
    },
    read: () => found('#story-comment-c-old-4'),
    from: 4,
    grow: () => {
      picture().src = pictureOf(400);
    },
    quiet: true,
    grown: async () => {
      await expect.poll(() => picture().naturalHeight).toBe(400);
    },
  },
};

const SCREENS = [
  { screen: 'a wide screen', width: 1440, height: 900 },
  { screen: 'a phone', width: 390, height: 844 },
];

const PLACES = SCREENS.flatMap((screen) => [
  { ...screen, anchoring: '', browser: 'keeps a place itself' },
  { ...screen, anchoring: 'none', browser: 'keeps none' },
]);

describe.each(PLACES)('on $screen whose browser $browser, what is read stays', ({ width, height, anchoring }) => {
  test.each(Object.entries(GROWTHS))('while %s', async (_name, growth) => {
    await page.viewport(width, growth.height ?? height);
    const whole = [document.documentElement, document.body];
    for (const part of whole) part.style.overflowAnchor = anchoring;
    try {
      const desk = await open(growth.ticket(), growth.options);
      main().style.overflowAnchor = anchoring;
      await growth.ready?.();
      await settled();
      readAt(growth.read(), growth.from);
      await atRest();
      expect(Math.abs(fromTop(growth.read()) - growth.from)).toBeLessThanOrEqual(1);
      const stays = growth.stays ?? growth.read;
      const before = fromTop(stays());

      growth.grow(desk);
      if (growth.quiet !== true) refresh();

      await growth.grown();
      await settled();
      await expect.poll(() => Math.abs(fromTop(stays()) - before)).toBeLessThanOrEqual(1);
    } finally {
      for (const part of whole) part.style.overflowAnchor = '';
      window.scrollTo(0, 0);
    }
  });
});

describe('the names of a ticket while the list of people cannot be loaded', () => {
  const taken = () =>
    ticketOf(1, 'ready', 'Login fails', { assignees: [{ id: 'u-bob', handle: 'bob' }], comments: [note(1, 3)] });

  test('are not told by logins, and the line offers to try again', async () => {
    const desk = await open(taken(), { fail: new Set(['desk-people']) });

    await expect.element(testId('ticket-facts')).toHaveTextContent('The names could not be loaded.');
    await expect.element(testId('ticket-facts')).not.toHaveTextContent('bob');
    desk.state.fail.clear();
    await button('Try again').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Bob is on it.');
    await expect.element(testId('ticket-title')).toHaveFocus();
  });

  test('come back with the next refresh by themselves', async () => {
    const desk = await open(taken(), { fail: new Set(['desk-people']) });
    await expect.element(testId('ticket-facts')).toHaveTextContent('The names could not be loaded.');
    desk.state.fail.clear();

    refresh();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Bob is on it.');
    await expect.element(testId('ticket-facts')).not.toHaveTextContent('could not be loaded');
  });
});

describe('the editor of a comment', () => {
  test('opens with the cursor at the end of its text', async () => {
    const comments = [commentOf('c-1', 'seen twice today', 'u-alice')];
    await open(errorTicket(1, 'ready', { comments }));

    await testId('comment-edit').click();
    await expect.element(testId('comment-edit-input')).toHaveFocus();
    await userEvent.keyboard(', and once more');

    await expect.element(testId('comment-edit-input')).toHaveValue('seen twice today, and once more');
  });
});

describe('a line with a document', () => {
  test('says its name once, and the name opens it', async () => {
    const files = {
      'DESK-1': [
        {
          id: 'a-1',
          fileName: 'notes.md',
          contentType: 'text/markdown',
          sizeBytes: 12,
          createdAt: '2026-11-25T07:00:00.000Z',
          uploadedBy: { userId: 'u-bob', handle: 'bob' },
        },
      ],
    };
    await open(errorTicket(1), { files, contents: { 'a-1': new TextEncoder().encode('# Notes') } });

    await expect.element(testId('story')).toHaveTextContent('added notes.md');
    expect(testId('story').element().textContent?.split('notes.md')).toHaveLength(2);
    await button('notes.md').click();

    await expect.element(testId('attachment-preview')).toBeVisible();
  });
});

describe('a ticket that could not be loaded', () => {
  test('keeps the focus on Try again while it fails, and gives it to the headline when it works', async () => {
    const desk = await openPages('/tickets/DESK-1', { fail: new Set(['ticket']) });
    const again = button('Try again');
    await expect.element(again).toBeVisible();
    again.element().focus();

    await userEvent.keyboard('{Enter}');

    await expect.poll(() => desk.calls.filter((call) => call.path === '/api/tickets/DESK-1')).toHaveLength(2);
    await expect.element(testId('ticket-error')).toBeVisible();
    await expect.element(again).toHaveFocus();
    desk.state.fail.clear();
    await userEvent.keyboard('{Enter}');

    await expect.element(testId('ticket-title')).toHaveFocus();
  });
});

describe('a path on a phone', () => {
  const EXCERPT = [
    'Error: cannot open the file',
    '  at processTicksAndRejections (node:internal/process/task_queues:105)',
    '  at com.acme.shop.checkout.vouchers.VoucherRedemptionService.redeemEveryVoucher (src/main/java/com/acme/VoucherRedemptionService.java:88)',
    '  at next (node_modules/hono/dist/compose.js:22)',
  ].join('\n');

  test('breaks after a slash only, on lines that all start at one edge', async () => {
    await page.viewport(390, 844);
    await open(errorTicket(1, 'ready', { evidence: { excerpt: EXCERPT, traceIds: [] } }));
    const frames = [...testId('stack-frames').element().querySelectorAll('li')];
    let wrapped = 0;

    for (const frame of frames) {
      const [name, where] = [frame.querySelector('b'), frame.querySelector('span')];
      if (name === null || where === null) continue;
      const starts: number[] = [];
      const walker = document.createTreeWalker(where, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let before = '';
      let top: number | null = null;
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        for (let at = 0; at < text.length; at += 1) {
          range.setStart(node, at);
          range.setEnd(node, at + 1);
          const [letter] = range.getClientRects();
          if (letter === undefined) continue;
          if (top === null || letter.top > top + letter.height / 2) {
            if (top !== null) expect(before, where.textContent ?? '').toBe('/');
            starts.push(Math.round(letter.left));
          }
          top = letter.top;
          before = text[at] ?? '';
        }
      }
      expect(new Set(starts).size, where.textContent ?? '').toBe(1);
      if (starts.length > 1) {
        wrapped += 1;
        expect(rect(where).top).toBeGreaterThanOrEqual(rect(name).bottom - 2);
        expect(Math.round(rect(where).left)).toBe(Math.round(rect(name).left));
      }
    }
    expect(wrapped).toBeGreaterThan(0);
    expect(sideways()).toEqual([]);
  });
});

describe('the environments on a phone', () => {
  test('keep the word about the fix on one line beside a long sentence about errors', async () => {
    await page.viewport(390, 844);
    const seen = (serviceVersion: string, count: number) => ({
      environment: 'production',
      serviceVersion,
      count,
      lastSeenAt: ago(31),
    });
    const activity = {
      days: [],
      versions: [seen('1.8.3', 4), seen('1.8.2', 34)],
      environmentTotals: [{ environment: 'production', count: 38 }],
      hours: { from: ago(24), counts: [] },
      releases: [],
    };
    const production = {
      key: 'production',
      name: 'Production',
      position: 0,
      isClosing: true,
      enabled: true,
      runningVersion: '2.14.1',
      fixed: null,
      lapsed: null,
      coverage: { covered: 0, total: 0 },
    };
    const lifecycle = { configured: true, fixMergedAt: ago(3), fixes: [], environments: [production] };

    await open(commented(0, { activity }), { lifecycles: { 'DESK-1': lifecycle } });

    await expect.element(testId('release-environments')).toHaveTextContent('None with 2.14.1, 38 with other versions');
    const words = document.createRange();
    words.selectNodeContents(page.getByText('No fix yet', { exact: true }).element());
    expect(words.getClientRects()).toHaveLength(1);
    expect(sideways()).toEqual([]);
  });
});
