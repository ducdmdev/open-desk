import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { openPages, ticketOf } from './pages-desk.tsx';
import {
  KINDS,
  NOTHING_SET_UP,
  openSettings,
  projectView,
  type SettingsDesk,
  type SettingsState,
  SHOP,
  signedIn,
  sourceOf,
} from './settings-desk.tsx';
import { barButton, barSays, panelText, testId } from './settings-desk-parts.ts';

const DEFAULT = projectView('DESK', 'Default', { isDefault: true });

const EMPTY: Partial<SettingsState> = { projects: [DEFAULT], sources: [], setup: NOTHING_SET_UP };

const PROJECT_ONLY: Partial<SettingsState> = {
  projects: [SHOP],
  sources: [],
  setup: { ...NOTHING_SET_UP, project: { key: 'SHOP', name: 'Online shop' } },
};

const HTTP_SOURCE = sourceOf('shop-production', 'SHOP', 'http', { displayName: 'Online shop production' });

const connectedTo = (source = HTTP_SOURCE): Partial<SettingsState> => ({
  projects: [SHOP],
  sources: [source],
  setup: {
    ...NOTHING_SET_UP,
    project: { key: 'SHOP', name: 'Online shop' },
    source: { project: 'SHOP', key: source.key, kind: source.kind },
  },
});

const FIRST = { key: 'SHOP-1', title: 'checkout: TypeError in sumCart', project: 'SHOP' };

const AFTER_THE_FIRST: Partial<SettingsState> = {
  projects: [SHOP],
  sources: [{ ...HTTP_SOURCE, health: 'healthy' }],
  setup: {
    ...NOTHING_SET_UP,
    project: { key: 'SHOP', name: 'Online shop' },
    source: { project: 'SHOP', key: 'shop-production', kind: 'http' },
    firstTicket: FIRST,
    have: { ...NOTHING_SET_UP.have, tickets: true },
  },
};

const steps = () =>
  [1, 2, 3, 4].map((number) =>
    document.querySelector(`[data-testid="guide-step-${number}"]`)?.getAttribute('data-state'),
  );

const NOW = ['now', 'later', 'later', 'later'];

const SLOW = { timeout: 10_000 };

const button = (name: string) => page.getByRole('button', { name, exact: true });
const link = (name: string) => page.getByRole('link', { name, exact: true });
const newLines = () => testId('setup-new-token');
const token = () => testId('issued-source-token-value');
const writes = (desk: SettingsDesk) => desk.writes().map((write) => `${write.method} ${write.path}`);
const askClose = () => testId('guide-close').click();

async function nameTheShop(): Promise<void> {
  await testId('project-name-input').fill('Online shop');
  await testId('project-key').fill('SHOP');
  await testId('project-save').click();
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('the first run of a new desk', () => {
  test('leads an admin over a project, a program and its first error to an AI client', async () => {
    const desk = await openSettings('/today', EMPTY);

    await expect.element(panelText()).toHaveTextContent('What is your product called?');
    await expect.poll(steps).toEqual(NOW);
    await expect.element(testId('project-name-input')).toHaveFocus();
    await expect
      .element(testId('project-privacy'))
      .toHaveTextContent('Privacy: StandardNames, addresses, dates and insurance numbers stay readable.');
    await expect.element(page.getByText('2 to 10 capitals and digits. It can never change.')).toBeVisible();
    expect(testId('project-default').query()).toBeNull();
    await nameTheShop();

    await expect.element(panelText()).toHaveTextContent('How do its errors get here?');
    await expect.poll(steps).toEqual(['done', 'now', 'later', 'later']);
    await expect.element(link('Online shop')).toHaveAttribute('href', '/settings/projects/SHOP');
    await testId('offer-http').click();

    await expect.element(panelText()).toHaveTextContent('The first error opens a ticket here.');
    await expect.poll(steps).toEqual(['done', 'done', 'now', 'later']);
    await expect.element(token()).toBeVisible();
    await expect.element(testId('issued-source-curl')).toBeVisible();
    await expect.element(testId('first-error')).toHaveTextContent('Waiting for the first error.');
    await expect.element(link('connect your AI client')).toHaveAttribute('href', '/connect');
    await testId('send-test-error').click();

    await expect.element(panelText(), SLOW).toHaveTextContent('Your first error is in.');
    await expect.poll(steps).toEqual(['done', 'done', 'done', 'now']);
    await expect.element(testId('first-ticket').getByRole('link')).toHaveAttribute('href', '/tickets/SHOP-1?at=new');
    await expect.element(link('The first error')).toHaveAttribute('href', '/tickets/SHOP-1?at=new');
    await expect.element(testId('guide-client')).toHaveTextContent('claude mcp add --transport http desk');
    await expect.element(testId('guide-client')).toHaveTextContent('Waiting for Claude Code.');
    expect(link('Connect it').query()).toBeNull();
    await testId('copy-client-lines').click();
    desk.state.aiTokens = [signedIn('Claude Code')];

    await expect
      .element(testId('guide-client'), SLOW)
      .toHaveTextContent('Claude Code is connected. Ask it: “What needs me on the desk?”');
    desk.state.setup = { ...desk.state.setup, aiClientUsed: true };

    await expect.element(panelText(), SLOW).toHaveTextContent('2 things can still be added.');
    await expect.element(testId('next-steps')).toHaveTextContent('Repositories');
    await expect.element(link('Add repository')).toHaveAttribute('href', '/settings/projects/SHOP/repositories');
    await expect.element(link('Invite person')).toHaveAttribute('href', '/settings/people');
    await expect.element(testId('guide-client')).toHaveTextContent('Claude Code is connected.');
    expect(writes(desk)).toEqual([
      'POST /api/projects',
      'POST /api/projects/SHOP/error-sources',
      'POST /api/ingest/errors',
    ]);
    expect(desk.writes()[1]?.body).toMatchObject({
      key: 'shop-production',
      displayName: 'Online shop production',
      environment: 'production',
      kind: 'http',
    });
  });

  test('names the AI client when the desk notices it before the list of clients does', async () => {
    const desk = await openSettings('/today', connectedTo());
    await expect.poll(steps).toEqual(['done', 'done', 'now', 'later']);
    desk.arrive('shop-production');
    await expect.element(testId('guide-client'), SLOW).toHaveTextContent('Waiting for Claude Code.');

    desk.state.setup = { ...desk.state.setup, aiClientUsed: true };
    await expect.element(testId('guide-client'), SLOW).toHaveTextContent('Your AI client is connected.');
    desk.state.aiTokens = [signedIn('Claude Code')];

    await expect
      .element(testId('guide-client'), { timeout: 20_000 })
      .toHaveTextContent('Claude Code is connected. Ask it: “What needs me on the desk?”');
  });

  test('puts the first project in the place of the start project', async () => {
    const desk = await openSettings('/today', EMPTY);

    await nameTheShop();

    await expect.element(testId('offer-http')).toBeVisible();
    expect(desk.writes()[0]?.body).toMatchObject({ key: 'SHOP', replaceStart: true });
    expect(desk.state.projects.map((project) => project.key)).toEqual(['SHOP']);
  });

  test('gives the sentence of a new step to the keyboard, and keeps the place when the error arrives', async () => {
    const desk = await openSettings('/today', EMPTY);
    await nameTheShop();
    await expect.element(panelText().getByRole('heading', { level: 1 })).toHaveFocus();
    await testId('offer-http').click();
    await expect.element(panelText()).toHaveTextContent('The first error opens a ticket here.');
    await testId('issued-source-dismiss').click();
    await button('Name and environment').click();
    await testId('error-source-name').click();

    desk.arrive('shop-production');

    await expect.element(panelText(), SLOW).toHaveTextContent('Your first error is in.');
    await settled();
    expect(document.activeElement?.closest('[data-testid="panel"]')).toBeNull();
  });

  test('goes on at the next step for whoever comes back', async () => {
    await openSettings('/today', PROJECT_ONLY);

    await expect.poll(steps).toEqual(['done', 'now', 'later', 'later']);
    await expect.element(testId('offer-http')).toBeVisible();
  });

  test('says that the shown token is gone and new lines end it, on another browser', async () => {
    const tokens = [{ id: 't1', prefix: 'dsp_AbCd', createdAt: '2026-11-25T08:00:00.000Z', lastUsedAt: null }];
    const desk = await openSettings('/today', connectedTo({ ...HTTP_SOURCE, tokens }));

    await expect.poll(steps).toEqual(['done', 'done', 'now', 'later']);
    await expect.element(link('Online shop production')).toBeVisible();
    await expect
      .element(testId('first-error'))
      .toHaveTextContent('The token cannot be shown again. A new token ends it.');
    expect(token().query()).toBeNull();
    await newLines().click();

    await expect.element(token()).toBeVisible();
    await expect.element(testId('send-test-error')).toBeVisible();
    expect(desk.writes().map((write) => write.body)).toEqual([{ expiresAt: null, replaceUnused: true }]);
  });

  test('hands over to Today once the first error is there, with what is still to add', async () => {
    await page.viewport(390, 844);
    await openSettings('/today', AFTER_THE_FIRST);

    await expect.element(testId('next-steps')).toBeVisible();
    expect(testId('first-run').query()).toBeNull();
    await expect.element(link('Connect it')).toHaveAttribute('href', '/connect');
    await expect.element(link('Add repository')).toBeVisible();
    await expect.element(link('Invite person')).toBeVisible();
    await expect.element(testId('next-steps-close')).toBeVisible();
    await settled();
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
  });

  test('moves on while another admin does the steps', async () => {
    const desk = await openSettings('/today', EMPTY);
    await expect.poll(steps).toEqual(NOW);

    desk.state.projects = [SHOP];
    desk.state.setup = { ...desk.state.setup, project: { key: 'SHOP', name: 'Online shop' } };

    await expect.poll(steps, SLOW).toEqual(['done', 'now', 'later', 'later']);
    await expect.element(testId('offer-http'), { timeout: 5_000 }).toBeVisible();
    desk.state.sources = [sourceOf('shop-web', 'SHOP', 'otlp', { displayName: 'Shop web' })];
    desk.state.setup = { ...desk.state.setup, source: { project: 'SHOP', key: 'shop-web', kind: 'otlp' } };

    await expect.poll(steps, SLOW).toEqual(['done', 'done', 'now', 'later']);
    await expect.element(link('Shop web')).toBeVisible();
    desk.arrive('shop-web');

    await expect.element(panelText(), SLOW).toHaveTextContent('Your first error is in.');
  });

  test('takes the program another admin connected a moment before', async () => {
    const desk = await openSettings('/today', PROJECT_ONLY);
    await expect.element(testId('offer-http')).toBeVisible();
    desk.state.sources = [HTTP_SOURCE];
    desk.state.setup = { ...desk.state.setup, source: { project: 'SHOP', key: 'shop-production', kind: 'http' } };

    await testId('offer-http').click();

    await expect.poll(steps, SLOW).toEqual(['done', 'done', 'now', 'later']);
    await expect.element(newLines()).toBeVisible();
    expect(desk.state.sources.map((source) => source.key)).toEqual(['shop-production']);
  });

  test('keeps the program made here and its token when another admin connected one first', async () => {
    const desk = await openSettings('/today', PROJECT_ONLY);
    await testId('offer-http').click();
    await expect.element(token()).toBeVisible();
    const reads = () => desk.calls.filter((call) => call.path === '/api/setup').length;

    desk.state.sources = [...desk.state.sources, sourceOf('kiosk-app', 'KIOSK', 'collector')];
    desk.state.setup = { ...desk.state.setup, source: { project: 'KIOSK', key: 'kiosk-app', kind: 'collector' } };
    const before = reads();
    await expect.poll(reads, SLOW).toBeGreaterThan(before + 1);

    await expect.element(token()).toBeVisible();
    await expect.element(link('Online shop production')).toBeVisible();
  });

  test('leads to the sources where it does not know the kind of the one that is there', async () => {
    await openSettings('/today', connectedTo(sourceOf('shop-mail', 'SHOP', 'outbox')));

    await expect.element(link('error sources')).toHaveAttribute('href', '/settings/projects/SHOP/sources');
    await expect.poll(steps).toEqual(['done', 'done', 'now', 'later']);
  });

  test('holds a shown token like the page of the sources does', async () => {
    const desk = await openSettings('/today', PROJECT_ONLY);
    await testId('offer-http').click();
    await expect.element(token()).toBeVisible();

    await desk.go('/connect');

    const question = page.getByRole('alertdialog', { name: 'You never see this token again. Leave?' });
    await question.getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toContain('/today');
    await expect.element(token()).toBeVisible();
    await testId('issued-source-dismiss').click();
    await expect.element(testId('first-error')).toHaveTextContent('The token cannot be shown again.');
    await desk.go('/connect');

    await expect.element(testId('connect-page')).toBeVisible();
  });

  test('keeps a token on the page after the first error until it is stored', async () => {
    const desk = await openSettings('/today', PROJECT_ONLY);
    await testId('offer-http').click();
    await expect.element(token()).toBeVisible();

    desk.arrive('shop-production');

    await expect.element(panelText(), SLOW).toHaveTextContent('Your first error is in.');
    await expect.element(testId('first-error')).toHaveTextContent('Keep your token');
    await expect.element(token()).toBeVisible();
    expect(testId('send-test-error').query()).toBeNull();
    await testId('issued-source-dismiss').click();

    await expect.poll(() => testId('first-error').query()).toBeNull();
  });

  test('says that the desk cannot reach a store, why, and shows the address to correct', async () => {
    const desk = await openSettings('/today', EMPTY);
    const working = desk.state.scan;
    desk.state.scan = {
      sources: working.sources.map((stream) => ({
        ...stream,
        status: 'error',
        read: 0,
        accepted: 0,
        error: 'victoria_connection_refused',
      })),
    };
    const result = testId('error-source-test-result');
    await nameTheShop();
    await testId('offer-victoria').click();
    await testId('error-source-setting-logsUrl').fill('http://wrong-host:9428');
    await expect.element(testId('error-source-save')).toHaveTextContent('Test connection');
    await testId('error-source-save').click();

    await expect.element(result).toHaveTextContent('Logs: connection refused.');
    await expect.element(panelText()).toHaveTextContent('The desk cannot reach it.');
    await expect.poll(steps).toEqual(['done', 'failing', 'later', 'later']);
    await expect.element(testId('guide-step-2')).toHaveTextContent('!Connect a program, does not work');
    await expect
      .element(testId('error-source-setting-logsUrl'))
      .toHaveAccessibleDescription('Nothing accepts connections at this address.');
    await expect.element(testId('error-source-setting-logsUrl')).toHaveValue('http://wrong-host:9428');
    expect(testId('guide-naming').query()).toBeNull();

    desk.state.scan = working;
    await testId('error-source-setting-logsUrl').fill('http://victoria-logs:9428');
    await testId('setup-test').click();

    await expect.element(result).toHaveTextContent('Logs: 7 errors read.');
    await expect.element(panelText()).toHaveTextContent('The first error opens a ticket here.');
    await expect.poll(steps).toEqual(['done', 'done', 'now', 'later']);
    await expect.element(testId('first-error')).toHaveTextContent('Waiting for the first error.');
    expect(writes(desk)).toEqual([
      'POST /api/projects',
      'POST /api/projects/SHOP/error-sources',
      'POST /api/projects/SHOP/error-sources/shop-production/scan-now',
      'PATCH /api/projects/SHOP/error-sources/shop-production',
      'POST /api/projects/SHOP/error-sources/shop-production/scan-now',
    ]);
  });

  test('reads a store again without a change once it is back', async () => {
    const desk = await openSettings('/today', EMPTY);
    const working = desk.state.scan;
    desk.state.scan = {
      sources: working.sources.map((stream) => ({
        ...stream,
        status: 'error',
        read: 0,
        accepted: 0,
        error: 'victoria_timeout',
      })),
    };
    await nameTheShop();
    await testId('offer-victoria').click();
    await testId('error-source-setting-logsUrl').fill('http://victoria-logs:9428');
    await testId('error-source-save').click();
    await expect.element(panelText()).toHaveTextContent('The desk cannot reach it.');

    desk.state.scan = working;
    await testId('setup-test').click();

    await expect.element(testId('error-source-test-result')).toHaveTextContent('Logs: 7 errors read.');
    await expect.element(panelText()).toHaveTextContent('The first error opens a ticket here.');
    expect(writes(desk).filter((write) => write.startsWith('PATCH'))).toEqual([]);
    expect(writes(desk).filter((write) => write.endsWith('/scan-now'))).toHaveLength(2);
  });

  test('says why a store could not be read without a second Try again beside the button', async () => {
    const desk = await openSettings('/today', EMPTY);
    await nameTheShop();
    await testId('offer-victoria').click();
    await testId('error-source-setting-logsUrl').fill('http://victoria-logs:9428');
    desk.override('POST /api/projects/SHOP/error-sources/shop-production/scan-now', 500, { error: 'internal' });
    await testId('error-source-save').click();

    const result = testId('error-source-test-result');
    await expect.element(result).toHaveTextContent('The desk made a mistake.');
    await expect.element(testId('setup-test')).toHaveTextContent('Try again');
    await expect.element(result).not.toHaveTextContent('Try again');
  });

  test('connects OpenTelemetry at the choice, with its variables', async () => {
    const desk = await openSettings('/today', PROJECT_ONLY);

    await testId('offer-otlp').click();

    await expect.element(testId('issued-source-otlp')).toBeVisible();
    await expect.element(testId('first-error')).toHaveTextContent('Set 3 variables in your program');
    expect(desk.writes()[0]?.body).toMatchObject({ kind: 'otlp', key: 'shop-production' });
  });

  test('connects a collector with its token, its file and its command', async () => {
    const desk = await openSettings('/today', PROJECT_ONLY);

    await testId('offer-collector').click();

    await expect.element(testId('first-error')).toHaveTextContent('Start the collector');
    await expect.element(token()).toBeVisible();
    await expect.element(testId('collector-env')).toHaveTextContent("DESK_ERROR_SOURCE='shop-production'");
    await expect.element(testId('collector-start')).toBeVisible();
    await expect.element(testId('first-error')).toHaveTextContent('Waiting for the first error.');
    expect(testId('send-test-error').query()).toBeNull();
    expect(desk.writes()[0]?.body).toMatchObject({
      kind: 'collector',
      settings: { environmentTag: 'production', payload: 'redacted' },
    });
  });

  test('says that a switched-off program takes nothing, and switches it on', async () => {
    const desk = await openSettings('/today', connectedTo({ ...HTTP_SOURCE, enabled: false, health: 'off' }));

    await expect.element(testId('first-error')).toHaveTextContent('Switched off. It takes no errors.');
    await expect.element(panelText()).toHaveTextContent('Nothing comes in from it now.');
    await expect.element(testId('first-error')).not.toHaveTextContent('Waiting for the first error.');
    await button('Switch on').click();

    await barSays('Online shop production is on again.');
    await expect.element(testId('first-error')).toHaveTextContent('Waiting for the first error.');
    expect(desk.writes()[0]?.body).toEqual({ revision: 1, enabled: true });
  });

  test('says that nothing can send without a token, and gives new lines', async () => {
    await openSettings('/today', connectedTo({ ...HTTP_SOURCE, health: 'no_token', tokens: [] }));

    await expect.element(testId('first-error')).toHaveTextContent('Nothing can send to it yet.');
    await expect.element(panelText()).toHaveTextContent('Nothing comes in from it now.');
    await newLines().click();

    await expect.element(token()).toBeVisible();
    await expect.element(panelText()).toHaveTextContent('The first error opens a ticket here.');
    await expect.element(testId('first-error')).not.toHaveTextContent('Nothing can send to it');
  });

  test.each([
    { at: PROJECT_ONLY, press: () => testId('offer-otlp').click(), request: 'POST /api/projects/SHOP/error-sources' },
    {
      at: connectedTo({ ...HTTP_SOURCE, health: 'no_token' as const, tokens: [] }),
      press: () => newLines().click(),
      request: 'POST /api/projects/SHOP/error-sources/shop-production/tokens',
    },
  ])('asks before the reader leaves while its token is made ($request)', async ({ at, press, request }) => {
    const desk = await openSettings('/today', at);
    const release = desk.hold(request);
    await press();

    await link('Board').click();

    const question = page.getByRole('alertdialog', { name: 'You never see this token again. Leave?' });
    await expect.element(question).toBeVisible();
    await question.getByRole('button', { name: 'Stay', exact: true }).click();
    release();
    await expect.element(token()).toBeVisible();
    expect(desk.path()).toBe('/today');
  });

  test('takes a new name and environment below', async () => {
    const desk = await openSettings('/today', connectedTo());

    await button('Name and environment').click();
    await testId('error-source-name').fill('Web shop');
    await testId('error-source-environment').fill('live');
    await button('Save').click();

    await barSays('Name and environment saved.');
    await expect.element(link('Web shop')).toBeVisible();
    expect(desk.writes()[0]?.body).toEqual({ revision: 1, displayName: 'Web shop', environment: 'live' });
  });

  test('connects Claude Desktop with a token that is shown once', async () => {
    const desk = await openSettings('/today', PROJECT_ONLY);
    await testId('offer-http').click();
    desk.arrive('shop-production');
    await testId('issued-source-dismiss').click();

    await page.getByRole('radio', { name: 'Claude Desktop' }).click();
    await expect.element(testId('guide-client')).not.toHaveTextContent('Waiting for');
    await testId('token-make').click();

    await expect.element(testId('token-shown')).toHaveTextContent('This token is shown only now.');
    await expect.element(testId('guide-client')).toHaveTextContent('Waiting for Claude Desktop.');
    desk.state.setup = { ...desk.state.setup, aiClientUsed: true };
    await expect.element(testId('guide-client'), SLOW).toHaveTextContent('Your AI client is connected.');
  });

  test('is put away for good after asking, for every admin', async () => {
    const desk = await openSettings('/today', PROJECT_ONLY);
    await expect.poll(() => document.title).toBe('A new desk · Acme Desk');
    await testId('offer-http').click();
    await expect.element(token()).toBeVisible();

    await askClose();
    const question = page.getByRole('alertdialog');
    await expect.element(question).toHaveTextContent('Close this for every admin? You never see this token again.');
    await question.getByRole('button', { name: 'Keep it' }).click();
    await expect.element(token()).toBeVisible();
    expect(desk.state.setup.closed).toBe(false);
    await testId('issued-source-dismiss').click();
    await askClose();
    await expect.element(question).toHaveTextContent('Close this for every admin?');
    await expect.element(question).not.toHaveTextContent('token');
    await barButton('Close it').click();

    await barSays('First steps closed for every admin.');
    await expect.element(testId('today-empty')).toBeVisible();
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
    await expect.poll(() => document.title).toBe('Today · Acme Desk');
    expect(desk.state.setup.closed).toBe(true);
    await desk.go('/connect');
    await expect.element(testId('connect-page')).toBeVisible();
    await desk.go('/today');
    await expect.element(testId('today-empty')).toBeVisible();
    expect(testId('first-run').query()).toBeNull();
  });

  test('leaves the focus on the headline when what is still to add is closed', async () => {
    await openSettings('/today', AFTER_THE_FIRST);
    await expect.element(testId('next-steps-close')).toBeVisible();

    testId('next-steps-close').element().focus();
    await userEvent.keyboard('{Enter}');
    await barButton('Close it').element().focus();
    await userEvent.keyboard('{Enter}');

    await barSays('First steps closed for every admin.');
    await expect.poll(() => testId('next-steps').query()).toBeNull();
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  test('says when it could not be put away, and tries again', async () => {
    const desk = await openSettings('/today', EMPTY);
    desk.down('PUT /api/setup/closed');

    await askClose();
    await barButton('Close it').click();

    await barSays('Not closed. The desk does not answer.');
    desk.restore('PUT /api/setup/closed');
    await barButton('Try again').click();
    await expect.element(testId('today-empty')).toBeVisible();
  });

  test('stands on no desk that already has tickets but no program, which is still to add', async () => {
    const desk = await openSettings('/today', {
      ...EMPTY,
      setup: { ...NOTHING_SET_UP, have: { ...NOTHING_SET_UP.have, tickets: true } },
    });

    await expect.poll(() => desk.calls.some((call) => call.path === '/api/setup')).toBe(true);
    await expect.element(testId('today-empty')).toBeVisible();
    await settled();
    expect(testId('first-run').query()).toBeNull();
    await expect.element(testId('next-steps').getByRole('listitem').first()).toHaveTextContent('Connect a program');
  });

  test.each([
    {
      what: 'no project was made',
      at: EMPTY,
      fill: async () => {
        await testId('project-name-input').fill('Online shop');
        await testId('project-key').fill('SHOP');
      },
      send: () => testId('project-save').click(),
      request: 'POST /api/projects',
      refusal: { error: 'key_taken' },
      says: 'Project not saved on Today.',
    },
    {
      what: 'no source was added',
      at: PROJECT_ONLY,
      fill: async () => {
        await testId('offer-victoria').click();
        await testId('error-source-setting-logsUrl').fill('http://victoria-logs:9428');
      },
      send: () => testId('error-source-save').click(),
      request: 'POST /api/projects/SHOP/error-sources',
      refusal: { error: 'error_source_key_taken' },
      says: 'Error source not saved on Today.',
    },
  ])('says in the bar that $what, when the desk refuses after the reader left', async (made) => {
    const desk = await openSettings('/today', made.at);
    await made.fill();
    const release = desk.hold(made.request);
    await made.send();
    await link('Board').click();
    await barButton('Leave').click();
    await expect.poll(desk.path).toBe('/board');
    await expect.poll(() => testId('first-run').query()).toBeNull();
    desk.override(made.request, 409, made.refusal);

    release();

    await barSays(made.says);
  });

  test('asks before leaving with a half-typed project', async () => {
    const desk = await openSettings('/today', EMPTY);
    await testId('project-name-input').fill('Half');

    await desk.go('/connect');

    const question = page.getByRole('alertdialog', { name: 'Leave without saving?' });
    await question.getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toContain('/today');
    await expect.element(testId('project-name-input')).toHaveValue('Half');
  });

  test('has no finding on a store that fails, a collector and what is still to add on a phone', async () => {
    await page.viewport(390, 844);
    const failing = sourceOf('shop-production', 'SHOP', 'victoria', {
      displayName: 'Online shop production',
      settings: { logsUrl: 'http://wrong-host:9428', environmentTag: 'production' },
      health: 'failing',
      problem: { code: 'victoria_name_not_found', stream: 'logs', since: '2026-11-25T08:00:00.000Z' },
    });
    const desk = await openSettings('/today', connectedTo(failing));
    desk.state.scan = {
      sources: desk.state.scan.sources.map((stream) => ({
        ...stream,
        status: 'error',
        read: 0,
        accepted: 0,
        error: 'victoria_name_not_found',
      })),
    };
    await expect.element(testId('guide-address')).toBeVisible();
    await expect.element(testId('error-source-test-result')).toHaveTextContent('Logs: name not found.');
    await settled();
    await expect.poll(sideways).toEqual([]);
    await inBothModes();

    desk.state.sources = [sourceOf('shop-production', 'SHOP', 'collector', { displayName: 'Online shop production' })];
    desk.state.setup = { ...desk.state.setup, source: { project: 'SHOP', key: 'shop-production', kind: 'collector' } };
    await expect.element(newLines(), SLOW).toBeVisible();
    await newLines().click();
    await expect.element(testId('collector-env')).toBeVisible();
    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();

    desk.arrive('shop-production');
    await expect.element(testId('next-steps'), SLOW).toBeVisible();
    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
  });

  test.each([320, 390, 1440])('has no finding and no sideways scroll at %d pixels', async (width) => {
    await page.viewport(width, 900);
    const desk = await openSettings('/today', EMPTY);
    await testId('project-name-input').fill('Online shop');
    await button('Privacy: Standard').click();
    await settled();
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
    await testId('project-key').fill('SHOP');
    await testId('project-save').click();
    await expect.element(testId('offer-http')).toBeVisible();
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
    await testId('offer-http').click();
    await expect.element(testId('issued-source-curl')).toBeVisible();
    await button('Name and environment').click();

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
    desk.arrive('shop-production');
    await expect.element(testId('guide-client'), SLOW).toHaveTextContent('Waiting for Claude Code.');

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
  });
});

describe('everybody else', () => {
  const member: Partial<SettingsState> = {
    ...EMPTY,
    role: 'member',
    setup: { ...NOTHING_SET_UP, admins: ['Farah Khan'] },
  };

  test('reads that nothing reports yet and whom to ask, and can file a ticket and connect a client', async () => {
    const desk = await openSettings('/today', member);

    await expect
      .element(panelText())
      .toHaveTextContent('Nothing reports to this desk yet.Farah can connect a program.');
    await expect
      .element(testId('nothing-connected'))
      .toHaveTextContent('You can file tickets already. Your AI client can connect, too.');
    await expect.element(testId('nothing-connected').getByRole('button', { name: 'New ticket' })).toBeVisible();
    await expect.element(link('Connect your AI client')).toHaveAttribute('href', '/connect');
    expect(testId('first-run').query()).toBeNull();
    await testId('nothing-connected').getByRole('button', { name: 'New ticket' }).click();

    await expect.element(page.getByRole('dialog')).toBeVisible();
    expect(desk.writes()).toEqual([]);
  });

  test('sees Today once a program is connected', async () => {
    const desk = await openSettings('/today', member);
    await expect.element(testId('nothing-connected')).toBeVisible();

    desk.state.sources = [HTTP_SOURCE];
    desk.state.setup = { ...desk.state.setup, source: { project: 'SHOP', key: 'shop-production', kind: 'http' } };

    await expect.element(testId('today-empty'), { timeout: 20_000 }).toBeVisible();
    expect(testId('nothing-connected').query()).toBeNull();
  });

  test('sees Today where an admin put the guide away', async () => {
    await openSettings('/today', { ...member, setup: { ...NOTHING_SET_UP, admins: ['Farah Khan'], closed: true } });

    await expect.element(testId('today-empty')).toBeVisible();
    expect(testId('nothing-connected').query()).toBeNull();
  });

  test.each([390, 1440])('has no finding and no sideways scroll at %d pixels', async (width) => {
    await page.viewport(width, 900);
    await openSettings('/today', member);
    await expect.element(testId('nothing-connected')).toBeVisible();

    await settled();
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
  });
});

describe('the kinds the guide offers', () => {
  test('are the ones the server says, whatever they are called', async () => {
    await openSettings('/today', {
      ...PROJECT_ONLY,
      kinds: KINDS.filter((kind) => kind.kind !== 'collector'),
    });

    await expect.element(testId('offer-http')).toBeVisible();
    expect(testId('offer-collector').query()).toBeNull();
  });
});

describe('“Ignore errors like this” on a ticket', () => {
  test('opens the rules of the project with the fields filled in', async () => {
    const desk = await openSettings('/tickets/SHOP-7');

    await testId('ticket-menu').click();
    await page.getByRole('menuitem', { name: 'Ignore errors like this' }).click();

    await expect.poll(desk.path).toBe('/settings/projects/SHOP/ignored?ticket=SHOP-7');
    await expect.element(testId('ignore-suggestion')).toHaveTextContent('Filled in from SHOP-7.');
    await expect.element(testId('ignore-rule-pattern-input')).toHaveValue('connection reset by peer');
    await expect.element(testId('ignore-rule-reason')).toHaveFocus();
    await page.getByRole('button', { name: 'message, change the part that is compared' }).click();
    await page.getByRole('menuitemradio', { name: 'operation' }).click();
    await expect.element(testId('ignore-rule-pattern-input')).toHaveValue('cart.save');
    await testId('ignore-rule-reason').fill('Known noise');
    await expect.element(testId('ignore-rule-preview')).toHaveTextContent('Would have dropped 128 of 1,628 errors.');
    expect(desk.state.rules).toEqual([]);
    await testId('ignore-rule-submit').click();

    await expect.element(testId('ignore-rule-pattern')).toHaveTextContent('cart.save');
    expect(desk.state.rules).toMatchObject([{ field: 'operation', pattern: 'cart.save', reason: 'Known noise' }]);
  });

  test('is not offered to a member', async () => {
    await openSettings('/tickets/SHOP-7', { role: 'member' });

    await testId('ticket-menu').click();
    await page.getByRole('menuitem', { name: 'Link to a ticket', exact: true }).click();

    await expect.element(page.getByRole('menuitem', { name: 'Same failure as…', exact: true })).toBeVisible();
    expect(testId('ignore-errors-like-this').query()).toBeNull();
  });

  test('is not offered on a ticket a person filed', async () => {
    await openPages('/tickets/DESK-2', { tickets: [ticketOf(2, 'backlog', 'Write the notes', { source: 'desk' })] });

    await testId('ticket-menu').click();

    await expect.element(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible();
    expect(testId('ignore-errors-like-this').query()).toBeNull();
  });
});

describe('Try again in the first run', () => {
  const tryAgain = (id: string, restore: () => void) => {
    const again = testId(id).getByRole('button', { name: 'Try again' }).element();
    again.focus();
    restore();
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  };

  test('hands the focus to the headline when the sources of the guide could not be read', async () => {
    const desk = await openSettings('/connect', PROJECT_ONLY);
    await expect.element(testId('connect-page')).toBeVisible();
    desk.override('GET /api/projects/SHOP/error-sources', 500, { error: 'internal' });
    await desk.go('/today');
    await expect.element(testId('guide-sources-error')).toBeVisible();

    tryAgain('guide-sources-error', () => desk.restore('GET /api/projects/SHOP/error-sources'));

    await expect.element(testId('guide-program')).toBeVisible();
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  test('hands the focus to the heading of the AI client when its tokens could not be read', async () => {
    const desk = await openSettings('/today', connectedTo());
    await expect.element(testId('first-error')).toBeVisible();
    desk.override('GET /api/tokens', 500, { error: 'internal' });
    desk.arrive(HTTP_SOURCE.key);
    await expect.element(testId('guide-client-error'), SLOW).toBeVisible();

    tryAgain('guide-client-error', () => desk.restore('GET /api/tokens'));

    await expect.poll(() => testId('guide-client-error').query()).toBeNull();
    await expect.element(testId('guide-client').getByRole('heading')).toHaveFocus();
  });

  test('hands the focus to the heading of the step when the store is read once more', async () => {
    const desk = await openSettings('/today', EMPTY);
    await nameTheShop();
    await testId('offer-victoria').click();
    await testId('error-source-setting-logsUrl').fill('http://victoria-logs:9428');
    const scan = 'POST /api/projects/SHOP/error-sources/shop-production/scan-now';
    desk.override(scan, 500, { error: 'internal' });
    await testId('error-source-save').click();
    await expect.element(testId('setup-test')).toHaveTextContent('Try again');
    testId('setup-test').element().focus();

    await userEvent.keyboard('{Enter}');

    await expect.poll(() => desk.writes().filter((call) => call.path.endsWith('/scan-now'))).toHaveLength(2);
    await expect.element(testId('first-error').getByRole('heading')).toHaveFocus();
  });
});
