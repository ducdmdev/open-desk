import '@web/styles.css';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@web/ui/dropdown-menu.tsx';
import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { placeholderCut, settled, sideways } from './axe-checks.ts';
import { openBoard } from './board-desk.tsx';
import { openPages } from './pages-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const entry = (name: string) => page.getByRole('menuitem', { name, exact: true });
const heightOf = (element: Element) => element.getBoundingClientRect().height;

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('a finger on the screen', () => {
  test('is what these specs run with', () => {
    expect(window.matchMedia('(pointer: coarse)').matches).toBe(true);
    expect(window.matchMedia('(hover: hover)').matches).toBe(false);
  });

  test('gets 44 px to hit, also on a text button and a menu entry', async () => {
    await render(
      <>
        <Button variant="text">Use a token</Button>
        <Button>Save</Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">Entries</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Mute</DropdownMenuItem>
            <DropdownMenuItem checked>Closed</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>,
    );

    expect(heightOf(button('Use a token').element())).toBeCloseTo(44, 1);
    expect(heightOf(button('Save').element())).toBeCloseTo(44, 1);
    button('Entries').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(entry('Mute')).toBeVisible();
    expect(heightOf(entry('Mute').element())).toBeCloseTo(44, 1);
    expect(heightOf(page.getByRole('menuitemradio', { name: 'Closed', exact: true }).element())).toBeCloseTo(44, 1);
  });
});

describe('the dialog that links a ticket, on a phone', () => {
  test('asks its question on a line of its own above the field, whole at 360 px', async () => {
    await page.viewport(360, 740);
    await openPages('/tickets/DESK-1');
    await testId('ticket-menu').click();
    await entry('Link to a ticket').click();
    await entry('Part of…').click();
    const input = testId('link-search');
    await expect.element(input).toHaveAccessibleName('Which ticket is this a part of?');
    await document.fonts.ready;
    const question = testId('link-dialog').getByText('Which ticket is this a part of?', { exact: true });
    await expect.element(question).toBeVisible();
    await settled();

    const line = question.element().getBoundingClientRect();
    expect(line.bottom).toBeLessThanOrEqual(input.element().getBoundingClientRect().top + 0.5);
    expect(line.height).toBeGreaterThan(10);
    expect(question.element().scrollWidth).toBeLessThanOrEqual(question.element().clientWidth);
    await expect.element(input).toHaveAttribute('placeholder', 'Key or word');
    expect(placeholderCut(input.element())).toBe(0);
    expect(sideways()).toEqual([]);
  });
});

describe('Find on a phone', () => {
  test('says what it takes in words that stand whole on a touch screen of 360 px', async () => {
    await page.viewport(360, 740);
    await openBoard('/board?project=all', {});
    await expect.element(testId('card-title').first()).toBeVisible();
    await testId('find-button').click();
    const field = page.getByRole('combobox', { name: 'Find' });
    await expect.element(field).toHaveAttribute('placeholder', 'Key, word, person or page');
    await document.fonts.ready;

    expect(placeholderCut(field.element())).toBe(0);
    expect(sideways()).toEqual([]);
  });
});
