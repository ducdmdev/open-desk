import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { findingsWithin } from './axe-checks.ts';
import { BOARD_WORKFLOW, type BoardDesk, openBoard } from './board-desk.tsx';
import { changeOf } from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';
import { acmeTickets, errorFields, hoursAgo, PERSONS, ticketOf } from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const menuItem = (name: string) => page.getByRole('menuitem', { name, exact: true });
const sentence = () => page.getByRole('heading', { level: 1 });
const bar = () => page.getByText(/SHOP-1|SHOP-3|Saving/).last();
const column = (status: string) =>
  found(document.querySelector<HTMLElement>(`[data-status="${status}"]`), `status ${status}`);
const cardsIn = (status: string) =>
  [...document.querySelectorAll(`[data-status="${status}"] [data-testid="ticket-card"]`)].map((card) =>
    card.getAttribute('data-ticket'),
  );
const cards = () => [...document.querySelectorAll('[data-testid="ticket-card"]')];
const card = (key: string) => found(document.querySelector<HTMLElement>(`[data-ticket="${key}"]`), `card ${key}`);
const found = <T extends Element>(part: T | null | undefined, what: string): T => {
  if (part == null) throw new Error(`no ${what}`);
  return part;
};
const link = (key: string) => found(card(key).querySelector<HTMLAnchorElement>('[data-row]'), `link of ${key}`);
const group = (name: string) => found(document.querySelector<HTMLElement>(`[data-group="${name}"]`), `group ${name}`);
const statuses = (group: string) =>
  [...document.querySelectorAll(`[data-testid="board-group-${group}"] h3`)].map((heading) => heading.textContent);
const groupNames = () => [...document.querySelectorAll('[data-testid^="board-group-"] > h2')].map((h) => h.textContent);
const moves = (desk: BoardDesk, key: string) => desk.written('POST', `/api/tickets/${key}/status`);
const read = (element: Element | null) => element?.textContent?.replaceAll('\u00a0', ' ') ?? '';

function fire(target: Element, type: string, dataTransfer: DataTransfer): void {
  target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
}

async function open(path = '/board?project=all', fields: Parameters<typeof openBoard>[1] = {}) {
  const desk = await openBoard(path, fields);
  await expect.element(testId('card-title').first()).toBeVisible();
  return desk;
}

async function openMove(key: string): Promise<void> {
  await page.elementLocator(card(key)).hover();
  await testId(`move-menu-${key}`).click();
}

async function choose(key: string, status: string): Promise<void> {
  await openMove(key);
  await menuItem(status).click();
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('the groups', () => {
  test('hold the statuses in workflow order, each with its number, and an empty status only its heading', async () => {
    await open();

    expect(groupNames()).toEqual(['Waiting3', 'In work3', 'On the way1', 'Done1']);
    expect(statuses('waiting')).toEqual(['Backlog0', 'To do3']);
    expect(statuses('work')).toEqual(['In progress2', 'In review1']);
    expect(statuses('way')).toEqual(['Fix merged1']);
    expect(statuses('done')).toEqual(['Closed1']);
    expect(column('backlog').querySelector('ol')).toBeNull();
    expect(document.querySelector('[data-status="archived"]')).toBeNull();
  });

  test('keep a ticket whose status is gone under Unknown status at the end of Waiting', async () => {
    const gone = ticketOf('SHOP', 9, 'Left behind', {});
    const tickets = [...acmeTickets(), { ...gone, status: { ...gone.status, key: 'needs-info', name: 'Needs info' } }];
    await open('/board?project=all', { tickets });

    expect(statuses('waiting')).toEqual(['Backlog0', 'To do3', 'Unknown status1']);
    expect(cardsIn('unknown')).toEqual(['SHOP-9']);
  });

  test('take a workflow with no roles, two archive statuses and tickets grouped under another', async () => {
    const plain = {
      ...BOARD_WORKFLOW,
      statuses: [
        ...BOARD_WORKFLOW.statuses.map((status) => ({ ...status, lifecycleRole: null })),
        { ...BOARD_WORKFLOW.statuses.at(-1), id: 's-declined', key: 'declined', name: 'Declined', position: 10 },
      ] as typeof BOARD_WORKFLOW.statuses,
    };
    const tickets = acmeTickets().map((ticket) =>
      ticket.key === 'SHOP-4' ? { ...ticket, canonicalKey: 'SHOP-3', canonicalTicketId: 't-SHOP-3' } : ticket,
    );
    await open('/board?project=all', { workflow: plain, tickets });

    expect(groupNames()).toEqual(['Waiting3', 'In work3', 'On the way0', 'Done1']);
    expect(document.querySelector('[data-status="declined"]')).toBeNull();
    expect(document.querySelector('[data-ticket="SHOP-4"]')).toBeNull();
    await expect.element(sentence()).toHaveTextContent('7 tickets.');
  });
});

describe('a card', () => {
  test('says headline, severity, key, the errors of 24 hours and what comes next', async () => {
    await open();

    expect(read(card('SHOP-1'))).toContain('The basket could not be read');
    expect(read(card('SHOP-1'))).toContain('S1');
    expect(read(card('SHOP-1'))).toContain('SHOP-1');
    expect(read(card('SHOP-1'))).toContain('138 in 24 h');
    expect(read(card('SHOP-1'))).not.toMatch(/\bError\b/);
    const steps = ['SHOP-1', 'SHOP-2', 'SHOP-3', 'KIOSK-5', 'KIOSK-6', 'SHOP-7', 'SHOP-8'].map((key) =>
      read(card(key).querySelector('[data-testid="card-step"]')),
    );
    expect(steps).toEqual([
      'Unassigned',
      'Needs a review',
      'No pull request',
      'Waits for Production',
      'New',
      'Closed',
      'Muted',
    ]);
    expect(read(card('SHOP-2'))).not.toMatch(/24 h/);
    expect(card('SHOP-2').querySelector('[data-testid="project-chip"]')).toBeNull();
  });

  test('says where alone it happens, the project of a moved key, and faces with +1', async () => {
    const tickets = [
      ticketOf('SHOP', 9, 'Broke on Dev', { ...errorFields(2, 0), environments: ['dev'] }),
      { ...ticketOf('KIOSK', 2, 'Moved from the shop'), key: 'SHOP-30' },
      ticketOf('SHOP', 10, 'Many hands', { with: ['alice', 'bob', 'dana'] }),
    ];
    await open('/board?project=all', { tickets });

    expect(card('SHOP-9').textContent).toContain('Only on Dev');
    expect(card('SHOP-30').querySelector('[data-testid="project-chip"]')?.textContent).toBe('Store kiosk');
    expect(card('SHOP-10').textContent).toContain('+1');
    expect(card('SHOP-10').textContent).toContain(`You, ${PERSONS.bob.displayName}`);
    await expect.element(testId('card-key').first()).toHaveAttribute('title', 'Online shop');
  });

  test('is one link: a click anywhere opens the ticket, also on the key', async () => {
    const desk = await open();

    await userEvent.click(card('SHOP-1'), { position: { x: 200, y: 8 } });
    await expect.poll(desk.path).toBe('/tickets/SHOP-1');
    await expect.element(testId('ticket-detail')).toBeVisible();
    await testId('ticket-back').click();
    await expect.poll(() => document.querySelector('[data-ticket="SHOP-3"]')).not.toBeNull();
    expect(link('SHOP-3').getAttribute('href')).toBe('/tickets/SHOP-3');
    await userEvent.click(found(card('SHOP-3').querySelector('[data-testid="card-key"]'), 'key of SHOP-3'));

    await expect.poll(desk.path).toBe('/tickets/SHOP-3');
  });

  test('breaks a long code after its separators, three lines at most, all of it on hover', async () => {
    const title = 'ROLES-DEACTIVATE_CONFLICT_IN-USE.BY_ANOTHER-ADMINISTRATOR/SESSION_OF-THE_SAME.DESK_AND-MORE';
    await open('/board?project=all', { tickets: [ticketOf('SHOP', 9, title)] });

    const headline = link('SHOP-9');
    const line = Number.parseFloat(getComputedStyle(headline).lineHeight);
    expect(headline.getBoundingClientRect().height).toBeLessThanOrEqual(line * 3 + 1);
    expect(headline.querySelectorAll('wbr').length).toBeGreaterThan(5);
    expect(headline.title).toBe(title);
  });

  test('puts Move on the lower edge of its card, over no words, also on the last card of a group', async () => {
    await open();
    const words = () =>
      [...document.querySelectorAll('[data-testid="ticket-card"]')].flatMap((one) => {
        const walker = document.createTreeWalker(one, NodeFilter.SHOW_TEXT);
        const found: DOMRect[] = [];
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          if ((node.textContent ?? '').trim() === '' || node.parentElement?.closest('button, .sr-only') !== null) {
            continue;
          }
          const range = document.createRange();
          range.selectNodeContents(node);
          found.push(...range.getClientRects());
        }
        return found;
      });

    for (const one of cards()) {
      const key = one.getAttribute('data-ticket') ?? '';
      await page.elementLocator(one).hover();
      const button = testId(`move-menu-${key}`).element();
      const box = button.getBoundingClientRect();
      const { borderTopWidth, borderBottomWidth } = getComputedStyle(button);
      const edges = [Number.parseFloat(borderTopWidth), Number.parseFloat(borderBottomWidth)] as const;
      const move = new DOMRect(box.x, box.y + edges[0], box.width, box.height - edges[0] - edges[1]);
      const covered = words().filter(
        (text) => text.left < move.right && text.right > move.left && text.top < move.bottom && text.bottom > move.top,
      );

      expect(covered, key).toEqual([]);
      expect(Math.abs((move.top + move.bottom) / 2 - one.getBoundingClientRect().bottom), key).toBeLessThanOrEqual(1);
      const faces = one.querySelector('[data-testid="card-faces"]')?.getBoundingClientRect();
      expect(faces === undefined || faces.bottom <= box.top || faces.right <= box.left, key).toBe(true);
    }
  });

  test('offers Move as a target of 24 px while its card is under the pointer', async () => {
    await open();

    await page.elementLocator(card('SHOP-1')).hover();

    expect(testId('move-menu-SHOP-1').element().getBoundingClientRect().height).toBeGreaterThanOrEqual(24);
    expect(await findingsWithin(card('SHOP-1'))).toEqual([]);
  });

  test('opens the ticket on a press on its faces', async () => {
    const desk = await open();

    await page.elementLocator(card('SHOP-4')).getByTestId('card-faces').click();

    await expect.poll(desk.path).toBe('/tickets/SHOP-4');
  });

  test('takes Move away from a card that was clicked with a held key, once the pointer left', async () => {
    await open();
    const move = () => found(testId('move-menu-SHOP-4').element().parentElement, 'place of Move');
    document.addEventListener('click', (event) => event.preventDefault(), { capture: true, once: true });

    await page
      .elementLocator(card('SHOP-4'))
      .getByTestId('card-faces')
      .click({ modifiers: ['Meta'] });
    await userEvent.unhover(card('SHOP-4'));

    expect(card('SHOP-4').contains(document.activeElement)).toBe(true);
    await expect.poll(() => getComputedStyle(move()).opacity).toBe('0');
  });

  test('offers Move to who points at it or tabs to it', async () => {
    await open();
    const move = () => found(testId('move-menu-SHOP-1').element().parentElement, 'place of Move');

    expect(getComputedStyle(move()).opacity).toBe('0');
    await userEvent.hover(card('SHOP-1'));
    await expect.poll(() => getComputedStyle(move()).opacity).toBe('1');
    await userEvent.unhover(card('SHOP-1'));
    link('SHOP-1').focus();
    await userEvent.tab();
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(link('SHOP-1'));
    await expect.poll(() => getComputedStyle(move()).opacity).toBe('1');
  });
});

function many(count: number, status: Parameters<typeof ticketOf>[3] = {}) {
  return Array.from({ length: count }, (_, index) =>
    ticketOf('SHOP', index + 100, `Ticket number ${index + 100}`, {
      updatedAt: hoursAgo(1 + index / 60),
      ...status,
    }),
  );
}

describe('the folds', () => {
  test('show 10 of a status, then 50 more, and more while scrolling', async () => {
    await open('/board?project=all', { tickets: many(200) });

    expect(cardsIn('ready')).toHaveLength(10);
    expect(column('ready').textContent).toContain('200');
    await button('Show 50 more').click();
    await expect.poll(() => cardsIn('ready').length).toBe(60);
    column('ready').querySelector(':scope > p')?.scrollIntoView();

    await expect.poll(() => cardsIn('ready').length).toBeGreaterThanOrEqual(110);
  });

  test('put the focus on the first new card when the last "Show more" takes itself away', async () => {
    await open('/board?project=all', { tickets: many(70) });
    button('Show 50 more').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => cardsIn('ready').length).toBeGreaterThanOrEqual(60);
    if (button('Show 10 more').query() !== null) {
      button('Show 10 more').element().focus();
      await userEvent.keyboard('{Enter}');
    }

    await expect.poll(() => cardsIn('ready').length).toBe(70);
    await expect.poll(() => document.activeElement).toBe(column('ready').querySelectorAll('[data-row]')[60]);
  });

  test('leave the focus on "Show more" while more is left', async () => {
    await open('/board?project=all', { tickets: many(200) });
    button('Show 50 more').element().focus();

    await userEvent.keyboard('{Enter}');

    await expect.poll(() => cardsIn('ready').length).toBeGreaterThanOrEqual(60);
    expect(document.activeElement?.textContent).toBe('Show 50 more');
  });

  test('show 4 of a status where several of its group hold tickets', async () => {
    await open('/board?project=all', {
      tickets: [...many(20), ...many(20, { in: 'backlog' }).map((ticket) => ({ ...ticket, key: `${ticket.key}0` }))],
    });

    expect(cardsIn('ready')).toHaveLength(4);
    expect(cardsIn('backlog')).toHaveLength(4);
  });

  test('keep 2,000 tickets to what is shown', { timeout: 60_000 }, async () => {
    const tickets = Array.from({ length: 2000 }, (_, index) =>
      ticketOf('SHOP', index + 1, `Ticket number ${index + 1}`, {
        in: (['backlog', 'ready', 'in-progress', 'in-review', 'fix-merged', 'closed'] as const)[index % 6] ?? 'ready',
      }),
    );
    await open('/board?project=all', { tickets });

    await expect.element(sentence()).toHaveTextContent('2,000 tickets.');
    expect(cards().length).toBeLessThanOrEqual(40);
    expect(groupNames()).toEqual(['Waiting668', 'In work666', 'On the way333', 'Done333']);
  });
});

describe('moving a ticket', () => {
  test('by dragging it to an allowed status, which shows a frame and says Move here', async () => {
    const desk = await open();
    const data = new DataTransfer();

    fire(card('SHOP-1'), 'dragstart', data);

    await expect.poll(() => column('in-progress').dataset.drop).toBe('allowed');
    expect(column('in-progress').textContent).toContain('Move here');
    expect(column('in-review').dataset.drop).toBe('refused');
    expect(column('in-review').textContent).not.toContain('Move here');
    expect(column('ready').dataset.drop).toBeUndefined();
    fire(card('SHOP-1'), 'dragend', data);
    await expect.poll(() => column('in-progress').dataset.drop).toBeUndefined();
    await userEvent.dragAndDrop(card('SHOP-1'), column('in-progress'), { timeout: 10_000 });

    await expect.poll(() => cardsIn('in-progress')[0]).toBe('SHOP-1');
    await expect.element(page.getByText('SHOP-1 moved to In progress.')).toBeVisible();
    expect(moves(desk, 'SHOP-1')).toEqual([{ status: 'in-progress', force: false }]);
    await expect.poll(() => document.activeElement).toBe(link('SHOP-1'));
  });

  test('takes a move back with Undo', async () => {
    const desk = await open();

    await choose('SHOP-1', 'In progress');
    await expect.poll(() => cardsIn('in-progress')).toContain('SHOP-1');
    await button('Undo').click();

    await expect.poll(() => cardsIn('ready')[0]).toBe('SHOP-1');
    await expect.element(page.getByText('SHOP-1 is back in To do.')).toBeVisible();
    expect(moves(desk, 'SHOP-1')).toEqual([
      { status: 'in-progress', force: false },
      { status: 'ready', force: false, takeBack: true },
    ]);
  });

  test('made while a colleague moved it says who was faster, and Undo goes back to where it stood', async () => {
    const desk = await open();
    const inReview = { key: 'in-review', name: 'In review', category: 'active', color: '#64748b' };
    desk.state.tickets = desk.state.tickets.map((ticket) =>
      ticket.key === 'SHOP-1' ? { ...ticket, status: inReview } : ticket,
    );
    desk.state.history = { 'SHOP-1': [changeOf('h-bob', 'status', 'ready', 'in-review')] };

    await choose('SHOP-1', 'In progress');

    await barSays('Bob was faster. SHOP-1 moved to In progress.');
    await button('Undo').click();
    await barSays('SHOP-1 is back in In review.');
    expect(moves(desk, 'SHOP-1')).toEqual([
      { status: 'in-progress', force: false },
      { status: 'in-review', force: false, takeBack: true },
    ]);
    await expect.poll(() => cardsIn('in-review')).toContain('SHOP-1');
  });

  test('into the archive by keyboard leaves the focus on the next card of the group', async () => {
    const closed = (number: number) =>
      ticketOf('SHOP', number, `Done ${number}`, { in: 'closed', closedAt: hoursAgo(number) });
    await open('/board?project=all', { tickets: [closed(1), closed(2), closed(3)] });
    const [first = '', next = ''] = cardsIn('closed').map((key) => key ?? '');

    testId(`move-menu-${first}`).element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(menuItem('Archived')).toBeVisible();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => cardsIn('closed')).not.toContain(first);
    await expect.poll(() => document.activeElement).toBe(link(next));
  });

  test('refused says why, offers the allowed statuses, and an admin may move anyway', async () => {
    const desk = await open();
    const data = new DataTransfer();
    fire(card('SHOP-1'), 'dragstart', data);
    await expect.poll(() => column('in-review').dataset.drop).toBe('refused');

    fire(column('in-review'), 'dragover', data);
    fire(column('in-review'), 'drop', data);

    await expect.element(page.getByText('To do does not lead to In review.')).toBeVisible();
    await expect.element(button('In progress')).toBeVisible();
    await expect.element(button('Closed')).toBeVisible();
    expect(moves(desk, 'SHOP-1')).toEqual([]);
    expect(column('in-review').dataset.drop).toBeUndefined();
    await button('Move anyway').click();

    await expect.poll(() => cardsIn('in-review')[0]).toBe('SHOP-1');
    expect(moves(desk, 'SHOP-1')).toEqual([{ status: 'in-review', force: true }]);
  });

  test('gives a member no way around the workflow', async () => {
    await open('/board?project=all', { me: { role: 'member' } });

    await openMove('SHOP-1');
    await expect.element(menuItem('In progress')).toBeVisible();
    expect(menuItem('In review').query()).toBeNull();
    await userEvent.keyboard('{Escape}');
    const data = new DataTransfer();
    fire(card('SHOP-1'), 'dragstart', data);
    await expect.poll(() => column('in-review').dataset.drop).toBe('refused');
    fire(column('in-review'), 'drop', data);

    await expect.element(page.getByText('To do does not lead to In review.')).toBeVisible();
    expect(button('Move anyway').query()).toBeNull();
  });

  test('by keyboard, and the card keeps the focus in its new status', async () => {
    const desk = await open();
    testId('move-menu-SHOP-3').element().focus();

    await userEvent.keyboard('{Enter}');
    await expect.element(menuItem('To do')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(menuItem('In review')).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => cardsIn('in-review')[0]).toBe('SHOP-3');
    await expect.poll(() => document.activeElement).toBe(link('SHOP-3'));
    expect(moves(desk, 'SHOP-3')).toEqual([{ status: 'in-review', force: false }]);
  });

  test('of a closed ticket offers the archive, and it leaves the board', async () => {
    const desk = await open();

    await choose('SHOP-7', 'Archived');

    await expect.poll(() => document.querySelector('[data-ticket="SHOP-7"]')).toBeNull();
    await expect.element(sentence()).toHaveTextContent('7 tickets.');
    expect(moves(desk, 'SHOP-7')).toEqual([{ status: 'archived', force: false }]);
  });

  test('puts no ring on the emptied group after the mouse', async () => {
    await open();
    const title = () => found(document.getElementById('board-done-name'), 'heading of Done');

    await choose('SHOP-7', 'Archived');

    await expect.poll(() => document.activeElement).toBe(title());
    expect(getComputedStyle(title()).outlineStyle).toBe('none');
  });

  test('puts a whole ring around the emptied group after the keyboard', async () => {
    await open();
    const title = () => found(document.getElementById('board-done-name'), 'heading of Done');

    testId('move-menu-SHOP-7').element().focus();
    await userEvent.keyboard('{Enter}');
    menuItem('Archived').element().focus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => document.activeElement).toBe(title());
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(title());
    expect(outlineStyle).toBe('solid');
    const reach = Number.parseFloat(outlineWidth) + Number.parseFloat(outlineOffset);
    const board = testId('board').element().getBoundingClientRect();
    expect(title().getBoundingClientRect().top - reach).toBeGreaterThanOrEqual(board.top);
  });

  test('on a slow desk says Saving, and the card moves once the desk answered', async () => {
    const desk = await open('/board?project=all', { hang: new Set(['move']) });

    await choose('SHOP-1', 'In progress');

    await expect.element(page.getByText('Saving')).toBeVisible();
    expect(card('SHOP-1').getAttribute('aria-busy')).toBe('true');
    await expect.element(testId('move-menu-SHOP-1')).toBeDisabled();
    expect(cardsIn('ready')).toContain('SHOP-1');
    expect(moves(desk, 'SHOP-1')).toHaveLength(1);
  });

  test('that failed says so with another try', async () => {
    const desk = await open('/board?project=all', { fail: new Set(['move']) });

    await choose('SHOP-1', 'In progress');
    await expect.element(bar()).toHaveTextContent(/^SHOP-1 is not moved\./);
    expect(cardsIn('ready')).toContain('SHOP-1');
    desk.state.fail.clear();
    await button('Try again').click();

    await expect.poll(() => cardsIn('in-progress')[0]).toBe('SHOP-1');
  });

  test('keeps the drag while others change the list, and offers their changes', { timeout: 60_000 }, async () => {
    const desk = await open();
    const data = new DataTransfer();
    fire(card('SHOP-1'), 'dragstart', data);
    const dragged = card('SHOP-1');
    desk.state.tickets = desk.state.tickets.map((ticket) =>
      ticket.key === 'SHOP-3' ? { ...ticket, severity: 'S4' } : ticket,
    );

    await expect.element(button('1 ticket changed. Show it'), { timeout: 40_000 }).toBeVisible();
    expect(card('SHOP-1')).toBe(dragged);
    expect(column('in-progress').dataset.drop).toBe('allowed');
    fire(column('in-progress'), 'dragover', data);
    fire(column('in-progress'), 'drop', data);

    await expect.poll(() => cardsIn('in-progress')[0]).toBe('SHOP-1');
  });
});

describe('the list a ticket is opened from', () => {
  test('keeps the filter, the folds and the scroll place on the way back', async () => {
    const desk = await open('/board?project=all&words=number', { tickets: many(80) });
    await button('Show 50 more').click();
    await expect.poll(() => cardsIn('ready').length).toBeGreaterThanOrEqual(60);
    const list = () => group('waiting');
    list().scrollTop = 600;
    const shown = cardsIn('ready').length;

    link(cardsIn('ready')[8] ?? '').click();
    await expect.element(testId('ticket-position')).toHaveTextContent('9 of 80');
    await testId('ticket-back').click();

    await expect.poll(desk.path).toBe('/board?project=all&words=number');
    await expect.poll(() => cardsIn('ready').length).toBeGreaterThanOrEqual(shown);
    await expect.poll(() => list().scrollTop).toBe(600);
  });

  test('is walked with j and k in the order of the board', async () => {
    const desk = await open();

    await userEvent.keyboard('j');
    await expect.poll(() => document.activeElement).toBe(link('SHOP-1'));
    await userEvent.keyboard('j');
    await expect.poll(() => document.activeElement).toBe(link('KIOSK-6'));
    await userEvent.keyboard('{Enter}');
    await expect.poll(desk.path).toBe('/tickets/KIOSK-6');
    await userEvent.keyboard('j');
    await expect.poll(desk.path).toBe('/tickets/SHOP-8');
    await userEvent.keyboard('j');
    await expect.poll(desk.path).toBe('/tickets/SHOP-3');
  });
});

describe('the board at other widths', () => {
  const sideways = () => testId('board').element();

  test('keeps four groups beside each other from 1200 pixels, each scrolling on its own', async () => {
    await page.viewport(1280, 600);
    await open('/board?project=all', { tickets: many(100) });
    await button('Show 50 more').click();

    const groups = [...document.querySelectorAll<HTMLElement>('[data-testid^="board-group-"]')];
    expect(new Set(groups.map((group) => group.getBoundingClientRect().top)).size).toBe(1);
    expect(sideways().scrollWidth).toBeLessThanOrEqual(sideways().clientWidth);
    const list = group('waiting');
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(600);
  });

  test.each([1024, 820])('scrolls the groups sideways at %d pixels, not the page', async (width) => {
    await page.viewport(width, 900);
    await open();

    expect(sideways().scrollWidth).toBeGreaterThan(sideways().clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  });

  test('stands the groups below each other on a phone, with four buttons that lead to them', async () => {
    await page.viewport(390, 844);
    await open();

    const tops = [...document.querySelectorAll<HTMLElement>('[data-testid^="board-group-"]')].map(
      (group) => group.getBoundingClientRect().top,
    );
    expect(tops).toEqual([...tops].sort((left, right) => left - right));
    expect(new Set(tops).size).toBe(4);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    const faces = [...document.querySelectorAll('[data-testid="card-faces"]')];
    expect(faces.length).toBeGreaterThan(0);
    for (const face of faces) {
      const around = found(face.closest('[data-testid="ticket-card"]'), 'card of the faces').getBoundingClientRect();
      expect(face.getBoundingClientRect().top - around.top).toBeLessThan(16);
    }
    const nav = page.getByRole('navigation', { name: 'Groups' });
    expect(
      nav
        .getByRole('button')
        .elements()
        .map((item) => item.textContent),
    ).toEqual(['Waiting 3', 'In work 3', 'On the way 1', 'Done 1']);
    const top = (group: string) => testId(`board-group-${group}`).element().getBoundingClientRect().top;
    expect(top('done')).toBeGreaterThan(844);
    await nav.getByRole('button', { name: 'Done 1' }).click();
    await expect.poll(() => top('done')).toBeLessThan(844);
    window.scrollTo(0, document.documentElement.scrollHeight);
    await nav.getByRole('button', { name: 'Waiting 3' }).click();

    await expect.poll(() => Math.abs(top('waiting'))).toBeLessThan(40);
  });

  test('shows 4 of a status on a phone and offers the filters in one menu', async () => {
    await page.viewport(390, 844);
    await open('/board?project=all', { tickets: many(20, { severity: 'S2' }) });

    expect(cardsIn('ready')).toHaveLength(4);
    await button('Filter the board').click();
    await menuItem('Severity').click();

    await expect.element(page.getByRole('menuitemradio', { name: /^S2/ })).toHaveTextContent('S220');
  });
});
