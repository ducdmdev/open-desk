import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { openSettings, ruleOf, type SettingsState } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, standsOn, testId } from './settings-desk-parts.ts';

const PATH = '/settings/projects/SHOP/ignored';
const QUESTION = 'Delete “*ResizeObserver loop*”? These errors come in again.';

const rows = () => testId('ignore-rule');
const pattern = () => testId('ignore-rule-pattern-input');
const reason = () => testId('ignore-rule-reason');
const answer = () => testId('ignore-rule-preview');
const button = (name: string) => page.getByRole('button', { name, exact: true });
const create = () => testId('ignore-rule-submit');
const addRule = () => button('Add rule');
const menu = (text: string) => button(`More for the rule ${text}`);
const entry = (name: string) => page.getByRole('menuitem', { name, exact: true });

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const NOISE = ruleOf('rule-1', '*ResizeObserver loop*', {
  reason: 'Browser noise',
  droppedCount: 212,
  lastDroppedAt: hoursAgo(5),
});
const PREVIEWS = ruleOf('rule-2', 'preview-*', {
  field: 'environment',
  enabled: false,
  droppedCount: 86,
  lastDroppedAt: hoursAgo(9 * 24),
});
const PAPER = ruleOf('rule-3', 'Paper is almost empty*');
const HEALTH = {
  id: 'rule-desk',
  field: 'operation' as const,
  pattern: 'GET /health*',
  reason: 'Checks of the load balancer',
  enabled: true,
  droppedCount: 1_840,
  lastDroppedAt: hoursAgo(1),
};

async function open(overrides: Partial<SettingsState> = {}, path = PATH) {
  const desk = await openSettings(path, overrides);
  await expect.element(testId('settings-ignored')).toBeVisible();
  return desk;
}

async function write(overrides: Partial<SettingsState> = {}) {
  const desk = await open(overrides);
  await addRule().click();
  await expect.element(pattern()).toHaveFocus();
  return desk;
}

const previews = (calls: readonly { method: string; path: string; body: unknown }[]) =>
  calls.filter((call) => call.path.endsWith('/ignore-rules/preview')).map((call) => call.body);

async function tabTo(target: () => Element) {
  for (let step = 0; step < 80 && document.activeElement !== target(); step += 1) await userEvent.tab();
  expect(document.activeElement).toBe(target());
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › Ignore rules', () => {
  test('says how many drop errors, and each rule with its reason and what it dropped', async () => {
    await open({ rules: [NOISE, PREVIEWS, PAPER], deskRules: [HEALTH] });

    await expect.element(panelText()).toHaveTextContent('3 rules drop errors. 1 is off.');
    await expect.element(panelText()).toHaveTextContent("This project's rules dropped 298 errors.");
    await expect.poll(() => document.title).toBe('Ignore rules · Online shop · Settings · Acme Desk');
    await expect.element(rows().nth(0)).toHaveTextContent('Message *ResizeObserver loop*');
    await expect.element(rows().nth(0)).toHaveTextContent('Browser noise');
    await expect.element(rows().nth(0)).toHaveTextContent('Dropped 212 errors, last 5 h ago.');
    await expect.element(rows().nth(1)).toHaveTextContent('Nothing dropped yet.');
    await expect.element(rows().nth(2)).toHaveTextContent('Operation GET /health*');
    await expect.element(rows().nth(2)).toHaveTextContent('For the whole desk.');
    await expect.element(rows().nth(2)).toHaveTextContent('Dropped 1,840 errors, last 1 h ago.');
    await expect.element(rows().nth(3)).toHaveTextContent('OffDropped 86 errors, last 9 d ago.');
    await expect.element(rows().nth(3)).toHaveAttribute('data-enabled', 'false');
    await expect.element(menu('GET /health*')).toBeVisible();
  });

  test('switches a rule of the whole desk and deletes it after it says that it counts for every project', async () => {
    const desk = await open({ deskRules: [HEALTH] });

    await menu(HEALTH.pattern).click();
    await entry('Switch off').click();
    await barSays('These errors come in again.');
    await expect.element(rows()).toHaveAttribute('data-enabled', 'false');
    await expect.element(rows()).toHaveTextContent('For the whole desk.');
    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(rows()).toHaveAttribute('data-enabled', 'true');

    await menu(HEALTH.pattern).click();
    await entry('Delete').click();
    await expect
      .element(
        page.getByRole('alertdialog', { name: 'Delete “GET /health*” for every project? These errors come in again.' }),
      )
      .toBeVisible();
    await barButton('Delete rule').click();

    await barSays('Rule deleted.');
    await expect.element(testId('ignore-rules-empty')).toBeVisible();
    expect(desk.writes().map((call) => `${call.method} ${call.path}`)).toEqual([
      'PATCH /api/projects/SHOP/ignore-rules/rule-desk',
      'PATCH /api/projects/SHOP/ignore-rules/rule-desk',
      'DELETE /api/projects/SHOP/ignore-rules/rule-desk',
    ]);
  });

  test('offers nothing on a rule of the whole desk to somebody who does not see every project', async () => {
    await open({ rules: [NOISE], deskRules: [{ ...HEALTH, droppedCount: null, lastDroppedAt: null }] });

    await expect.element(rows().nth(1)).toHaveTextContent('For the whole desk.');
    await expect.element(menu(NOISE.pattern)).toBeVisible();
    expect(menu(HEALTH.pattern).query()).toBeNull();
  });

  test('says what a rule is for while there is none', async () => {
    await open();

    await expect.element(panelText()).toHaveTextContent('Every error comes in.');
    await expect.element(testId('ignore-rules-empty')).toHaveTextContent('A rule keeps noise from becoming tickets.');
    await expect.element(addRule()).toBeVisible();
  });

  test('switches a rule off and on from its menu, each time with Undo', async () => {
    const desk = await open({ rules: [NOISE] });

    await menu(NOISE.pattern).click();
    await entry('Switch off').click();

    await barSays('These errors come in again.');
    await expect.element(rows()).toHaveAttribute('data-enabled', 'false');
    await expect.element(panelText()).toHaveTextContent('Every error comes in. 1 rule is off.');
    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(rows()).toHaveAttribute('data-enabled', 'true');

    await menu(NOISE.pattern).click();
    await entry('Switch off').click();
    await barSays('These errors come in again.');
    await menu(NOISE.pattern).click();
    await entry('Switch on').click();

    await barSays('The rule drops errors again.');
    expect(desk.writes().map((call) => call.body)).toEqual([
      { enabled: false },
      { enabled: true },
      { enabled: false },
      { enabled: true },
    ]);
  });

  test('keeps a switched rule in its place until the page is opened anew', async () => {
    await open({ rules: [NOISE, PAPER] });
    await expect.element(rows().nth(0)).toHaveTextContent(NOISE.pattern);

    await menu(NOISE.pattern).click();
    await entry('Switch off').click();
    await barSays('These errors come in again.');

    await expect.element(rows().nth(0)).toHaveTextContent(NOISE.pattern);
    await expect.element(rows().nth(0)).toHaveAttribute('data-enabled', 'false');
    await page.getByRole('link', { name: 'Privacy', exact: true }).click();
    await expect.element(testId('settings-privacy')).toBeVisible();
    await page.getByRole('link', { name: 'Ignore rules', exact: true }).click();
    await expect.element(rows().nth(0)).toHaveTextContent(PAPER.pattern);
    await expect.element(rows().nth(1)).toHaveTextContent(NOISE.pattern);
  });

  test('asks before it deletes a rule, and then puts the cursor on Add rule', async () => {
    const desk = await open({ rules: [NOISE] });

    await menu(NOISE.pattern).click();
    await entry('Delete').click();

    await expect.element(page.getByRole('alertdialog', { name: QUESTION })).toBeVisible();
    await expect.element(barButton('Keep it')).toHaveFocus();
    await barButton('Keep it').click();
    expect(desk.writes()).toEqual([]);

    await menu(NOISE.pattern).click();
    await entry('Delete').click();
    await barButton('Delete rule').click();

    await barSays('Rule deleted.');
    await expect.element(testId('ignore-rules-empty')).toBeVisible();
    await expect.element(page.getByRole('heading', { name: 'Ignore rules', level: 2 })).toHaveFocus();
    expect(desk.writes().map((call) => call.method)).toEqual(['DELETE']);
  });

  test('puts the cursor on the rule that follows a deleted one', async () => {
    await open({ rules: [NOISE, PAPER] });

    await menu(NOISE.pattern).click();
    await entry('Delete').click();
    await barButton('Delete rule').click();

    await barSays('Rule deleted.');
    await expect.element(menu(PAPER.pattern)).toHaveFocus();
  });

  test('takes a rule that somebody else deleted as deleted', async () => {
    const desk = await open({ rules: [NOISE] });
    desk.override('DELETE /api/projects/SHOP/ignore-rules/rule-1', 404, { error: 'ignore_rule_not_found' });

    await menu(NOISE.pattern).click();
    await entry('Delete').click();
    await barButton('Delete rule').click();

    await barSays('Rule deleted.');
    expect(rows().query()).toBeNull();
  });

  test('says that a rule to switch off is gone, and reads the rules again', async () => {
    const desk = await open({ rules: [NOISE] });
    desk.state.rules = [];

    await menu(NOISE.pattern).click();
    await entry('Switch off').click();

    await barSays('Not saved. This rule is gone.');
    await expect.element(testId('ignore-rules-empty')).toBeVisible();
  });

  test('says that nothing was saved while the desk is away, and tries again when told to', async () => {
    const desk = await open({ rules: [NOISE] });
    desk.down('PATCH /api/projects/SHOP/ignore-rules/rule-1');

    await menu(NOISE.pattern).click();
    await entry('Switch off').click();

    await barSays('Not saved. The desk does not answer.');
    desk.restore('PATCH /api/projects/SHOP/ignore-rules/rule-1');
    await barButton('Try again').click();
    await barSays('These errors come in again.');
  });
});

describe('Settings › Ignore rules › a new rule', () => {
  test('is a sentence, counts by itself what it would have dropped, and names 3 tickets', async () => {
    const desk = await write({ preview: { errors: 212, tickets: 5, days: 14 } });

    await expect.element(testId('ignore-rule-form')).toHaveTextContent('Drop errors whose message looks like');
    await expect
      .element(pattern())
      .toHaveAccessibleDescription(/\* stands for any text\. The whole message must match\./);
    expect(create().query()).toBeNull();

    await pattern().fill('*connection reset*');

    await expect.element(answer()).toHaveTextContent('Would have dropped 212 of 1,628 errors.');
    await expect.element(answer()).toHaveTextContent('In the last 14 days.');
    await expect.element(answer()).toHaveTextContent('connection reset by peer90 in SHOP-1');
    await expect.element(answer()).toHaveTextContent('Cart total wrong8 in SHOP-3');
    await expect.element(answer()).toHaveTextContent('and 2 more tickets');
    const reached = page.getByRole('link', { name: 'connection reset by peer', exact: true });
    await expect.element(reached).toHaveAttribute('href', '/tickets/SHOP-1');
    await expect.element(reached).toHaveAttribute('target', '_blank');
    expect(previews(desk.calls)).toEqual([{ field: 'message', pattern: '*connection reset*' }]);

    await reason().fill('Clients that leave.');
    await create().click();

    await barSays('Rule added.');
    await expect.element(rows()).toHaveTextContent('Message *connection reset*');
    await expect
      .element(testId('settings-ignored'))
      .toHaveTextContent('SHOP-1, SHOP-2, SHOP-3 and 2 more stay open. Only new errors are dropped.');
    await expect.element(addRule()).toHaveFocus();
    expect(testId('ignore-rule-form').query()).toBeNull();
    expect(desk.writes().at(-1)?.body).toEqual({
      field: 'message',
      pattern: '*connection reset*',
      reason: 'Clients that leave.',
    });

    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(testId('ignore-rules-empty')).toBeVisible();
    expect(desk.state.rules).toEqual([]);
  });

  test('compares the part chosen in its sentence', async () => {
    const desk = await write();

    await button('message, change the part that is compared').click();
    await page.getByRole('menuitemradio', { name: 'operation' }).click();
    await pattern().fill('GET /health*');

    await expect.element(answer()).toHaveTextContent('Would have dropped 128 of 1,628 errors.');
    await expect.element(pattern()).toHaveAccessibleDescription(/The whole operation must match\./);
    expect(previews(desk.calls).at(-1)).toEqual({ field: 'operation', pattern: 'GET /health*' });
  });

  test('offers * around a text that matches nothing, and * for numbers', async () => {
    await write({ previewWithoutStar: { errors: 0, tickets: 0, examples: [] } });

    await pattern().fill('reset');
    await expect.element(answer()).toHaveTextContent('Nothing in 14 days looks like this.');
    await button('Put * around it').click();
    await expect.element(pattern()).toHaveValue('*reset*');
    await expect.element(pattern()).toHaveFocus();
    await expect.element(answer()).toHaveTextContent('Would have dropped 128 of 1,628 errors.');

    await pattern().fill('Order 4711 failed after 30 s');
    await button('Put * for numbers').click();
    await expect.element(pattern()).toHaveValue('Order * failed after * s');
    await expect.element(pattern()).toHaveFocus();
  });

  test('warns when it would drop every error', async () => {
    await write({ preview: { errors: 1_628, tickets: 12, days: 14 } });

    await pattern().fill('*e*');

    await expect.element(answer()).toHaveTextContent('Would have dropped all 1,628 errors.');
  });

  test('says under the field why the desk would not take a pattern', async () => {
    const desk = await write();

    await pattern().fill('**');
    await expect.element(pattern()).toHaveAccessibleDescription('Only * would drop every error. Add some text.');
    await expect.element(pattern()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(create()).toBeDisabled();
    await pattern().fill('x'.repeat(501));
    await expect.element(pattern()).toHaveAccessibleDescription(/At most 500 characters\./);
    await expect.element(create()).toBeDisabled();

    desk.override('POST /api/projects/SHOP/ignore-rules/preview', 422, {
      error: 'text_refused',
      fields: [{ field: 'pattern', rule: 'not_clean' }],
    });
    await pattern().fill('jane@acme.example');

    await expect.element(pattern()).toHaveAccessibleDescription('The desk hides this text. Write * instead.');
    await expect.element(pattern()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(create()).toBeDisabled();
    expect(desk.writes().filter((call) => !call.path.endsWith('/preview'))).toEqual([]);
  });

  test('needs a reason, and takes the refusal of the desk at its field', async () => {
    const desk = await write();
    await pattern().fill('*reset*');
    await expect.element(create()).toBeEnabled();

    await create().click();

    await expect.element(reason()).toHaveFocus();
    await expect.element(reason()).toHaveAccessibleDescription('Say why. The next person reads it.');
    await reason().fill('Since 24.12.2026');
    desk.override('POST /api/projects/SHOP/ignore-rules', 422, {
      error: 'text_refused',
      fields: [{ field: 'reason', rule: 'date' }],
    });
    await create().click();

    await expect.element(reason()).toHaveAccessibleDescription(/Leave out the date\./);
    await expect.element(reason()).toHaveFocus();
    await expect.element(reason()).toHaveValue('Since 24.12.2026');
  });

  test('says that a project holds 100 rules', async () => {
    await write({ rules: Array.from({ length: 100 }, (_, index) => ruleOf(`rule-${index}`, `noise ${index}`)) });

    await pattern().fill('*reset*');

    await expect
      .element(pattern())
      .toHaveAccessibleDescription(/A project holds 100 rules\. Delete an old rule first\./);
    await expect.element(create()).toBeDisabled();
  });

  test('says why the desk would not take the rule, and keeps what was typed', async () => {
    const desk = await write();
    await pattern().fill('*reset*');
    await reason().fill('Noise');
    desk.override('POST /api/projects/SHOP/ignore-rules', 409, { error: 'too_many_ignore_rules' });

    await create().click();

    await barSays('Not saved. A project holds 100 rules. Delete an old rule first.');
    await expect.element(pattern()).toHaveValue('*reset*');
    await expect.element(reason()).toHaveValue('Noise');
  });

  test('says that it could not count, and counts again', async () => {
    const desk = await write();
    desk.down('POST /api/projects/SHOP/ignore-rules/preview');

    await pattern().fill('*reset*');

    await expect.element(answer()).toHaveTextContent('The desk could not count it.');
    await expect.element(create()).toBeDisabled();
    desk.restore('POST /api/projects/SHOP/ignore-rules/preview');
    await button('Try again').click();
    await expect.element(answer()).toHaveTextContent('Would have dropped 128 of 1,628 errors.');
    await expect.element(create()).toBeEnabled();
  });

  test('counts anew by itself once the session is back', async () => {
    const desk = await write();
    desk.override('POST /api/projects/SHOP/ignore-rules/preview', 401, { error: 'unauthenticated' });
    await pattern().fill('*reset*');
    await expect.element(answer()).toHaveTextContent('The desk could not count it.');

    desk.restore('POST /api/projects/SHOP/ignore-rules/preview');
    window.dispatchEvent(new Event('focus'));

    await expect.element(answer()).toHaveTextContent('Would have dropped 128 of 1,628 errors.');
    await expect.element(create()).toBeEnabled();
  });

  test('says Counting and Saving until the desk has answered, and sends the rule once', async () => {
    const desk = await write();
    desk.hang('POST /api/projects/SHOP/ignore-rules/preview');

    await pattern().fill('*reset*');
    await expect.element(answer()).toHaveTextContent('Counting');
    await expect.element(create()).toBeDisabled();
    desk.restore('POST /api/projects/SHOP/ignore-rules/preview');
    await pattern().fill('*reset by peer*');
    await expect.element(create()).toBeEnabled();
    desk.hang('POST /api/projects/SHOP/ignore-rules');
    await reason().fill('Noise');
    await create().click();

    await barSays('Saving');
    await expect.element(create()).toHaveAttribute('aria-busy', 'true');
    await reason().click();
    await userEvent.keyboard('{Enter}');
    expect(desk.writes().filter((call) => call.path.endsWith('/ignore-rules'))).toHaveLength(1);
  });

  test('keeps what was typed when the session has ended', async () => {
    const desk = await write();
    await pattern().fill('*reset*');
    await reason().fill('Noise');
    desk.override('POST /api/projects/SHOP/ignore-rules', 401, { error: 'unauthenticated' });

    await create().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(reason()).toHaveValue('Noise');
    expect(barText()).toBe('');
  });

  test('asks before the page is left with a rule half written, and Cancel asks nothing', async () => {
    const desk = await write();
    await pattern().fill('*reset*');

    await page.getByRole('link', { name: 'Privacy', exact: true }).click();
    await page
      .getByRole('alertdialog', { name: 'Leave without saving?' })
      .getByRole('button', { name: 'Stay' })
      .click();
    expect(desk.path()).toBe(PATH);
    await expect.element(pattern()).toHaveValue('*reset*');

    await button('Cancel').click();

    await expect.element(addRule()).toHaveFocus();
    expect(testId('ignore-rule-form').query()).toBeNull();
    await page.getByRole('link', { name: 'Privacy', exact: true }).click();
    await expect.poll(desk.path).toBe('/settings/projects/SHOP/privacy');
  });

  test('is written and deleted with the keyboard alone', async () => {
    const desk = await open();
    await tabTo(() => addRule().element());
    await userEvent.keyboard('{Enter}');
    await expect.element(pattern()).toHaveFocus();
    await userEvent.keyboard('*reset*');
    await tabTo(() => reason().element());
    await userEvent.keyboard('Noise');
    await expect.element(create()).toBeEnabled();
    await userEvent.keyboard('{Enter}');
    await barSays('Rule added.');

    await tabTo(() => menu('*reset*').element());
    await userEvent.keyboard('{Enter}');
    await expect.element(entry('Switch off')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(entry('Delete')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(barButton('Keep it')).toHaveFocus();
    await tabTo(() => barButton('Delete rule').element());
    await userEvent.keyboard('{Enter}');

    await expect.element(testId('ignore-rules-empty')).toBeVisible();
    expect(desk.state.rules).toEqual([]);
  });
});

describe('Settings › Ignore rules › started from a ticket', () => {
  const FROM = `${PATH}?ticket=SHOP-1`;

  test('is filled in from its error, with the cursor in the reason', async () => {
    const desk = await open({}, FROM);

    await expect.element(testId('ignore-suggestion')).toHaveTextContent('Filled in from SHOP-1.');
    await expect.element(pattern()).toHaveValue('connection reset by peer');
    await expect.element(reason()).toHaveFocus();
    await expect.element(answer()).toHaveTextContent('Would have dropped 128 of 1,628 errors.');

    await button('message, change the part that is compared').click();
    await page.getByRole('menuitemradio', { name: 'service' }).click();
    await expect.element(pattern()).toHaveValue('shop-web');

    await reason().fill('Noise');
    await create().click();

    await barSays('Rule added.');
    await expect.poll(desk.path).toBe(PATH);
    await expect
      .element(testId('settings-ignored'))
      .toHaveTextContent('SHOP-1, SHOP-2 and SHOP-3 stay open. Only new errors are dropped.');
  });

  test.each([
    [
      'left the page',
      async () => {
        await page.getByRole('link', { name: 'Privacy', exact: true }).click();
        await barButton('Leave').click();
        await standsOn('Privacy');
      },
    ],
    [
      'closed the form',
      async () => {
        await button('Cancel').click();
        await expect.poll(() => create().query()).toBeNull();
      },
    ],
  ])('says in the bar that the rule was not added, once the reader %s', async (_how, leave) => {
    const desk = await open({}, FROM);
    await expect.element(answer()).toHaveTextContent('Would have dropped 128 of 1,628 errors.');
    await reason().fill('Noise');
    const release = desk.hold('POST /api/projects/SHOP/ignore-rules');
    await create().click();
    await leave();
    desk.override('POST /api/projects/SHOP/ignore-rules', 422, {
      error: 'text_refused',
      fields: [{ field: 'reason', rule: 'date' }],
    });

    release();

    await barSays('Rule not saved on Ignore rules. Leave out the date.');
  });

  test('takes nobody back who left while the rule was added', async () => {
    const desk = await open({}, FROM);
    await expect.element(answer()).toHaveTextContent('Would have dropped 128 of 1,628 errors.');
    await reason().fill('Noise');
    const release = desk.hold('POST /api/projects/SHOP/ignore-rules');
    await create().click();
    await page.getByRole('link', { name: 'Privacy', exact: true }).click();
    await barButton('Leave').click();
    await standsOn('Privacy');

    release();

    await barSays('Rule added.');
    expect(desk.path()).toBe('/settings/projects/SHOP/privacy');
  });

  test('says that it could not read the ticket while the desk does not answer', async () => {
    const desk = await openSettings('/connect');
    desk.down('GET /api/tickets/SHOP-9/ignore-suggestion');

    await desk.go(`${PATH}?ticket=SHOP-9`);

    await expect.element(testId('ignore-suggestion')).toHaveTextContent('The desk could not read SHOP-9.');
    await expect.element(pattern()).toHaveValue('');
  });

  test('says that a ticket has no error to start from', async () => {
    const desk = await openSettings('/connect');
    desk.override('GET /api/tickets/SHOP-9/ignore-suggestion', 404, { error: 'no_reported_error' });

    await desk.go(`${PATH}?ticket=SHOP-9`);

    await expect.element(testId('ignore-suggestion')).toHaveTextContent('SHOP-9 has no error to start from.');
    await expect.element(pattern()).toHaveValue('');
    await button('Cancel').click();
    await expect.poll(desk.path).toBe(PATH);
    await expect.poll(() => testId('ignore-rule-form').query()).toBeNull();
  });
});

describe('Settings › Ignore rules in its states', () => {
  test('tells a member to ask an admin, and shows nothing of the page', async () => {
    const desk = await openSettings(PATH, { role: 'member', rules: [NOISE] });

    await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
    expect(rows().query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  test('shows the whole of a long pattern on a phone', async () => {
    await page.viewport(390, 900);
    await open({ rules: [ruleOf('rule-1', `*${'connection reset by peer '.repeat(12)}*`)] });

    const title = testId('ignore-rule-pattern').element().parentElement;

    expect(title?.scrollHeight).toBe(title?.clientHeight);
    expect(title?.getBoundingClientRect().height).toBeGreaterThan(120);
  });

  test('wraps a long title among what a rule would drop, and leaves none of it out', async () => {
    await page.viewport(390, 900);
    const headline = `PaymentProviderTimeout ${'in the checkout of returning customers '.repeat(3)}`;
    await write({ preview: { errors: 9, tickets: 1, days: 14, examples: [{ key: 'SHOP-1', headline, errors: 9 }] } });
    await pattern().fill('*timeout*');

    const title = page.getByRole('link', { name: /PaymentProviderTimeout/ });
    await expect.element(title).toBeVisible();
    expect(title.element().scrollWidth).toBeLessThanOrEqual(title.element().clientWidth);
    expect(title.element().getBoundingClientRect().height).toBeGreaterThan(40);
  });

  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    const long = 'PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers';
    await open(
      {
        rules: [NOISE, PREVIEWS, ruleOf('rule-4', long, { reason: long })],
        deskRules: [HEALTH],
        preview: { errors: 1_628, tickets: 12, days: 14, examples: [{ key: 'SHOP-1', headline: long, errors: 9 }] },
      },
      `${PATH}?ticket=SHOP-1`,
    );
    await expect.element(answer()).toHaveTextContent('Would have dropped all 1,628 errors.');
    await create().click();
    await expect.element(reason()).toHaveAttribute('aria-invalid', 'true');

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
  });
});

describe('Try again on the count of what a rule would drop', () => {
  test('hands the focus back to the pattern it counts', async () => {
    const desk = await open();
    await testId('ignore-rule-open').click();
    desk.override('POST /api/projects/SHOP/ignore-rules/preview', 500, { error: 'internal' });
    await pattern().fill('boom');
    await expect.element(button('Try again')).toBeVisible();
    const again = button('Try again').element();
    again.focus();
    desk.restore('POST /api/projects/SHOP/ignore-rules/preview');
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.poll(() => button('Try again').query()).toBeNull();
    await expect.element(pattern()).toHaveFocus();
  });
});
