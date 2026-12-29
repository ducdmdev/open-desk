import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import {
  AT,
  answerElsewhere,
  asking,
  commentOf,
  errorTicket,
  openPages,
  type PagesDesk,
  type PagesState,
  questionOf,
  ticketOf,
} from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const box = (name: string) => page.getByRole('textbox', { name, exact: true });
const word = (what: string) => page.getByRole('button', { name: new RegExp(`, change ${what}$`) });
const choice = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
const posted = (desk: PagesDesk) => desk.written('POST', '/api/tickets/DESK-1/comments');
const beats = () =>
  testId('story-beat')
    .elements()
    .map((line) => line.textContent ?? '');

const ALICE = [{ id: 'u-alice', handle: 'alice' }];

const PEOPLE = [
  { id: 'u-alice', handle: 'alice', displayName: 'Alice Novak' },
  { id: 'u-bob', handle: 'bob', displayName: 'Bob Miller' },
  { id: 'u-dana', handle: 'dana', displayName: 'Dana Fischer' },
];

const PLUS =
  'The mail server refuses addresses with a plus sign. Should the shop refuse them too, or may I change the mail server?';
const TWICE = 'May the kiosk print the receipt twice when the printer does not answer?';
const PAPER = 'Is the paper sensor the only part that reports late?';

const hoursBefore = (hours: number) => new Date(Date.parse(AT) - hours * 3_600_000).toISOString();

const plus = () => questionOf('q1', PLUS, 'alice', 'alice', hoursBefore(6));
const twice = () => questionOf('q2', TWICE, 'bob', 'alice', hoursBefore(5));
const paper = () => questionOf('q3', PAPER, 'bob', 'dana', hoursBefore(9));

function open(fields: Record<string, unknown>, options: Partial<PagesState> = {}, search = '') {
  return openPages(`/tickets/DESK-1${search}`, {
    tickets: [errorTicket(1, 'ready', { assignees: ALICE, ...fields }), ticketOf(2, 'backlog', 'Write the notes')],
    people: PEOPLE,
    ...options,
  });
}

function meanwhile(desk: PagesDesk, fields: Record<string, unknown>): void {
  const at = desk.state.tickets.findIndex((ticket) => ticket.key === 'DESK-1');
  const found = desk.state.tickets[at];
  if (found === undefined) throw new Error('no DESK-1');
  desk.state.tickets[at] = { ...found, ...fields };
}

function refresh(): void {
  window.dispatchEvent(new Event('focus'));
}

async function quiet(): Promise<void> {
  await settled();
  expect(sideways()).toEqual([]);
  await inBothModes();
}

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('an open question on the ticket', () => {
  test('stands in the panel with "Answer" as the strong button, and 1 step answers it', async () => {
    const desk = await open(asking(plus()));

    await expect.element(testId('asked-question')).toHaveTextContent('Your AI asks:');
    await expect.element(testId('asked-question')).toHaveTextContent(PLUS);
    await expect.element(testId('asked-question')).not.toHaveTextContent('more question');
    expect(testId('next-step').query()).toBeNull();
    await expect.element(testId('ticket-answer')).toHaveAttribute('data-variant', 'deep');
    await expect.element(testId('copy-prompt')).toHaveAttribute('data-variant', 'deep-outline');
    expect(testId('ticket-second').query()).toBeNull();
    await expect.element(box('Answer your AI')).toHaveAttribute('placeholder', 'Answer your AI');
    await expect.element(testId('comment-only')).toBeDisabled();
    await expect.element(testId('comment-submit')).toHaveTextContent('Answer');
    await expect.element(testId('comment-submit')).toBeDisabled();
    expect(testId('answer-which').query()).toBeNull();

    await testId('ticket-answer').click();
    await expect.element(box('Answer your AI')).toHaveFocus();
    await userEvent.keyboard('Change the mail server.');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');

    await expect.poll(() => posted(desk)).toEqual([{ body: 'Change the mail server.', answers: 'q1' }]);
    await expect.poll(() => testId('asked-question').query()).toBeNull();
    await expect.element(testId('next-step')).toBeVisible();
    await expect.element(box('Write a comment')).toHaveValue('');
    await expect.element(testId('comment-submit')).toHaveTextContent('Send');
    expect(testId('comment-only').query()).toBeNull();
    await expect.poll(beats).toContainEqual(expect.stringContaining('You answered'));
  });

  test('takes a question back as a comment and stays open, and the keys reach both buttons', async () => {
    const desk = await open(asking(plus()));
    await box('Answer your AI').fill('What do you mean by refuse?');

    for (let step = 0; step < 3 && document.activeElement !== testId('comment-only').element(); step += 1) {
      await userEvent.tab();
    }
    expect(document.activeElement).toBe(testId('comment-only').element());
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => posted(desk)).toEqual([{ body: 'What do you mean by refuse?' }]);
    await expect.element(testId('asked-question')).toBeVisible();
    await expect.element(box('Answer your AI')).toHaveValue('');
    await box('Answer your AI').fill('Refuse it.');
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    expect(document.activeElement).toBe(testId('comment-submit').element());
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => posted(desk).at(-1)).toEqual({ body: 'Refuse it.', answers: 'q1' });
  });

  test("of several is the reader's oldest, a word says which, and another one can be answered", async () => {
    const desk = await open(asking(paper(), plus(), twice()));

    await expect.element(testId('asked-question')).toHaveTextContent('Your AI asks:');
    await expect.element(testId('asked-question')).toHaveTextContent('2 more questions');
    await expect
      .element(testId('answer-which'))
      .toHaveTextContent('Answer to“The mail server refuses addresses with a plus…”');

    await word('the question').click();
    await expect
      .element(choice('The mail server refuses addresses with a plus…'))
      .toHaveAttribute('aria-checked', 'true');
    await expect.element(choice('May the kiosk print the receipt twice when…')).toBeVisible();
    await expect.element(choice('Is the paper sensor the only part that…')).toHaveTextContent("Bob's AI asks Dana");
    await choice('May the kiosk print the receipt twice when…').click();

    await expect.element(testId('asked-question')).toHaveTextContent("Bob's AI asks:");
    await expect.element(testId('asked-question')).toHaveTextContent(TWICE);
    await box("Answer Bob's AI").fill('Once is enough.');
    await testId('comment-submit').click();

    await expect.poll(() => posted(desk)).toEqual([{ body: 'Once is enough.', answers: 'q2' }]);
    await expect.element(testId('asked-question')).toHaveTextContent(PLUS);
    await expect.element(testId('asked-question')).toHaveTextContent('1 more question');
    await expect.element(box('Answer your AI')).toBeVisible();
  });

  test('for somebody else leaves a comment box until "Answer" is pressed', async () => {
    const desk = await open(asking(paper()));

    await expect.element(testId('asked-question')).toHaveTextContent("Bob's AI asks Dana:");
    await expect.element(box('Write a comment')).toBeVisible();
    await expect.element(testId('comment-submit')).toHaveTextContent('Send');
    expect(testId('comment-only').query()).toBeNull();

    await testId('ticket-answer').click();

    await expect.element(box("Answer Bob's AI")).toHaveFocus();
    await userEvent.keyboard('Yes, only that part.');
    await testId('comment-submit').click();
    await expect.poll(() => posted(desk)).toEqual([{ body: 'Yes, only that part.', answers: 'q3' }]);
  });

  test('for nobody left to ask, both locked out, is for whoever has the ticket', async () => {
    await open(asking(questionOf('q1', TWICE, 'bob', null, hoursBefore(5))));

    await expect.element(testId('asked-question')).toHaveTextContent("Bob's AI asks:");
    await expect.element(box("Answer Bob's AI")).toBeVisible();
    await expect.element(testId('comment-only')).toBeVisible();
  });

  test('is not asked by a finished ticket, whose story still tells what was asked', async () => {
    const done = { key: 'done', name: 'done', category: 'done', color: '#64748b' };
    await open({ status: done, comments: asking(plus()).comments });

    await expect.poll(beats).toContainEqual(expect.stringContaining('Your AI asked'));
    expect(testId('asked-question').query()).toBeNull();
    expect(testId('ticket-answer').query()).toBeNull();
    await expect.element(box('Write a comment')).toBeVisible();
    expect(testId('comment-only').query()).toBeNull();
  });

  test('opens with the cursor in the box when a link asks to answer it', async () => {
    const desk = await open(asking(plus(), twice()), {}, '?answer=q2');

    await expect.element(box("Answer Bob's AI")).toHaveFocus();
    await expect.element(testId('asked-question')).toHaveTextContent(TWICE);
    await expect.poll(desk.path).toBe('/tickets/DESK-1');
  });

  test('that is gone says so, and the text can go as a comment', async () => {
    const desk = await open(asking(plus()));
    await box('Answer your AI').fill('Refuse it.');
    meanwhile(desk, { questions: { open: [], answered: [] }, question: null, openQuestions: 0 });

    await testId('comment-submit').click();

    await expect.element(testId('comment-error')).toHaveTextContent('The question is gone. Send it as a comment.');
    await expect.element(box('Write a comment')).toHaveValue('Refuse it.');
    await testId('comment-submit').click();
    await expect.poll(() => posted(desk).at(-1)).toEqual({ body: 'Refuse it.' });
  });
});

describe('somebody answers while the reader writes', () => {
  test('first: the answer is stored, and the bar says who was faster', async () => {
    const desk = await open(asking(plus()));
    await box('Answer your AI').fill('Change the mail server.');
    answerElsewhere(desk, 'DESK-1', 'q1', { by: 'dana', text: 'Refuse it.', via: 'ui' });

    await testId('comment-submit').click();

    await barSays('Dana answered first. Yours is there too.');
    await expect.element(box('Write a comment')).toHaveValue('');
    await expect.poll(beats).toContainEqual(expect.stringContaining('Dana Fischer answered'));
    await expect.poll(beats).toContainEqual(expect.stringContaining('You answered'));
  });

  test('through an AI client: the box keeps the answer and says who was first', async () => {
    const desk = await open(asking(plus()));
    await box('Answer your AI').fill('Change the mail server.');
    answerElsewhere(desk, 'DESK-1', 'q1', { by: 'dana', text: 'Refuse it.', via: 'mcp' });
    refresh();

    await expect.element(testId('answered-note')).toHaveTextContent("Dana's AI answered first.");
    await expect.poll(() => testId('asked-question').query()).toBeNull();
    await expect.element(box('Answer your AI')).toHaveValue('Change the mail server.');
    await userEvent.click(box('Answer your AI'));
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}');

    await expect.poll(() => posted(desk)).toEqual([{ body: 'Change the mail server.', answers: 'q1' }]);
    await barSays("Dana's AI answered first. Yours is there too.");
    await expect.poll(() => testId('answered-note').query()).toBeNull();
  });

  test('an empty box goes back to a comment box', async () => {
    const desk = await open(asking(plus()));
    await expect.element(box('Answer your AI')).toBeVisible();
    answerElsewhere(desk, 'DESK-1', 'q1', { by: 'dana', text: 'Refuse it.', via: 'mcp' });
    refresh();

    await expect.element(box('Write a comment')).toBeVisible();
    expect(testId('answered-note').query()).toBeNull();
    expect(testId('comment-only').query()).toBeNull();
  });

  test('a question that comes while a comment is typed does not turn it into an answer', async () => {
    const desk = await open({});
    await box('Write a comment').fill('Looks fine.');
    meanwhile(desk, asking(plus()));
    refresh();

    await expect.element(testId('asked-question')).toBeVisible();
    await expect.element(testId('comment-submit')).toHaveTextContent('Send');
    await userEvent.click(box('Write a comment'));
    await userEvent.keyboard('{Control>}{Enter}{/Control}');

    await expect.poll(() => posted(desk)).toEqual([{ body: 'Looks fine.' }]);
    await expect.element(box('Answer your AI')).toBeVisible();
  });
});

describe('a typed answer', () => {
  test('is kept with the question it answers, and signing out asks first', async () => {
    const desk = await open(asking(plus(), twice()));
    await word('the question').click();
    await choice('May the kiosk print the receipt twice when…').click();
    await box("Answer Bob's AI").fill('Once is enough.');

    await desk.go('/tickets/DESK-2');
    await expect.element(testId('ticket-title')).toHaveTextContent('Write the notes');
    await desk.go('/tickets/DESK-1');

    await expect.element(box("Answer Bob's AI")).toHaveValue('Once is enough.');
    await expect.element(testId('asked-question')).toHaveTextContent(TWICE);
    await button('Your account').click();
    await testId('sign-out').click();
    await barSays('What you typed is not sent. Leave?');
    await button('Stay').click();
    await expect.element(box("Answer Bob's AI")).toHaveValue('Once is enough.');
  });
});

describe('a link that asks to answer', () => {
  const DRAFT = 'desk.draft.u-alice.DESK-1';

  test('takes a restored text to its question, also one that had none', async () => {
    window.localStorage.setItem(DRAFT, 'Once is enough.');

    await open(asking(plus(), twice()), {}, '?answer=q2');

    await expect.element(box("Answer Bob's AI")).toHaveValue('Once is enough.');
    await expect.element(box("Answer Bob's AI")).toHaveFocus();
    expect(window.localStorage.getItem(`${DRAFT}:answers`)).toBe('q2');
  });

  test('to a question answered meanwhile keeps what the box answers', async () => {
    window.localStorage.setItem(DRAFT, 'Change the mail server.');
    window.localStorage.setItem(`${DRAFT}:answers`, 'q1');
    const dana = { userId: 'u-dana', handle: 'dana', name: 'Dana Fischer' };
    const once = { id: 'a2', text: 'Once.', by: dana, via: 'ui' as const, at: AT };
    const questions = { open: [plus()], answered: [{ ...twice(), answers: [once] }] };

    await open({ ...asking(plus()), questions }, {}, '?answer=q2');

    await expect.element(box('Answer your AI')).toHaveValue('Change the mail server.');
    await expect.element(box('Answer your AI')).toHaveFocus();
  });

  test('without a text in the box starts from the reader, whatever was kept before', async () => {
    window.localStorage.setItem(`${DRAFT}:answers`, 'q2');

    await open(asking(plus(), twice()));

    await expect.element(box('Answer your AI')).toHaveValue('');
    await expect.element(testId('asked-question')).toHaveTextContent(PLUS);
  });
});

describe('the story of a question', () => {
  const answered = (id: string, to: string, hours: number) => ({
    ...commentOf(id, 'Change the mail server.', 'u-alice'),
    answers: to,
    createdAt: hoursBefore(hours),
  });
  const said = (id: string, hours: number) => ({ ...commentOf(id, `Note ${id}.`), createdAt: hoursBefore(hours) });
  const asked = (id: string, text: string, hours: number) => ({
    ...commentOf(id, text, 'u-alice'),
    kind: 'question',
    via: 'mcp',
    createdAt: hoursBefore(hours),
  });
  const beat = (id: string) => () => document.getElementById(`story-comment-${id}`);

  test('names the question above its answer where something lies between, and leads there', async () => {
    await open({
      comments: [
        asked('q1', PLUS, 8),
        said('c1', 7),
        answered('a1', 'q1', 6),
        asked('q2', TWICE, 5),
        answered('a2', 'q2', 4),
      ],
    });

    await expect
      .element(testId('answered-question'))
      .toHaveTextContent('Go to the question “The mail server refuses addresses with a plus…”');
    expect(testId('answered-question').elements()).toHaveLength(1);

    await testId('answered-question').click();

    await expect.poll(() => document.activeElement === beat('q1')()).toBe(true);
  });

  test('unfolds the earlier lines and shows everything again to lead there', async () => {
    const between = Array.from({ length: 12 }, (_, at) => said(`c${at}`, 20 - at));
    await open({ comments: [asked('q1', PLUS, 30), ...between, answered('a1', 'q1', 1)] });
    await expect.element(testId('story-earlier')).toBeVisible();
    expect(beat('q1')()).toBeNull();

    await testId('answered-question').click();

    await expect.poll(() => document.activeElement === beat('q1')()).toBe(true);
    await word('what you see').click();
    await page.getByRole('menuitemradio', { name: 'What people wrote' }).click();
    expect(beat('q1')()).toBeNull();
    await testId('answered-question').click();

    await expect.poll(() => document.activeElement === beat('q1')()).toBe(true);
  });
});

describe('the card of the board', () => {
  test('says that an AI client asks, in the warning tone', async () => {
    await openPages('/board', {
      tickets: [errorTicket(1, 'ready', { assignees: ALICE, ...asking(plus()) })],
      people: PEOPLE,
    });

    await expect.element(testId('card-step')).toHaveTextContent('Your AI asks');
    await expect.element(testId('card-step')).toHaveClass('text-warning-ink');
  });
});

const SIZES = [
  { name: 'a wide screen', width: 1440, height: 900 },
  { name: 'a phone', width: 375, height: 812 },
];

describe.each(SIZES)('no finding and no sideways scroll on $name', ({ width, height }) => {
  beforeEach(async () => {
    await page.viewport(width, height);
  });

  test('with several questions, a long one and a draft', async () => {
    const long = questionOf(
      'q1',
      `${PLUS} ${'PaymentProviderTimeoutException_'.repeat(4)}`,
      'alice',
      'alice',
      hoursBefore(6),
    );
    await open(asking(long, twice()));
    await box('Answer your AI').fill('Refuse it.');
    await expect.element(testId('answer-which')).toBeVisible();

    await quiet();
  });

  test('with an answer that came first', async () => {
    const desk = await open(asking(plus()));
    await box('Answer your AI').fill('Refuse it.');
    answerElsewhere(desk, 'DESK-1', 'q1', { by: 'dana', text: 'No.', via: 'ui' });
    await desk.go('/tickets/DESK-2');
    await expect.element(testId('ticket-title')).toHaveTextContent('Write the notes');
    await desk.go('/tickets/DESK-1');
    await expect.element(testId('answered-note')).toBeVisible();
    expect(testId('arrived').query()).toBeNull();

    await quiet();
  });
});

describe('on a phone', () => {
  test('the answer has a line of its own above its buttons, each 44 px high', async () => {
    await page.viewport(375, 812);
    await open(asking(plus()));
    await expect.element(box('Answer your AI')).toBeVisible();

    const input = box('Answer your AI').element().getBoundingClientRect();
    const comment = testId('comment-only').element().getBoundingClientRect();
    const answer = testId('comment-submit').element().getBoundingClientRect();
    const form = testId('comment-box').element().getBoundingClientRect();

    expect(input.width).toBeGreaterThan(form.width - 40);
    expect(comment.top).toBeGreaterThanOrEqual(input.bottom);
    expect(Math.min(comment.height, answer.height)).toBeGreaterThanOrEqual(44);
    expect(answer.right).toBeLessThanOrEqual(375);
  });
});
