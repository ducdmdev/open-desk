import { exact } from '@web/say.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import {
  asking,
  commentOf,
  errorTicket,
  type FakeTicket,
  openPages,
  type PagesDesk,
  type PagesState,
  projectOf,
  questionOf,
  ticketOf,
} from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';
import { ago, EVERYONE } from './story-cases.ts';

const testId = (id: string) => page.getByTestId(id);

const SIZES = [
  { name: 'a wide screen', width: 1440, height: 700 },
  { name: 'a phone', width: 390, height: 700 },
];

const PHONE = { name: 'a phone', width: 390, height: 700 };

const titles = () =>
  [...document.querySelectorAll('[data-testid="story-title"]')].map((title) => title.textContent?.trim() ?? '');

const lineWith = (text: string) =>
  [...document.querySelectorAll('[data-testid="story-beat"]')].find((line) => line.textContent?.includes(text));

const box = () => testId('comment-box').element().getBoundingClientRect();

const comment = (number: number, hours: number) => ({
  ...commentOf(`c-old-${number}`, `Old note ${number}. The retry of the voucher client hides the real error.`),
  createdAt: ago(hours),
});

const commented = (count: number) =>
  errorTicket(1, 'ready', {
    createdAt: ago(200),
    occurrences: { count: 12, firstSeenAt: ago(200), lastSeenAt: ago(1) },
    analysis: null,
    triageModel: null,
    suspectedRootCause: null,
    comments: Array.from({ length: count }, (_, index) => comment(index + 1, 100 - index)),
  });

function open(ticket: ReturnType<typeof commented>, search = ''): Promise<PagesDesk> {
  return openPages(`/tickets/${ticket.key}${search}`, { tickets: [ticket], people: EVERYONE });
}

async function inView(text: string): Promise<void> {
  await expect
    .poll(() => {
      const line = lineWith(text)?.getBoundingClientRect();
      if (line === undefined) return 'no line';
      return line.top >= 0 && line.bottom <= box().top + 1 ? 'in view' : `at ${line.top} to ${line.bottom}`;
    })
    .toBe('in view');
}

const refresh = () => window.dispatchEvent(new Event('focus'));

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('a sent comment', () => {
  test.each(SIZES)('is shown above the box, and the focus stays in it, on $name', async (size) => {
    await page.viewport(size.width, size.height);
    await open(commented(9));
    await expect.poll(() => titles().length).toBeGreaterThan(9);

    await testId('comment-input').fill('The retry makes it worse.');
    await userEvent.click(testId('comment-submit'));

    await inView('The retry makes it worse.');
    await expect.element(testId('comment-input')).toHaveFocus();
    await expect.element(testId('comment-input')).toHaveValue('');
  });

  test('brings the filter back to everything when it hides the line', async () => {
    await open(commented(9));
    await page.getByRole('button', { name: 'Everything, change what you see' }).click();
    await page.getByRole('menuitemradio', { name: 'What changed' }).click();
    await expect.poll(() => lineWith('Old note 9.')).toBeUndefined();

    await testId('comment-input').fill('Found it.');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');

    await inView('Found it.');
    await expect.element(page.getByRole('button', { name: 'Everything, change what you see' })).toBeVisible();
  });

  test.each(SIZES)('that answers a question is shown the same way on $name', async (size) => {
    await page.viewport(size.width, size.height);
    const ticket = commented(9);
    const asked = asking(questionOf('q-1', 'Retry or not?', 'bob', 'alice', ago(120)));
    await open({ ...ticket, ...asked, comments: [...asked.comments, ...ticket.comments] });
    await expect.element(testId('comment-submit')).toHaveTextContent('Answer');

    await testId('comment-input').fill('Retry once, then stop.');
    await userEvent.click(testId('comment-submit'));

    await inView('Retry once, then stop.');
    await expect.element(testId('comment-input')).toHaveFocus();
  });
});

describe('a story that is read', () => {
  const others = (desk: PagesDesk, ...more: ReturnType<typeof comment>[]) => {
    const [ticket] = desk.state.tickets;
    if (ticket === undefined) throw new Error('no ticket');
    desk.state.tickets[0] = { ...ticket, comments: [...ticket.comments, ...more] };
    refresh();
  };
  const fresh = (number: number) => ({ ...comment(number, 0), createdAt: new Date().toISOString() });

  test('stays whole once it was shown whole', async () => {
    const desk = await open(commented(11));
    await expect.poll(() => titles().length).toBe(12);

    others(desk, fresh(21), fresh(22), fresh(23));

    await expect.poll(() => lineWith('Old note 23.')).toBeDefined();
    expect(titles()).toHaveLength(15);
    expect(testId('story-earlier').query()).toBeNull();
    expect(lineWith('Old note 1.')).toBeDefined();
  });

  test('keeps the line its shown part begins with once it is folded', async () => {
    const desk = await open(commented(20));
    await expect.element(testId('story-earlier')).toHaveTextContent('10 earlier lines');
    expect(lineWith('Old note 11.')).toBeDefined();

    others(desk, fresh(31), fresh(32));

    await expect.poll(() => lineWith('Old note 32.')).toBeDefined();
    await expect.element(testId('story-earlier')).toHaveTextContent('10 earlier lines');
    expect(lineWith('Old note 11.')).toBeDefined();
  });

  test('does not move the text under the eyes when a line arrives above it', async () => {
    await page.viewport(PHONE.width, PHONE.height);
    const desk = await open(commented(11));
    await expect.poll(() => titles().length).toBe(12);
    const read = () => lineWith('Old note 7.')?.getBoundingClientRect().top ?? Number.NaN;
    lineWith('Old note 7.')?.scrollIntoView({ block: 'start' });
    const before = read();

    others(desk, { ...comment(40, 98.5), createdAt: ago(98.5) });

    await expect.poll(() => lineWith('Old note 40.')).toBeDefined();
    await expect.poll(() => Math.abs(read() - before)).toBeLessThan(2);
  });
});

const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const word = (what: string) => button(new RegExp(`, change ${what}$`));
const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
const tick = (name: string) => page.getByRole('menuitemcheckbox', { name, exact: true });
const plain = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const focused = () => plain(document.activeElement?.textContent);

const at = (key: string, name: string) => ({ key, name, category: 'open', color: '#64748b' });

const failing = (fields: Record<string, unknown> = {}) =>
  errorTicket(1, 'ready', { status: at('ready', 'Ready'), ...fields });

const task = (number: number) =>
  ticketOf(number, 'backlog', `Write the notes of ${number}`, { status: at('backlog', 'Backlog'), source: 'desk' });

function desk1(first: FakeTicket, options: Partial<PagesState> = {}, rest: FakeTicket[] = []) {
  return openPages('/tickets/DESK-1', {
    tickets: [first, ...rest],
    projects: [projectOf('DESK', 'Default')],
    people: EVERYONE,
    ...options,
  });
}

const peer = (ticket: FakeTicket) => ({ key: ticket.key, title: ticket.title, status: ticket.status });

describe('a run of the AI agent that ends without a guess', () => {
  const unread = () => failing({ analysis: null, triageModel: null, suspectedRootCause: null });
  const ended = { end: 'failed', code: 'api_error_400', at: ago(0.01) };
  const idle = { cannotStart: null, lastProblem: null };

  test('is told as soon as the watched run ends, and shows an admin the code', async () => {
    const desk = await desk1(unread(), { analysis: { ...idle, running: true } });
    await expect.element(testId('story-reading')).toBeVisible();

    desk.state.analysis = { ...idle, running: false, lastRun: ended };

    await expect.element(page.getByRole('button', { name: 'The AI agent failed.' })).toBeVisible();
    expect(testId('story-reading').query()).toBeNull();
    await page.getByRole('button', { name: 'The AI agent failed.' }).click();
    await expect.element(testId('story-details')).toHaveTextContent('api_error_400');
  });

  test('keeps the code from a member', async () => {
    await desk1(unread(), { analysis: { ...idle, running: false, lastRun: ended }, role: 'member' });

    await expect.poll(titles).toContain('The AI agent failed.');
    expect(page.getByRole('button', { name: 'The AI agent failed.' }).query()).toBeNull();
  });
});

describe('release tracking that is paused', () => {
  test('is said in the table, with the way to the environments for an admin', async () => {
    const lifecycle = {
      configured: true,
      fixes: [],
      environments: [
        {
          key: 'production',
          name: 'Production',
          position: 0,
          isClosing: true,
          enabled: false,
          runningVersion: null,
          fixed: null,
          lapsed: null,
          coverage: { covered: 0, total: 0 },
        },
      ],
    };
    await desk1(failing(), { lifecycles: { 'DESK-1': lifecycle } });

    await expect.element(testId('release-none')).toHaveTextContent('Release tracking is paused.');
    await expect
      .element(page.getByRole('link', { name: 'Open environments' }))
      .toHaveAttribute('href', '/settings/projects/DESK/environments');
  });
});

describe('the time of the last error', () => {
  test('is exact on hover, as everywhere else', async () => {
    await openPages('/tickets/DESK-1', { tickets: [errorTicket(1)], releaseEnvironments: { DESK: ['Production'] } });

    await expect.element(testId('release-environment')).toHaveTextContent('128 errors, last');
    expect(testId('release-environment').element().querySelector('time')?.getAttribute('title')).toBe(
      exact('2026-11-25T07:56:00.000Z', new Date().toISOString()),
    );
  });
});

describe('many people', () => {
  const crowd = Array.from({ length: 12 }, (_, index) => ({
    id: `u-p${index}`,
    handle: `p${index}`,
    displayName: index === 0 ? 'Alice Novak' : `Person${index} Last`,
  }));

  test('are named up to 3, and the list says why no more can be ticked', async () => {
    const assignees = crowd.slice(1, 11).map(({ id, handle }) => ({ id, handle }));
    await desk1(failing({ assignees }), { people: crowd });
    await expect.element(testId('ticket-facts')).toHaveTextContent('and 8 more are on it.');

    await word('who is on it').click();

    await expect.element(testId('people-full')).toHaveTextContent('At most 10 people.');
    await expect.element(tick('Alice Novak')).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('looking for a ticket by its key', () => {
  test('lists it grey with why it cannot be chosen', async () => {
    const desk = await desk1(failing(), {}, [task(2)]);
    await testId('ticket-menu').click();
    await item('Link to a ticket').click();
    await item('Blocked by…').click();

    await testId('link-search').fill('desk-1');

    const row = testId('link-candidate-DESK-1');
    await expect.element(row).toHaveTextContent('It is this ticket.');
    await expect.element(row).toHaveAttribute('aria-disabled', 'true');
    await userEvent.keyboard('{Enter}');
    await row.click({ force: true });
    await expect.element(testId('link-dialog')).toBeVisible();
    expect(desk.calls.filter((call) => call.method === 'PUT')).toEqual([]);
    await settled();
    await inBothModes();
  });
});

describe('the trace of the first error', () => {
  const trace = '4bf92f3577b34da6a3ce929d0e0e47364bf92f3577b34da6a3ce929d0e0e4736';
  const traced = () =>
    failing({
      evidence: {
        excerpt: 'TypeError: no cart\n  at pay (src/pay.ts:4)',
        errorCode: null,
        exceptionType: 'TypeError',
        traceIds: [trace],
      },
    });

  const uncopied = async () => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: () => Promise.reject(new Error('refused')),
    });
    try {
      await button('Copy trace id').click();
      await barSays('Not copied. Select the text and copy it.');
    } finally {
      Reflect.deleteProperty(navigator.clipboard, 'writeText');
    }
  };

  test.each(SIZES)(
    'stands beside its button once it could not be copied, selected as a whole on $name',
    async (size) => {
      await page.viewport(size.width, size.height);
      await desk1(traced());
      await expect.element(button('Copy trace id')).toBeVisible();
      const id = testId('trace-id');
      expect(id.query()).toBeNull();

      await uncopied();
      await expect.element(id).toHaveTextContent(trace);
      await id.click();

      expect(window.getSelection()?.toString()).toBe(trace);
      await settled();
      expect(sideways()).toEqual([]);
    },
  );

  test('is cut in the middle where the page is narrow', async () => {
    await page.viewport(PHONE.width, PHONE.height);
    await desk1(traced());
    await uncopied();
    await expect.element(testId('trace-id')).toHaveTextContent(trace);

    const head = testId('trace-id').element().firstElementChild;

    expect(head?.scrollWidth).toBeGreaterThan(head?.clientWidth ?? 0);
    expect(testId('trace-id').element().scrollWidth).toBeLessThanOrEqual(testId('trace-id').element().clientWidth);
  });
});

describe('Take it', () => {
  test('is off while its save waits, and saves once', async () => {
    const desk = await desk1(failing());
    const take = testId('ticket-second');
    await expect.element(take).toHaveTextContent('Take it');
    desk.state.hang.add('ticket');

    await take.click();

    await expect.element(take).toBeDisabled();
    await take.click({ force: true });
    desk.release();
    await barSays('You have DESK-1.');
    expect(desk.written('PUT', '/api/tickets/DESK-1/assignees')).toHaveLength(1);
  });
});

describe('the focus after a relation is taken out', () => {
  test('goes to the next entry of the list, then to the box', async () => {
    await desk1(failing(), {}, [
      failing({ key: 'DESK-2', id: 't-2', canonicalKey: 'DESK-1' }),
      failing({ key: 'DESK-3', id: 't-3', canonicalKey: 'DESK-1' }),
    ]);
    await button('2 tickets have the same failure').click();

    button('Take it out: DESK-2').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.poll(focused).toBe('DESK-3');

    button('Take it out: DESK-3').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(testId('comment-input')).toHaveFocus();
  });

  test('goes to the heading of the list when the last entry of it goes', async () => {
    await desk1(failing(), {}, [
      failing({ key: 'DESK-2', id: 't-2', canonicalKey: 'DESK-1' }),
      failing({ key: 'DESK-3', id: 't-3', canonicalKey: 'DESK-1' }),
    ]);
    await button('2 tickets have the same failure').click();

    button('Take it out: DESK-3').element().focus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(focused).toBe('1 ticket has the same failure');
  });

  test('goes to the next word of the sentence, then to the box', async () => {
    const [first, second] = [task(4), task(5)];
    const relations = { parent: null, subTickets: [], openSubTicketCount: 0, blocks: [] };
    await desk1(failing({ relations: { ...relations, blockedBy: [peer(first), peer(second)] } }), {}, [first, second]);
    const out = async (key: string) => {
      await expect.element(button(`${key}, change the blocker`)).toBeVisible();
      button(`${key}, change the blocker`).element().focus();
      await userEvent.keyboard('{Enter}');
      await expect.element(item('Take it out')).toBeVisible();
      item('Take it out').element().focus();
      await userEvent.keyboard('{Enter}');
    };

    await out('DESK-4');
    await expect.poll(focused).toBe('DESK-5');

    await out('DESK-5');
    await expect.element(testId('comment-input')).toHaveFocus();
  });
});

describe('a refused list of people', () => {
  test('reads the list again by itself and says what to do', async () => {
    const desk = await desk1(failing(), { refusal: { status: 400, error: 'assignee_invalid' } });
    await expect.element(testId('ticket-facts')).toHaveTextContent('Nobody is on it.');
    const read = () => desk.calls.filter((call) => call.path === '/api/people').length;
    const before = read();

    await word('who is on it').click();
    await tick('Bob Miller').click();
    await userEvent.keyboard('{Escape}');

    await barSays('DESK-1 is not changed. The people you chose cannot take it. Choose again.');
    await expect.poll(read).toBeGreaterThan(before);
  });
});

describe('a move to a project that hides more', () => {
  test('says that the title will be hidden in part', async () => {
    const projects = [projectOf('DESK', 'Default'), projectOf('CARE', 'Care portal', 'healthcare-de')];
    await desk1(failing(), { projects, stricterProject: true, retitled: true });

    await testId('ticket-menu').click();
    await item('Move to another project').click();
    await item('Care portal').click();

    await expect
      .element(page.getByRole('alertdialog'))
      .toHaveTextContent(
        'Care portal hides more. Texts from GitHub are cleaned for good. Its title is hidden in part.',
      );
  });
});
