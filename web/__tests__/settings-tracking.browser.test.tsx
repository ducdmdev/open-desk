import type { TrackingRule } from '@web/api.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { openSettings, type SettingsDesk, type SettingsState } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, testId } from './settings-desk-parts.ts';
import { type TrackingState, trackingRule, trackingState, type Waiting } from './settings-tracking-desk.ts';

const PATH = '/settings/desk/release-tracking';
const PUT = 'PUT /api/release-tracking/rules';
const GET = 'GET /api/release-tracking/rules';

const HOTFIX = () => trackingRule(1, { outcome: 'tracked', labels: ['hotfix'], note: 'A hotfix always ships.' });
const DOCS = () => trackingRule(2, { labels: ['documentation'], note: 'Documentation is not released.' });

const waiting = (number: number, fields: Partial<Waiting> = {}): Waiting => ({
  key: `SHOP-${number}`,
  labels: ['chore'],
  source: 'github',
  ...fields,
});

const button = (name: string) => page.getByRole('button', { name, exact: true });
const link = (name: string) => page.getByRole('link', { name, exact: true });
const row = (at: number) => testId('tracking-rule').nth(at);
const opener = (at: number) => testId('tracking-rule-open').nth(at);
const grip = (number: number) => button(`Move rule ${number}. Drag it, or press the arrow keys.`);
const label = () => testId('tracking-rule-labels');
const why = () => testId('tracking-rule-note');
const save = () => button('Save');
const question = () => page.getByRole('alertdialog');

const sentences = () =>
  [...document.querySelectorAll('[data-testid="tracking-rule-sentence"]')].map((node) => node.textContent);

const bodies = (desk: SettingsDesk) =>
  desk
    .writes()
    .filter((call) => call.method === 'PUT')
    .map((call) => call.body);
const isPreview = (body: unknown) => JSON.stringify(body).includes('"preview":true');
const saves = (desk: SettingsDesk) => bodies(desk).filter((body) => !isPreview(body));
const previews = (desk: SettingsDesk) => bodies(desk).filter(isPreview);

async function open(tracking: Partial<TrackingState> = {}, overrides: Partial<SettingsState> = {}) {
  const desk = await openSettings(PATH, {
    tracking: trackingState({ rules: [HOTFIX(), DOCS()], ...tracking }),
    ...overrides,
  });
  await expect.element(testId('settings-tracking')).toBeVisible();
  return desk;
}

async function addRule(labels: string) {
  await testId('tracking-add').click();
  await expect.element(label()).toHaveFocus();
  await userEvent.keyboard(labels);
}

function theirs(desk: SettingsDesk, rules: TrackingRule[]) {
  desk.state.tracking.rules = rules;
  desk.state.tracking.revision += 1;
}

const press = (key: string) => userEvent.keyboard(`{${key}}`);

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › Release tracking', () => {
  test('says which tickets the desk follows, with the exceptions as sentences in their order', async () => {
    await open();

    await expect.element(panelText()).toHaveTextContent('Tickets are followed until their fix is live.');
    await expect.element(panelText()).toHaveTextContent('1 kind of ticket is not.');
    await expect.element(testId('settings-tracking')).toHaveTextContent('Exceptions');
    await expect.element(testId('settings-tracking')).toHaveTextContent('The first rule that fits decides.');
    expect(sentences()).toEqual([
      'Tickets with the label hotfix are followed.',
      'Tickets with the label documentation are not followed.',
    ]);
    await expect.element(row(0)).toHaveTextContent('A hotfix always ships.');
    await expect.element(row(1)).toHaveTextContent('Documentation is not released.');
    expect(save().query()).toBeNull();
    await expect.poll(() => document.title).toBe('Release tracking · Settings · Acme Desk');
  });

  test('follows every ticket when there is no exception', async () => {
    await open({ rules: [] });

    await expect.element(panelText()).toHaveTextContent('Tickets are followed until their fix is live.');
    await expect.element(testId('settings-tracking')).toHaveTextContent('No exceptions');
    await expect.element(testId('settings-tracking')).not.toHaveTextContent('decides');
    expect(testId('tracking-rule').query()).toBeNull();
  });

  test('says when a rule takes every ticket, and that the rules after it are never asked', async () => {
    await open({ rules: [trackingRule(1), trackingRule(2, { outcome: 'tracked', labels: ['hotfix'] })] });

    await expect.element(panelText()).toHaveTextContent('No ticket is followed until its fix is live.');
    expect(sentences()).toEqual(['No ticket is followed.', 'Tickets with the label hotfix are followed.']);
    await expect.element(row(1)).toHaveTextContent('Never asked: a rule above takes every ticket.');
    await expect.element(row(0)).not.toHaveTextContent('Never asked');
  });

  test('says when an earlier rule takes all the tickets of a later one', async () => {
    await open({
      rules: [
        trackingRule(1, { labels: ['chore', 'docs'] }),
        trackingRule(2, { outcome: 'tracked', labels: ['docs'], types: ['bug'], note: 'Docs bugs ship.' }),
      ],
    });

    await expect.element(row(1)).toHaveTextContent('Never asked: a rule above takes them all.');
    await expect.element(row(1)).not.toHaveTextContent('Docs bugs ship.');
  });

  test('adds a rule: a label, followed or not, and the reason', async () => {
    const desk = await open();

    await addRule('No-Release');
    await expect.element(page.getByRole('radio', { name: 'Not followed', exact: true })).toBeChecked();
    await expect.element(row(2)).toHaveTextContent('Tickets with the label no-release are not followed.');
    await why().fill('We ship these by hand.');
    await expect.element(panelText()).toHaveTextContent('The rules are not saved.');
    await save().click();

    await barSays('Rules saved.');
    expect(question().query()).toBeNull();
    expect(saves(desk)).toEqual([
      {
        revision: 'rules-1',
        closeTickets: false,
        rules: [
          expect.objectContaining({ outcome: 'tracked', labels: ['hotfix'] }),
          expect.objectContaining({ outcome: 'untracked', labels: ['documentation'] }),
          {
            outcome: 'untracked',
            labels: ['no-release'],
            sources: [],
            types: [],
            repos: [],
            note: 'We ship these by hand.',
          },
        ],
      },
    ]);
    await expect.element(panelText()).toHaveTextContent('2 kinds of ticket are not.');
    expect(sentences()[2]).toBe('Tickets with the label no-release are not followed.');
    expect(label().query()).toBeNull();
    expect(save().query()).toBeNull();
  });

  test('changes a rule, with kind, origin and repository folded away', async () => {
    const desk = await open();
    await opener(1).click();
    await expect.element(label()).toHaveValue('documentation');
    expect(page.getByRole('checkbox', { name: 'Bug', exact: true }).query()).toBeNull();

    await page.getByRole('radio', { name: 'Followed', exact: true }).click();
    await button('More conditions').click();
    await page.getByRole('checkbox', { name: 'Bug', exact: true }).click();
    await page.getByRole('checkbox', { name: 'A GitHub issue', exact: true }).click();
    await testId('tracking-rule-repos').fill('Acme/Docs');
    await expect
      .element(row(1))
      .toHaveTextContent('Bugs from GitHub with the label documentation in acme/docs are followed.');
    await button('More conditions').click();
    await expect.element(row(1)).toHaveTextContent('bugs, from GitHub, in acme/docs');
    await save().click();

    await barSays('Rules saved.');
    expect(saves(desk)).toMatchObject([
      {
        rules: [
          {},
          {
            outcome: 'tracked',
            labels: ['documentation'],
            sources: ['github'],
            types: ['bug'],
            repos: ['acme/docs'],
          },
        ],
      },
    ]);
  });

  test('opens the fold of a rule that has conditions in it', async () => {
    await open({ rules: [trackingRule(1, { types: ['task'] })] });

    await opener(0).click();

    await expect.element(page.getByRole('checkbox', { name: 'Task', exact: true })).toBeChecked();
  });

  test('puts the rules in order with the arrow keys on the handle, and says where they stand', async () => {
    const desk = await open();
    const handle = grip(1).element();
    if (handle instanceof HTMLElement) handle.focus();

    await press('ArrowDown');

    await expect
      .poll(sentences)
      .toEqual([
        'Tickets with the label documentation are not followed.',
        'Tickets with the label hotfix are followed.',
      ]);
    await expect
      .element(testId('tracking-announcement'))
      .toHaveTextContent('Tickets with the label hotfix are followed. Rule 2 of 2.');
    await expect.element(grip(2)).toHaveFocus();
    await press('ArrowDown');
    await expect.element(grip(2)).toHaveFocus();
    await press('ArrowUp');
    await expect.element(grip(1)).toHaveFocus();
    expect(save().query()).toBeNull();
    await press('ArrowDown');
    await save().click();

    await barSays('Rules saved.');
    expect(saves(desk)).toMatchObject([{ rules: [{ labels: ['documentation'] }, { labels: ['hotfix'] }] }]);
  });

  test('shows an example in each empty field of a new rule', async () => {
    await open();

    await testId('tracking-add').click();

    await expect.element(label()).toHaveAttribute('placeholder', 'For example: docs');
    await expect.element(why()).toHaveAttribute('placeholder', 'For example: It ships with the next release.');
  });

  test('keeps Move down under the pointer while the rule moves down', async () => {
    await open({ rules: [HOTFIX(), DOCS(), trackingRule(3, { labels: ['chore'] })] });
    await opener(0).click();
    const place = button('Move down').element().getBoundingClientRect();
    const under = () => document.elementFromPoint(place.x + place.width / 2, place.y + place.height / 2);

    await button('Move down').click();

    await expect.poll(() => under()?.textContent).toBe('Move down');
    await userEvent.click(page.elementLocator(under() ?? document.body));
    await expect
      .poll(sentences)
      .toEqual([
        'Tickets with the label documentation are not followed.',
        'Tickets with the label chore are not followed.',
        'Tickets with the label hotfix are followed.',
      ]);
  });

  test('moves a rule with the 2 buttons in it, and keeps the focus on them', async () => {
    await open({ rules: [HOTFIX(), DOCS(), trackingRule(3, { labels: ['chore'] })] });
    await opener(2).click();
    await expect.element(button('Move down')).toBeDisabled();

    await button('Move up').click();
    await expect.element(button('Move up')).toHaveFocus();
    await button('Move up').click();

    await expect.element(button('Move up')).toBeDisabled();
    await expect.element(button('Move down')).toHaveFocus();
    expect(sentences()).toEqual([
      'Tickets with the label chore are not followed.',
      'Tickets with the label hotfix are followed.',
      'Tickets with the label documentation are not followed.',
    ]);
  });

  test('drags a rule by its handle', async () => {
    await open({ rules: [HOTFIX(), DOCS(), trackingRule(3, { labels: ['chore'] })] });
    const third = row(2).element().getBoundingClientRect();
    const handle = grip(1).element();

    handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientY: third.bottom - 2 }));
    window.dispatchEvent(new PointerEvent('pointerup'));

    await expect
      .poll(sentences)
      .toEqual([
        'Tickets with the label documentation are not followed.',
        'Tickets with the label chore are not followed.',
        'Tickets with the label hotfix are followed.',
      ]);
    window.dispatchEvent(new PointerEvent('pointermove', { clientY: 0 }));
    expect(sentences()[2]).toBe('Tickets with the label hotfix are followed.');
  });

  test('removes a rule, and the focus goes to the next one', async () => {
    const desk = await open();
    await opener(0).click();

    await button('Remove rule').click();

    await expect.element(opener(0)).toHaveFocus();
    expect(sentences()).toEqual(['Tickets with the label documentation are not followed.']);
    await opener(0).click();
    await button('Remove rule').click();
    await expect.element(testId('tracking-add')).toHaveFocus();
    await expect.element(testId('settings-tracking')).toHaveTextContent('No exceptions');
    await save().click();
    await barSays('Rules saved.');
    expect(saves(desk)).toMatchObject([{ rules: [] }]);
  });

  test('refuses 2 rules that take the same tickets, at the later one', async () => {
    const desk = await open();
    await addRule('documentation');
    await opener(2).click();

    await save().click();

    await expect.element(row(2)).toHaveTextContent('A rule above takes the same tickets. Remove 1 of them.');
    await expect.element(row(2)).not.toHaveTextContent('Never asked');
    await expect.element(label()).toBeVisible();
    await expect.element(opener(2)).toHaveFocus();
    expect(bodies(desk).filter((body) => !isPreview(body))).toEqual([]);
    await label().fill('chore');
    await expect.element(row(2)).not.toHaveTextContent('takes the same tickets');
  });

  test.each([
    ['a label', () => label().fill('a'.repeat(65)), label, 'A label has at most 64 characters.'],
    ['a reason', () => why().fill('n'.repeat(201)), why, 'At most 200 characters.'],
  ])('refuses %s that is too long at its field', async (_, fill, field, sentence) => {
    const desk = await open();
    await testId('tracking-add').click();
    await fill();
    await opener(2).click();

    await save().click();

    await expect.element(field()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(field()).toHaveFocus();
    await expect.element(field()).toHaveAccessibleDescription(expect.stringContaining(sentence));
    expect(saves(desk)).toEqual([]);
  });

  test('opens the fold of a repository it refuses', async () => {
    const desk = await open();
    await addRule('x');
    await button('More conditions').click();
    await testId('tracking-rule-repos').fill('docs');
    await button('More conditions').click();
    await opener(2).click();

    await save().click();

    await expect.element(testId('tracking-rule-repos')).toHaveFocus();
    await expect
      .element(testId('tracking-rule-repos'))
      .toHaveAccessibleDescription(expect.stringContaining('Write it as owner/name.'));
    await testId('tracking-rule-repos').fill('acme/docs');
    await expect.element(testId('tracking-rule-repos')).not.toHaveAttribute('aria-invalid');
    await expect.element(testId('tracking-rule-repos')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await barSays('Rules saved.');
    expect(saves(desk)).toMatchObject([{ rules: [{}, {}, { repos: ['acme/docs'] }] }]);
  });

  test('says in the bar what the desk refuses and no field shows', async () => {
    const desk = await open();
    await addRule('x');
    desk.override(PUT, 400, { error: 'invalid_release_tracking_rules', reason: 'too_many' });

    await save().click();

    await barSays('Not saved. There are at most 50 rules.');
    await expect.element(label()).toHaveValue('x');
  });

  test('puts a value the desk cannot read at its field', async () => {
    const desk = await open();
    await addRule('x');
    desk.override(PUT, 400, {
      error: 'invalid_request',
      issues: [{ path: ['rules', 2, 'note'].map(String), code: 'too_big' }],
    });

    await save().click();

    await expect.element(why()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(why()).toHaveAccessibleDescription(expect.stringContaining('The desk refused this.'));
  });

  test('says at the note of its rule that it holds a secret', async () => {
    const desk = await open();
    await addRule('x');
    desk.override(PUT, 422, { error: 'text_refused', fields: [{ field: 'rules.2.note', rule: 'secret' }] });

    await save().click();

    await expect.element(why()).toHaveAttribute('aria-invalid', 'true');
    await expect
      .element(why())
      .toHaveAccessibleDescription(expect.stringContaining('This looks like a password or key. Take it out.'));
  });

  test('takes no more than 50 rules', async () => {
    const many = Array.from({ length: 50 }, (_, index) => trackingRule(index + 1, { labels: [`label-${index + 1}`] }));
    const desk = await open({ rules: many });

    await expect.element(testId('tracking-add')).toBeDisabled();
    await expect.element(testId('settings-tracking')).toHaveTextContent('More than 50 rules are not possible.');
    await expect.element(panelText()).toHaveTextContent('50 kinds of ticket are not.');
    const last = grip(50).element();
    if (last instanceof HTMLElement) last.focus();
    await press('ArrowUp');
    await expect.element(grip(49)).toHaveFocus();
    await save().click();

    await barSays('Rules saved.');
    expect(saves(desk)).toMatchObject([{ rules: { length: 50 } }]);
  });
});

describe('Settings › Release tracking and the tickets it closes', () => {
  const two = () => [waiting(7), waiting(12)];

  test('names what would close before the save, asks, and lists what closed', async () => {
    const desk = await open({ waiting: two() });

    await addRule('chore');
    await expect.element(panelText()).toHaveTextContent('Closes SHOP-7 and SHOP-12.');
    expect(previews(desk).at(-1)).toMatchObject({
      revision: 'rules-1',
      preview: true,
      rules: [{}, {}, { labels: ['chore'] }],
    });
    await expect.element(link('SHOP-12')).toHaveAttribute('href', '/tickets/SHOP-12');
    expect(desk.state.tracking.waiting).toHaveLength(2);

    await save().click();
    await expect
      .element(question())
      .toHaveTextContent('Saving closes SHOP-7 and SHOP-12. Nothing reopens them by itself.');
    await expect.element(barButton('Keep editing')).toHaveFocus();
    expect(saves(desk)).toMatchObject([{ closeTickets: false }]);

    await barButton('Save and close').click();

    await barSays('Rules saved. 2 tickets closed.');
    expect(saves(desk).at(-1)).toMatchObject({ closeTickets: true, revision: 'rules-1' });
    await expect.element(panelText()).toHaveTextContent('SHOP-7 and SHOP-12 were closed.');
    await expect.element(link('SHOP-7')).toHaveAttribute('href', '/tickets/SHOP-7');
    expect(desk.state.tracking.waiting).toEqual([]);
    expect(save().query()).toBeNull();
    expect(button('Undo').query()).toBeNull();
    expect(label().query()).toBeNull();
  });

  test('saves nothing after Keep editing, and keeps what was typed', async () => {
    const desk = await open({ waiting: two() });
    await addRule('chore');
    await why().fill('Chores are not released.');
    await save().click();

    await barButton('Keep editing').click();

    await expect.element(save()).toHaveFocus();
    await expect.element(why()).toHaveValue('Chores are not released.');
    expect(saves(desk)).toHaveLength(1);
    expect(desk.state.tracking.waiting).toHaveLength(2);
    await save().click();
    await expect.element(question()).toBeVisible();
    await press('Escape');
    await expect.poll(() => question().query()).toBeNull();
    expect(saves(desk)).toHaveLength(2);
  });

  test('takes the question back when the rules change, and asks anew on Save', async () => {
    const desk = await open({ waiting: [waiting(7), waiting(9, { labels: ['ci'] })] });
    await addRule('chore');
    await save().click();
    await expect.element(question()).toHaveTextContent('Saving closes SHOP-7.');

    await label().fill('chore, ci');
    await expect.poll(() => question().query()).toBeNull();
    await save().click();

    await expect.element(question()).toHaveTextContent('Saving closes SHOP-7 and SHOP-9.');
    expect(saves(desk).at(-1)).toMatchObject({ closeTickets: false });
    expect(desk.state.tracking.waiting).toHaveLength(2);
  });

  test('closes nothing when it is tried again after the rules have changed', async () => {
    const desk = await open({ waiting: [waiting(7), waiting(9, { labels: ['ci'] })] });
    await addRule('chore');
    await save().click();
    await expect.element(question()).toBeVisible();
    desk.down(PUT);
    await barButton('Save and close').click();
    await barSays('Not saved. The desk does not answer.');
    await label().fill('chore, ci');
    desk.restore(PUT);

    await barButton('Try again').click();

    await expect.element(question()).toHaveTextContent('Saving closes SHOP-7 and SHOP-9.');
    expect(saves(desk).at(-1)).toMatchObject({ closeTickets: false });
    expect(desk.state.tracking.waiting).toHaveLength(2);
  });

  test('takes the question away with Discard, and when somebody leaves the page', async () => {
    const desk = await open({ waiting: [waiting(7)] });
    await addRule('chore');
    await save().click();
    await expect.element(question()).toBeVisible();

    await button('Discard').click();

    await expect.poll(() => question().query()).toBeNull();
    expect(saves(desk)).toHaveLength(1);
    desk.state.tracking.waiting = [];
    await opener(1).click();
    await label().fill('docs');
    await save().click();
    await barSays('Rules saved.');
    desk.state.tracking.waiting = [waiting(5, { labels: ['documentation'] })];
    await barButton('Undo').click();
    await expect.element(question()).toBeVisible();
    await link('People').click();
    await expect.poll(desk.path).toBe('/settings/people');
    await expect.poll(() => question().query()).toBeNull();
    expect(desk.state.tracking.waiting).toHaveLength(1);
  });

  test('asks nothing of somebody who left while the desk was saving', async () => {
    const desk = await open({ waiting: [waiting(7)] });
    await addRule('chore');
    let answer = () => {};
    desk.state.tracking.held = new Promise<void>((release) => {
      answer = release;
    });
    await save().click();
    await link('People').click();
    await barButton('Leave').click();
    await expect.element(testId('people-list')).toBeVisible();

    answer();
    desk.state.people = desk.state.people.map((person) => ({ ...person, displayName: 'Read again' }));
    window.dispatchEvent(new Event('focus'));
    await expect.element(testId('people-list')).toHaveTextContent('Read again');

    expect(question().query()).toBeNull();
    expect(desk.state.tracking.waiting).toHaveLength(1);
  });

  test('asks with the tickets that came since the preview, and lists them all', async () => {
    const desk = await open({ waiting: [waiting(7)] });
    await addRule('chore');
    await expect.element(panelText()).toHaveTextContent('Closes SHOP-7.');
    desk.state.tracking.waiting.push(waiting(8));

    await save().click();
    await expect.element(question()).toHaveTextContent('Saving closes SHOP-7 and SHOP-8.');
    await barButton('Save and close').click();

    await expect.element(panelText()).toHaveTextContent('SHOP-7 and SHOP-8 were closed.');
  });

  test('counts many tickets, names the first 10 and lists all that closed', async () => {
    const desk = await open({ waiting: Array.from({ length: 12 }, (_, index) => waiting(101 + index)) });
    await addRule('chore');

    await expect.element(panelText()).toHaveTextContent('Closes 12 tickets.');
    await expect.element(panelText()).toHaveTextContent('SHOP-101, SHOP-102');
    await expect.element(panelText()).toHaveTextContent('SHOP-110 and 2 more');
    await save().click();
    await expect.element(question()).toHaveTextContent('Saving closes 12 tickets.');
    await barButton('Save and close').click();

    await barSays('Rules saved. 12 tickets closed.');
    await expect.element(panelText()).toHaveTextContent('12 tickets were closed.');
    await expect.element(panelText()).not.toHaveTextContent('SHOP-112');
    await page.getByRole('button', { name: '2 more', exact: true }).click();
    await expect.element(link('SHOP-112')).toBeVisible();
    expect(desk.state.tracking.waiting).toEqual([]);
  });

  test('says which tickets it could not close yet', async () => {
    await open({ waiting: two(), stuck: ['SHOP-12'] });
    await addRule('chore');
    await save().click();
    await barButton('Save and close').click();

    await expect.element(panelText()).toHaveTextContent('SHOP-7 was closed.');
    await expect.element(panelText()).toHaveTextContent('SHOP-12 could not be closed yet. The desk tries again.');
  });

  test('forgets the list once the rules change again', async () => {
    await open({ waiting: [waiting(7)] });
    await addRule('chore');
    await save().click();
    await barButton('Save and close').click();
    await expect.element(panelText()).toHaveTextContent('SHOP-7 was closed.');

    await opener(0).click();
    await why().fill('Hotfixes go out.');

    await expect.element(panelText()).not.toHaveTextContent('was closed');
  });

  test('says that a rule without a condition takes every ticket, and leaves it out of the preview', async () => {
    const desk = await open({ waiting: two() });

    await testId('tracking-add').click();

    await expect.element(row(2)).toHaveTextContent('A new rule');
    await expect.element(panelText()).toHaveTextContent('A rule without a condition takes every ticket.');
    await expect.element(panelText()).not.toHaveTextContent('Closes');
    expect(previews(desk)).toEqual([]);
    await save().click();
    await expect.element(question()).toHaveTextContent('Saving closes SHOP-7 and SHOP-12.');
  });

  test('names what a rule without a condition would close once it is moved up, before Save', async () => {
    const desk = await open({ waiting: two() });
    await testId('tracking-add').click();
    await expect.element(row(2)).toHaveTextContent('A new rule');

    grip(3).element().focus();
    await press('ArrowUp');
    await press('ArrowUp');

    await expect.element(panelText()).toHaveTextContent('Closes SHOP-7 and SHOP-12.');
    expect(previews(desk).length).toBeGreaterThan(0);
  });

  test('says that it cannot tell what would close while the desk does not answer', async () => {
    const desk = await open({ waiting: two() });
    desk.down(PUT);

    await addRule('chore');

    await expect.element(panelText()).toHaveTextContent('The desk cannot tell what would close.');
    await expect.element(panelText()).not.toHaveTextContent('Closes');
  });

  test('counts what would close anew once the session is back', async () => {
    const desk = await open({ waiting: two() });
    desk.override(PUT, 401, { error: 'unauthenticated' });
    await addRule('chore');
    await expect.element(panelText()).toHaveTextContent('The desk cannot tell what would close.');

    desk.restore(PUT);
    window.dispatchEvent(new Event('focus'));

    await expect.element(panelText()).toHaveTextContent('Closes SHOP-7 and SHOP-12.');
  });

  test('says nothing about closing when nothing would close', async () => {
    const desk = await open({ waiting: two() });

    await addRule('ci');

    await expect.poll(() => previews(desk).length).toBeGreaterThan(0);
    await expect.element(panelText()).toHaveTextContent('The rules are not saved.');
    await expect.element(panelText()).not.toHaveTextContent('Closes');
  });

  test('still names what would close after somebody else saved', async () => {
    const desk = await open({ waiting: two() });
    theirs(desk, [HOTFIX()]);

    await addRule('chore');

    await expect.element(panelText()).toHaveTextContent('Closes SHOP-7 and SHOP-12.');
    expect(previews(desk).map((body) => JSON.stringify(body).match(/rules-\d/)?.[0])).toContain('rules-2');
  });

  test('stands the question above what would close on a phone', async () => {
    await page.viewport(390, 844);
    await open({ waiting: two() });
    await addRule('chore');
    await expect.element(testId('tracking-effects')).toHaveTextContent('Closes SHOP-7 and SHOP-12.');

    await save().click();
    await expect.element(barButton('Save and close')).toBeVisible();
    await settled();

    const bar = question().element().getBoundingClientRect();
    expect(bar.bottom).toBeLessThanOrEqual(testId('tracking-effects').element().getBoundingClientRect().top);
  });

  test('says what would close above Save where the panel is on top', async () => {
    await page.viewport(820, 1180);
    await open({ waiting: two() });

    await addRule('chore');

    await expect.element(testId('tracking-effects')).toHaveTextContent('Closes SHOP-7 and SHOP-12.');
    await expect.element(panelText()).not.toHaveTextContent('Closes');
  });
});

describe('Settings › Release tracking when saving', () => {
  test('offers to undo a save that closed nothing', async () => {
    const desk = await open();
    await opener(1).click();
    await label().fill('docs');
    await save().click();
    await barSays('Rules saved.');

    await barButton('Undo').click();

    await barSays('Undone.');
    expect(saves(desk).at(-1)).toMatchObject({ revision: 'rules-2', rules: [{}, { labels: ['documentation'] }] });
    expect(sentences()[1]).toBe('Tickets with the label documentation are not followed.');
  });

  test('asks before an undo closes tickets', async () => {
    const desk = await open();
    await opener(1).click();
    await label().fill('docs');
    await save().click();
    await barSays('Rules saved.');
    desk.state.tracking.waiting = [waiting(5, { labels: ['documentation'] })];

    await barButton('Undo').click();
    await expect.element(question()).toHaveTextContent('Saving closes SHOP-5.');
    await barButton('Save and close').click();

    await barSays('Rules saved. 1 ticket closed.');
    expect(sentences()[1]).toBe('Tickets with the label documentation are not followed.');
    expect(save().query()).toBeNull();
  });

  test('keeps what was typed when somebody else saved first, and replaces theirs when told to', async () => {
    const desk = await open();
    await addRule('chore');
    theirs(desk, [trackingRule(1, { labels: ['theirs'] })]);

    await save().click();

    await barSays('Farah saved this first.');
    await expect.element(label()).toHaveValue('chore');
    expect(desk.state.tracking.rules).toHaveLength(1);
    await barButton('Save mine').click();
    await barSays('Rules saved.');
    expect(saves(desk).at(-1)).toMatchObject({ revision: 'rules-2', rules: [{}, {}, { labels: ['chore'] }] });
    expect(desk.state.tracking.rules).toHaveLength(3);
  });

  test('takes theirs when told to', async () => {
    const desk = await open();
    await addRule('chore');
    theirs(desk, [trackingRule(1, { labels: ['theirs'] })]);
    await save().click();

    await barButton('Take theirs').click();

    await expect.poll(sentences).toEqual(['Tickets with the label theirs are not followed.']);
    expect(save().query()).toBeNull();
    expect(saves(desk)).toHaveLength(1);
  });

  test('says so when somebody saved between the question and the yes', async () => {
    const desk = await open({ waiting: [waiting(7)] });
    await addRule('chore');
    await save().click();
    await expect.element(question()).toBeVisible();
    theirs(desk, [trackingRule(1, { labels: ['theirs'] })]);

    await barButton('Save and close').click();

    await barSays('Farah saved this first.');
    await expect.element(label()).toHaveValue('chore');
    expect(desk.state.tracking.waiting).toHaveLength(1);
    await barButton('Save mine').click();
    await expect.element(question()).toHaveTextContent('Saving closes SHOP-7.');
    await barButton('Save and close').click();
    await barSays('Rules saved. 1 ticket closed.');
    expect(saves(desk).at(-1)).toMatchObject({ revision: 'rules-2', closeTickets: true });
  });

  test('saves what is typed now with Save mine, after somebody saved between the question and the yes', async () => {
    const desk = await open({ waiting: [waiting(7)] });
    await addRule('chore');
    await save().click();
    await expect.element(question()).toBeVisible();
    theirs(desk, []);
    await barButton('Save and close').click();
    await barSays('Farah saved this first.');
    await why().fill('Chores stay here.');

    await barButton('Save mine').click();

    await expect.element(question()).toHaveTextContent('Saving closes SHOP-7.');
    expect(saves(desk).at(-1)).toMatchObject({
      revision: 'rules-2',
      closeTickets: false,
      rules: [{}, {}, { labels: ['chore'], note: 'Chores stay here.' }],
    });
  });

  test('says Saving until the desk has answered, takes no edits and sends nothing twice', async () => {
    const desk = await open();
    await addRule('chore');
    desk.hang(PUT);

    await save().click();

    await barSays('Saving');
    await expect.element(save()).toHaveAttribute('aria-busy', 'true');
    await expect.element(label()).toHaveAttribute('readonly');
    await expect.element(testId('tracking-add')).toBeDisabled();
    await userEvent.keyboard('{Enter}');
    expect(saves(desk)).toHaveLength(1);
  });

  test('says that the save of the yes is on its way, and takes no second go', async () => {
    const desk = await open({ waiting: [waiting(7)] });
    await addRule('chore');
    await save().click();
    await expect.element(question()).toBeVisible();
    desk.hang(PUT);

    await barButton('Save and close').click();

    await barSays('Saving');
    await expect.element(save()).toHaveAttribute('aria-busy', 'true');
  });

  test.each([
    ['fails', (desk: SettingsDesk) => desk.override(PUT, 500, { error: 'internal' }), 'The desk made a mistake.'],
    ['is not there', (desk: SettingsDesk) => desk.down(PUT), 'The desk does not answer.'],
  ])('says that nothing was saved when the desk %s, and sends it again when told to', async (_, break_, why_) => {
    const desk = await open();
    await addRule('chore');
    break_(desk);

    await save().click();

    await barSays('Not saved.');
    await barSays(why_);
    await expect.element(label()).toHaveValue('chore');
    desk.restore(PUT);
    await barButton('Try again').click();
    await barSays('Rules saved.');
  });

  test('keeps what was typed when the session has ended', async () => {
    const desk = await open();
    await addRule('chore');
    desk.override(PUT, 401, { error: 'unauthenticated' });

    await save().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(label()).toHaveValue('chore');
    expect(barText()).toBe('');
  });

  test('asks before leaving unsaved rules behind, by a link, by Back and by closing the tab', async () => {
    const desk = await openSettings('/settings/desk/workflow', {
      tracking: trackingState({ rules: [HOTFIX(), DOCS()] }),
    });
    await desk.go(PATH);
    await expect.element(testId('settings-tracking')).toBeVisible();
    await addRule('chore');

    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    await link('People').click();
    await expect.element(question()).toHaveTextContent('Leave without saving?');
    await barButton('Stay').click();
    await expect.element(label()).toHaveValue('chore');
    await desk.back();
    await barButton('Stay').click();
    expect(desk.path()).toBe(PATH);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await userEvent.keyboard('gb');
    await barSays('Leave without saving?');
    await barButton('Stay').click();
    await page.viewport(390, 844);
    await testId('settings-page-select').selectOptions('/settings/people');
    await barButton('Stay').click();
    expect(desk.path()).toBe(PATH);
    await page.viewport(1440, 900);
    await link('People').click();
    await barButton('Leave').click();
    await expect.poll(desk.path).toBe('/settings/people');
  });

  test('drops what was typed with Discard', async () => {
    const desk = await open();
    await addRule('chore');

    await button('Discard').click();

    await expect.element(panelText()).toHaveTextContent('1 kind of ticket is not.');
    expect(sentences()).toHaveLength(2);
    expect(save().query()).toBeNull();
    expect(saves(desk)).toEqual([]);
  });

  test('reads again by itself, without touching what somebody types', async () => {
    const desk = await open();
    theirs(desk, [trackingRule(1, { labels: ['theirs'] })]);
    window.dispatchEvent(new Event('focus'));
    await expect.poll(sentences).toEqual(['Tickets with the label theirs are not followed.']);

    await addRule('chore');
    theirs(desk, []);
    window.dispatchEvent(new Event('focus'));
    await expect
      .poll(
        () => desk.calls.filter((call) => call.method === 'GET' && call.path === '/api/release-tracking/rules').length,
      )
      .toBeGreaterThanOrEqual(3);

    await expect.element(label()).toHaveValue('chore');
    expect(sentences()).toEqual([
      'Tickets with the label theirs are not followed.',
      'Tickets with the label chore are not followed.',
    ]);
  });

  test('keeps the rules and says since when they are old while the desk does not answer', async () => {
    const desk = await open();
    desk.down(GET);

    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('settings-warning')).toHaveTextContent('The desk does not answer.');
    await expect.element(testId('settings-warning')).toHaveTextContent('As of ');
    expect(sentences()).toHaveLength(2);
  });

  test('saves with the keyboard alone', async () => {
    const desk = await open({ waiting: [waiting(7)] });
    const add = testId('tracking-add').element();
    if (add instanceof HTMLElement) add.focus();

    await press('Enter');
    await expect.element(label()).toHaveFocus();
    await userEvent.keyboard('chore');
    await press('Enter');
    await expect.element(barButton('Keep editing')).toBeVisible();
    await expect.element(label()).toHaveFocus();
    await userEvent.tab();
    await expect.element(page.getByRole('alertdialog')).toHaveFocus();
    const asked = saves(desk).length;
    await userEvent.keyboard('The page is white {Enter}');
    await expect.element(page.getByRole('alertdialog')).toHaveFocus();
    expect(saves(desk)).toHaveLength(asked);
    await userEvent.tab();
    await expect.element(barButton('Save and close')).toHaveFocus();
    await press('Enter');

    await barSays('Rules saved. 1 ticket closed.');
    expect(saves(desk).at(-1)).toMatchObject({ closeTickets: true });
  });
});

describe('Settings › Release tracking for others', () => {
  test('is for admins only', async () => {
    const desk = await openSettings(PATH, { role: 'member' });

    await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
    await expect.element(testId('settings-tracking')).not.toBeInTheDocument();
    expect(desk.calls.filter((call) => call.path.startsWith('/api/release-tracking'))).toEqual([]);
  });

  test('says that it could not be loaded, and reads again', async () => {
    const desk = await openSettings('/connect', { tracking: trackingState({ rules: [HOTFIX()] }) });
    desk.override(GET, 500, { error: 'internal' });
    await desk.go(PATH);
    await expect.element(testId('tracking-error')).toHaveTextContent('Release tracking could not be loaded.');

    desk.restore(GET);
    await button('Try again').click();

    await expect.element(testId('settings-tracking')).toBeVisible();
  });
});

describe('Settings › Release tracking to look at', () => {
  const long = 'a-label-as-long-as-anybody-could-make-it-for-a-rule-of-the-desk';
  const many = [
    HOTFIX(),
    trackingRule(2, {
      labels: [long, 'documentation'],
      types: ['bug', 'task'],
      sources: ['error', 'desk'],
      repos: [`acme/${long}`],
      note: `Because ${long} ${long} is not released.`,
    }),
    trackingRule(3, { labels: ['documentation'], outcome: 'tracked' }),
    trackingRule(4),
    trackingRule(5, { labels: ['never'] }),
  ];

  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    await open({ rules: many, waiting: Array.from({ length: 12 }, (_, index) => waiting(101 + index)) });
    const check = async () => {
      await settled();
      await expect.poll(sideways).toEqual([]);
      window.scrollTo(0, 0);
      await inBothModes();
    };
    await check();

    await opener(1).click();
    await expect.element(label()).toBeVisible();
    await check();

    await why().fill('n'.repeat(201));
    await save().click();
    await expect.element(why()).toHaveAttribute('aria-invalid', 'true');
    await check();

    await why().fill('Because.');
    await label().fill('chore');
    await expect.poll(() => document.body.textContent).toContain('Closes 12 tickets.');
    await check();

    await save().click();
    await expect.element(question()).toBeVisible();
    await check();

    await barButton('Save and close').click();
    await expect.element(panelText()).toHaveTextContent('12 tickets were closed.');
    await check();
  });
});
