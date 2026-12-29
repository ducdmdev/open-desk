import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { changeOf, openPages, type PagesState, ticketOf } from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';
import { ago, CASE_KEYS, caseOf, EVERYONE, STORY_WORKFLOW, type StoryCase, withoutGithub } from './story-cases.ts';
import { openToday, ticketOf as todayTicket } from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

const SIZES = [
  { name: 'a wide screen', width: 1440, height: 900 },
  { name: 'a tablet', width: 820, height: 1180 },
  { name: 'a phone', width: 390, height: 844 },
];

const plain = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

function titles(): string[] {
  return [...document.querySelectorAll('[data-testid="story-title"]')].map((title) => plain(title.textContent));
}

function rows(): string[] {
  const now = document.querySelector('[data-testid="story-now"]');
  const table = now?.querySelector('[data-testid="release-environments"]');
  if (table == null) return [plain(now?.querySelector('[data-testid="release-quiet"]')?.textContent)];
  return [...table.querySelectorAll('tr')].map((row) =>
    [...row.children]
      .map((cell) => plain(cell.textContent))
      .filter(Boolean)
      .join(' | '),
  );
}

function open(made: StoryCase, options: Partial<PagesState> = {}, search = '') {
  return openPages(`/tickets/${made.key}${search}`, {
    tickets: [made.ticket, ...(made.others ?? [])],
    workflow: STORY_WORKFLOW,
    people: EVERYONE,
    me: { githubLogin: 'alice', githubVisible: true },
    lifecycles: { [made.key]: made.lifecycle },
    files: made.files === undefined ? {} : { [made.key]: made.files },
    beside: made.beside === undefined ? {} : { [made.key]: made.beside },
    ...options,
  });
}

async function shows(made: StoryCase): Promise<void> {
  await expect.element(testId('ticket-title')).toHaveTextContent(made.title);
  for (const fact of made.facts) await expect.element(testId('ticket-facts')).toHaveTextContent(fact);
  if (made.next === null) expect(testId('next-step').query()).toBeNull();
  else await expect.element(testId('next-step')).toHaveTextContent(made.next);
  await expect
    .poll(titles)
    .toEqual(made.lines.map((line) => (line instanceof RegExp ? expect.stringMatching(line) : line)));
  await expect.poll(rows).toEqual(made.now.map((row) => (row instanceof RegExp ? expect.stringMatching(row) : row)));
}

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('a closed ticket dragged back by mistake', () => {
  test('is closed as before after Undo: its pull request counts and its story tells no fix', async () => {
    const own = (id: string, field: string, from: string | null, to: string | null, hours: number) => ({
      ...changeOf(id, field, from, to, 'u-alice'),
      createdAt: ago(hours),
    });
    const fixes = (id: string, live: string[], to: object, hours: number) => ({
      ...own(id, 'fixes', null, null, hours),
      from: { live },
      to,
    });
    const history = [
      { ...own('h-closed', 'status', 'fix-merged', 'closed', 72), actor: { kind: 'system' }, via: 'job' },
      own('h-moved', 'status', 'closed', 'in-progress', 0.02),
      fixes('h-dropped', ['acme/shop#203'], { live: [], reason: 'moved_back_on_board' }, 0.02),
      own('h-back', 'status', 'in-progress', 'closed', 0.01),
      own('h-mark', 'status_taken_back', 'in-progress', 'closed', 0.01),
      fixes('h-returned', [], { live: ['acme/shop#203'], reason: 'move_taken_back', undoes: 'h-dropped' }, 0.01),
    ];
    const url = 'https://github.com/acme/shop/pull/203';
    const desk = await openPages('/board', {
      tickets: [
        ticketOf(1, 'closed', 'Order mail fails', {
          status: { key: 'closed', name: 'Closed', category: 'done', color: '#64748b' },
          closedAt: ago(72),
          history,
          historyTotal: history.length,
          links: [{ id: 'l-203', kind: 'pr', url, number: 203, state: 'merged', createdAt: ago(90) }],
          lifecycle: { environments: [{ key: 'production', name: 'Production', isClosing: true, fixed: true }] },
        }),
      ],
      workflow: {
        ...STORY_WORKFLOW,
        transitions: [
          { id: 'reopen', from: 'closed', to: 'in-progress', name: 'Reopen' },
          { id: 'close', from: 'in-progress', to: 'closed', name: 'Close' },
        ],
      },
      me: { githubLogin: 'alice', githubVisible: true },
      lifecycles: {
        'DESK-1': {
          configured: true,
          fixes: [{ repo: 'acme/shop', prNumber: 203, url, source: 'pr_link', mergedAt: ago(80), required: true }],
          environments: [
            { key: 'production', name: 'Production', position: 0, isClosing: true, enabled: true, fixed: null },
          ],
        },
      },
    });
    const column = (status: string) => document.querySelector(`[data-status="${status}"]`);
    await expect.element(testId('card-title').first()).toBeVisible();

    await userEvent.dragAndDrop(
      document.querySelector('[data-ticket="DESK-1"]') ?? document.body,
      column('in-progress') ?? document.body,
      { timeout: 10_000 },
    );
    await barSays('DESK-1 moved to In progress.');
    await button('Undo').click();
    await barSays('DESK-1 is back in Closed.');
    expect(desk.written('POST', '/api/tickets/DESK-1/status')).toEqual([
      { status: 'in-progress', force: false },
      { status: 'closed', force: false, takeBack: true },
    ]);
    await desk.go('/tickets/DESK-1');

    await expect.element(testId('next-step')).toHaveTextContent('Fix live for 3 d.');
    await expect.poll(titles).toContainEqual(expect.stringContaining('You opened it again and took it back'));
    expect(titles().join('\n')).toContain('#203');
    expect(titles().join('\n')).not.toMatch(/dropped|counted/);
    expect(document.body.textContent).not.toContain('Does not count');
  });
});

describe.each(CASE_KEYS)('%s', (key) => {
  test('tells what it is, who has it, what comes next, and everything that happened', async () => {
    const made = caseOf(key);
    await open(made);

    await shows(made);
  });

  test.each(SIZES)('keeps everything on the screen and passes axe in both themes on $name', async (size) => {
    await page.viewport(size.width, size.height);
    await open(caseOf(key));
    await expect.element(testId('story-now')).toBeVisible();
    await expect.poll(() => titles().length).toBeGreaterThan(0);

    await settled();
    expect(sideways()).toEqual([]);
    await inBothModes();
  });
});

describe('the parts of the story', () => {
  test('a pull request says its checks by name, its review and what it closes', async () => {
    const made = caseOf('SHOP-1');
    await open(made);

    await expect.element(testId('pull-ci')).toHaveTextContent('2 checks failed: unit / checkout and e2e / guest order');
    await expect.element(testId('pull-review')).toHaveTextContent('No review yet');
    await expect.element(button('Open #1742')).not.toBeInTheDocument();
    await expect.element(testId('ticket-second')).toHaveTextContent('Open #1742');
    await expect.element(testId('ticket-second')).toHaveAttribute('href', 'https://github.com/acme/shop/pull/1742');
  });

  test('a pull request that does not count is folded with its reason', async () => {
    await open(caseOf('SHOP-7'));

    await button('1 more pull request').click();

    await expect.element(testId('pulls-aside')).toHaveTextContent('Does not count. Closed without a merge.');
  });

  test('a guess a person corrected is folded and the correction leads', async () => {
    await open(caseOf('KIOSK-2'));

    await expect.element(page.getByText('It is the paper sensor, not the printer driver.')).toBeVisible();
    expect(page.getByText('The paper sensor reports late.').query()).toBeNull();
    await button('Show the guess').click();
    await expect.element(testId('analysis')).toHaveTextContent('The paper sensor reports late.');
  });

  test('a move of somebody opens on a click and says what it was before', async () => {
    await open(caseOf('SHOP-2'));

    await button("Dana's AI moved it to To do").click();

    await expect.element(testId('story-details')).toHaveTextContent('Before: Backlog');
  });

  test('a longer story offers what people wrote, what AI clients wrote and what changed', async () => {
    await open(caseOf('SHOP-12'));
    await expect.poll(() => titles().length).toBe(12);

    await page.getByRole('button', { name: 'Everything, change what you see' }).click();
    await page.getByRole('menuitemradio', { name: 'What people wrote' }).click();

    await expect.poll(titles).toEqual(['You answered']);
    await page.getByRole('button', { name: 'What people wrote, change what you see' }).click();
    await page.getByRole('menuitemradio', { name: 'What AI clients wrote' }).click();
    await expect.poll(titles).toEqual(["Bob's AI asked", "Jonas's AI"]);
  });

  test('what is new since the last visit has a line, and a button above the comment box leads there', async () => {
    const made = caseOf('SHOP-1');
    await page.viewport(390, 844);
    await open(made, { me: { githubLogin: 'alice', githubVisible: true, lastVisitAt: ago(29.5) } });

    await expect.element(testId('story-new')).toHaveTextContent(/^New since /);
    await expect.element(testId('arrived')).toHaveTextContent(/^New since /);
    expect(window.scrollY).toBe(0);
    await testId('arrived').click();

    await expect.poll(() => testId('arrived').query()).toBeNull();
    await expect.poll(() => testId('story-new').element().getBoundingClientRect().top).toBeLessThan(window.innerHeight);
  });

  test('opened from Today or a notice, a wide screen starts at the new line, and the address loses it', async () => {
    const made = caseOf('SHOP-12');
    const desk = await open(
      made,
      { me: { githubLogin: 'alice', githubVisible: true, lastVisitAt: ago(32) } },
      '?at=new',
    );

    await expect.element(testId('story-new')).toBeVisible();
    await expect.poll(desk.path).toBe('/tickets/SHOP-12');
    const main = () => document.getElementById('main');
    await expect.poll(() => main()?.scrollTop ?? 0).toBeGreaterThan(0);
    const line = testId('story-new').element().getBoundingClientRect();
    expect(line.top).toBeGreaterThanOrEqual(0);
    expect(line.top).toBeLessThan(window.innerHeight / 2);
    await expect.poll(() => testId('arrived').query()).toBeNull();
  });

  test('the file opens here', async () => {
    await open(caseOf('SHOP-14'));

    await button('Open basket-old-price.png').click();

    await expect.element(testId('attachment-preview-image')).toBeInTheDocument();
    await expect.element(page.getByRole('dialog')).toHaveTextContent('basket-old-price.png');
  });

  test('tickets with the same failure, open parts and waiting tickets are folded lists below', async () => {
    await open(caseOf('DESK-7'));

    await button('1 ticket has the same failure').click();

    await expect.element(testId('grouped-DESK-8')).toHaveTextContent('3 errors, last 2 h ago.');
  });

  test('Details say where it belongs, how its release is followed and when it was made', async () => {
    await open(caseOf('SHOP-14'));

    await button('Details').click();

    await expect.element(testId('ticket-details')).toHaveTextContent('Followed until it is live.');
    await expect.element(testId('ticket-details')).toHaveTextContent(/Made\d{1,2} \w{3} \d{2}:\d{2} by you/);
    await expect.element(testId('project-board')).toHaveAttribute('href', '/board?project=SHOP');
  });

  test('a path in the stack may break after a slash only, and is read as it came', async () => {
    await page.viewport(390, 844);
    await open(caseOf('SHOP-1'));
    await expect.element(testId('stack-frames').first()).toBeVisible();
    const places = [...document.querySelectorAll('[data-testid="stack-frames"] li > span')];
    const pieces = (place: Element) => {
      const found: string[] = [''];
      for (const node of place.childNodes) {
        if (node.nodeName === 'WBR') found.push('');
        else found[found.length - 1] += node.textContent ?? '';
      }
      return found;
    };

    expect(places.length).toBeGreaterThan(0);
    for (const place of places) {
      expect(pieces(place)).toEqual((place.textContent ?? '').split(/(?<=\/)/));
    }
    expect(places.some((place) => pieces(place).length > 1)).toBe(true);
  });

  test('Details opened at the foot of a phone stand above the comment box', async () => {
    await page.viewport(390, 844);
    await open(caseOf('SHOP-14'));
    await expect.element(button('Details')).toBeVisible();
    window.scrollTo(0, document.documentElement.scrollHeight);
    const boxTop = () => document.querySelector('[data-comment-box]')?.getBoundingClientRect().top ?? 0;

    await button('Details').click();

    await expect.element(testId('ticket-details')).toBeVisible();
    await expect
      .poll(() => testId('ticket-details').element().getBoundingClientRect().bottom - boxTop())
      .toBeLessThanOrEqual(0);
    expect(testId('ticket-details').element().getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
  });
});

describe('who does not see GitHub', () => {
  test('finds no number, title, author or check anywhere, and none in the prompt', async () => {
    const hidden = withoutGithub(caseOf('SHOP-7'), 2);
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => copied.push(text) },
    });
    await open(hidden, { me: { githubVisible: false } });
    await expect.element(testId('links-hidden')).toHaveTextContent('2 GitHub links are hidden from you.');
    await expect.poll(titles).toContain('A fix was merged, moved to Fix merged');

    await testId('copy-prompt').click();

    await expect.poll(() => copied.length).toBe(1);
    const shown = `${document.body.textContent} ${copied[0]}`;
    expect(shown).not.toMatch(/#17\d\d|pull\/17|Show no date|Guess the date|checks? (failed|running)|Approved/);
  });
});

describe('when something is missing', () => {
  test.each([
    { part: 'lifecycle' as const, line: 'release-error', say: 'The environments could not be loaded.' },
    { part: 'attachments' as const, line: 'files-error', say: 'The files could not be loaded.' },
    { part: 'templates' as const, line: 'typed-sections-error', say: 'The sections could not be loaded.' },
  ])('$part failing says so in its place, and the rest stands', async ({ part, line, say }) => {
    const desk = await open(caseOf('SHOP-14'), { fail: new Set([part]) });

    await expect.element(testId(line)).toHaveTextContent(say);
    await expect.element(testId('ticket-title')).toBeVisible();
    await expect.poll(() => titles().length).toBeGreaterThan(2);
    desk.state.fail.clear();
    await testId(line).getByRole('button', { name: 'Try again' }).click();

    await expect.poll(() => testId(line).query()).toBeNull();
  });

  test.each(SIZES)('says what failed and as of when on $name, in both themes', async (size) => {
    await page.viewport(size.width, size.height);
    const desk = await open(caseOf('SHOP-1'), { fail: new Set(['lifecycle', 'attachments']) });
    await expect.element(testId('release-error')).toBeVisible();
    desk.state.fail.add('ticket');
    window.dispatchEvent(new Event('focus'));
    await expect.element(testId('ticket-refresh-error')).toHaveTextContent(/^As of \d{2}:\d{2}\./);

    await settled();
    expect(sideways()).toEqual([]);
    await inBothModes();
  });

  test.each([
    ['a commit', '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a', '4f9c2a7'],
    ['a long name', 'release-candidate-checkout-with-new-payment-provider-2026-12-28', null],
  ])('does not scroll sideways on a phone when %s arrived today', async (_name, version, short) => {
    await page.viewport(360, 800);
    const made = caseOf('SHOP-1');
    const named = <Part,>(part: Part): Part =>
      JSON.parse(JSON.stringify(part).replaceAll('2.14.1', version).replaceAll(ago(70), ago(1)));
    await open({ ...made, ticket: named(made.ticket), lifecycle: named(made.lifecycle) });
    await expect.element(testId('activity-chart')).toBeVisible();

    await settled();
    expect(sideways()).toEqual([]);
    const mark = testId('activity-release').last();
    await expect.element(mark).toHaveTextContent(short ?? version);
    expect(mark.element().getBoundingClientRect().right).toBeLessThanOrEqual(360);
  });

  test.each(SIZES)('shows nothing of GitHub on $name, in both themes', async (size) => {
    await page.viewport(size.width, size.height);
    await open(withoutGithub(caseOf('SHOP-19'), 1), { me: { githubVisible: false } });
    await expect.poll(titles).toEqual(['You opened an issue']);
    await expect.element(testId('links-hidden')).toBeVisible();

    await settled();
    expect(sideways()).toEqual([]);
    await inBothModes();
  });
});

describe('by keyboard', () => {
  test('tabs through the panel and the story, opens a fold, and y copies the prompt', async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => copied.push(text) },
    });
    await open(caseOf('SHOP-7'));
    await expect.element(testId('ticket-title')).toBeVisible();

    testId('ticket-back').element().focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(testId('ticket-key').element());
    await userEvent.keyboard('y');
    await expect.poll(() => copied.length).toBe(1);
    expect(copied[0]).toContain('SHOP-7');

    button('1 more pull request').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(testId('pulls-aside')).toBeVisible();
  });
});

describe('from Today to a ticket and back', () => {
  test('walks the list it came from with j and k, and returns to the same view', async () => {
    const tickets = [
      todayTicket('SHOP', 3, 'The order confirmation arrives twice', {
        severity: 'S1',
        in: 'in-progress',
        with: ['alice'],
      }),
      todayTicket('SHOP', 4, 'Search finds no umlauts', { severity: 'S3', in: 'in-progress', with: ['alice'] }),
    ];
    const desk = await openToday('/today?project=all&show=you', { tickets, feed: [] });
    await page.getByRole('link', { name: 'The order confirmation arrives twice' }).click();

    await expect.poll(desk.path).toBe('/tickets/SHOP-3');
    await expect.element(testId('ticket-position')).toHaveTextContent('1 of 2');
    await expect.element(testId('ticket-title')).toBeVisible();
    await userEvent.keyboard('j');
    await expect.poll(desk.path).toBe('/tickets/SHOP-4');
    await expect.element(testId('ticket-title')).toHaveFocus();
    await userEvent.keyboard('k');
    await expect.poll(desk.path).toBe('/tickets/SHOP-3');
    await testId('ticket-back').click();

    await expect.poll(desk.path).toBe('/today?project=all&show=you');
  });
});

describe('Try again on the sections of a ticket', () => {
  test('hands the focus to the headline', async () => {
    const desk = await open(caseOf('SHOP-14'), { fail: new Set(['templates']) });
    await expect.element(testId('typed-sections-error')).toBeVisible();
    const again = testId('typed-sections-error').getByRole('button', { name: 'Try again' }).element();
    again.focus();
    desk.state.fail.clear();

    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.poll(() => testId('typed-sections-error').query()).toBeNull();
    await expect.element(testId('ticket-title')).toHaveFocus();
  });
});
