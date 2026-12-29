import type { ListedErrorSource, SourceKindView } from '@web/api.ts';
import { Temporal } from 'temporal-polyfill';
import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { environmentOf, KINDS, openSettings, type SettingsState, SHOP, sourceOf } from './settings-desk.tsx';
import { barSays, standsOn } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const panel = () => testId('panel-text');
const button = (name: string) => page.getByRole('button', { name, exact: true });
const link = (name: string) => page.getByRole('link', { name, exact: true });
const question = () => page.getByRole('alertdialog');

const LIST = '/settings/projects/SHOP/sources';
const sourceAt = (key: string) => `${LIST}?source=${key}`;

const minutesAgo = (minutes: number) => Temporal.Now.instant().subtract({ minutes }).toString();
const hoursAgo = (hours: number) => minutesAgo(hours * 60);
const inDays = (days: number) =>
  Temporal.Now.instant()
    .add({ hours: days * 24 - 1 })
    .toString();

const WEB = sourceOf('shop-web', 'SHOP', 'http', {
  displayName: 'Shop web',
  health: 'healthy',
  lastErrorAt: minutesAgo(2),
});
const LOGS = sourceOf('shop-logs', 'SHOP', 'victoria', {
  displayName: 'Shop logs',
  health: 'healthy',
  lastErrorAt: minutesAgo(9),
  settings: { environmentTag: 'production', logsUrl: 'http://victoria-logs:9428' },
});
const FLOOR = sourceOf('shop-floor', 'SHOP', 'collector', {
  displayName: 'Shop floor',
  health: 'healthy',
  lastErrorAt: minutesAgo(4),
  settings: { environmentTag: 'production', payload: 'redacted' },
});

const token = (id: string, prefix: string, fields: Partial<NonNullable<ListedErrorSource['tokens']>[number]> = {}) => ({
  id,
  prefix,
  createdAt: hoursAgo(48),
  expiresAt: null,
  lastUsedAt: minutesAgo(3),
  ...fields,
});

async function openList(overrides: Partial<SettingsState> = {}) {
  const desk = await openSettings(LIST, overrides);
  await expect.element(testId('error-sources-editor')).toBeVisible();
  return desk;
}

async function openSource(key: string, sources: ListedErrorSource[], overrides: Partial<SettingsState> = {}) {
  const desk = await openSettings(sourceAt(key), { sources, ...overrides });
  await expect.element(testId('source-page')).toBeVisible();
  return desk;
}

const rows = () =>
  Array.from(document.querySelectorAll('[data-testid="error-source-row"]'), (row) => {
    const health = row.querySelector('[data-testid="error-source-row-health"]')?.textContent?.trim() ?? '';
    return `${row.getAttribute('data-key') ?? ''} | ${health}`;
  });

const tokens = () =>
  Array.from(document.querySelectorAll('[data-testid="source-token-text"]'), (row) => row.textContent ?? '');

const field = (name: string) => testId(`error-source-${name}`);
const setting = (name: string) => testId(`error-source-setting-${name}`);
const panelText = () => document.querySelector('[data-testid="panel-text"]')?.textContent ?? '';

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('the list of error sources', () => {
  test('shows each source by name, kind and environment, with 1 sentence, and leads to its page', async () => {
    const desk = await openList({ sources: [WEB, LOGS, FLOOR] });

    await expect
      .poll(rows)
      .toEqual(
        [
          'shop-floor | Last error 4 min ago.',
          'shop-logs | Last error 9 min ago.',
          'shop-web | Last error 2 min ago.',
        ].sort((a, b) => a.localeCompare(b)),
      );
    const row = testId('error-source-row').filter({ hasText: 'Shop web' });
    await expect.element(row.getByTestId('error-source-row-kind')).toHaveTextContent('HTTP request');
    await expect.element(row.getByTestId('error-source-row-environment')).toHaveTextContent('production');
    expect(row.element().textContent).not.toContain('shop-web');
    await expect.element(panel()).toHaveTextContent('3 error sources. All work.');

    await link('Shop web').click();

    await expect.poll(desk.path).toBe(sourceAt('shop-web'));
    await expect.element(testId('source-page')).toHaveTextContent('HTTP request, key shop-web');
    await expect.element(page.getByRole('heading', { level: 1, name: 'Shop web works.' })).toHaveFocus();
    await expect.poll(() => document.title).toContain('Shop web · Error sources · Online shop');

    await link('Error sources').last().click();
    await expect.poll(desk.path).toBe(LIST);
  });

  test('says every state in a sentence, with the one button that helps', async () => {
    const problem = { code: 'victoria_connection_refused', stream: 'logs', since: hoursAgo(2) };
    const sources = [
      { ...LOGS, key: 'a-failing', displayName: 'A', health: 'failing' as const, problem },
      { ...LOGS, key: 'b-never', displayName: 'B', health: 'waiting' as const, problem, lastErrorAt: null },
      {
        ...FLOOR,
        key: 'c-silent',
        displayName: 'C',
        health: 'failing' as const,
        problem: { code: 'collector_silent', stream: null, since: hoursAgo(3) },
      },
      { ...WEB, key: 'd-limited', displayName: 'D', health: 'limited' as const },
      { ...LOGS, key: 'e-unknown', displayName: 'E', health: 'unknown' as const },
      sourceOf('f-mute', 'SHOP', 'http', { displayName: 'F', health: 'no_token' }),
      sourceOf('g-ended', 'SHOP', 'http', {
        displayName: 'G',
        health: 'no_token',
        lastErrorAt: hoursAgo(30),
        tokens: [token('t1', 'dsp_OLD1', { expiresAt: hoursAgo(1) })],
      }),
      sourceOf('h-new', 'SHOP', 'otlp', { displayName: 'H' }),
      sourceOf('i-off', 'SHOP', 'http', { displayName: 'I', enabled: false, health: 'off' }),
      sourceOf('j-broken', 'SHOP', 'victoria', {
        displayName: 'J',
        health: 'broken',
        issues: [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }],
      }),
    ];

    await openList({ sources });

    await expect
      .poll(rows)
      .toEqual([
        'a-failing | Not read for 2 h: connection refused.',
        'b-never | Never read: connection refused.',
        'c-silent | Silent for 3 h.',
        'd-limited | 60 new tickets in 1 hour. New kinds of error are refused.',
        'e-unknown | Nobody can tell. Whoever runs this desk switched reading off.',
        'f-mute | Nothing can send to it yet.',
        'g-ended | Nothing can send to it. Its token has ended.',
        'h-new | No error yet.',
        'i-off | Switched off. It takes no errors.',
        'j-broken | Nothing is read. Its VictoriaLogs address does not fit.',
      ]);
    for (const name of ['Read now A', 'Read now B', 'Make token F', 'Make token G', 'Switch on I']) {
      await expect.element(button(name)).toBeVisible();
    }
    await expect.element(link('Correct it J')).toHaveAttribute('href', sourceAt('j-broken'));
    await expect.element(link('Edit C')).toBeVisible();
    await expect.element(panel()).toHaveTextContent('D opened 60 tickets in 1 hour.');
    await expect.element(link('An ignore rule')).toHaveAttribute('href', '/settings/projects/SHOP/ignored');
  });

  test.each([
    {
      name: 'what does not work, and why',
      sources: [
        WEB,
        {
          ...LOGS,
          health: 'failing' as const,
          problem: { code: 'victoria_network_error', stream: 'logs', since: hoursAgo(2) },
        },
      ],
      said: '2 error sources. 1 does not work.',
      warned: 'Shop logs could not be read for 2 h.',
    },
    {
      name: 'a setting that does not fit',
      sources: [{ ...LOGS, health: 'broken' as const, issues: [{ path: ['settings', 'logsUrl'], code: 'x' }] }],
      said: '1 error source. It does not work.',
      warned: 'Shop logs has a setting that does not fit.',
    },
    {
      name: 'that reading is switched off',
      sources: [{ ...LOGS, health: 'unknown' as const }],
      said: '1 error source. It is not read now.',
      warned: 'This desk reads no stores now.',
    },
    {
      name: 'the token that ends soon',
      sources: [{ ...WEB, tokens: [token('t1', 'dsp_AB12', { expiresAt: inDays(5) })] }],
      said: '1 error source. It works.',
      warned: 'The token of Shop web ends in 5 days.',
    },
  ])('the panel says $name', async ({ sources, said, warned }) => {
    await openList({ sources });

    await expect.element(panel()).toHaveTextContent(said);
    await expect.element(testId('settings-warning')).toHaveTextContent(warned);
  });

  test('warns of the end of a token in its row, and says that a web page uses it', async () => {
    const open = {
      ...WEB,
      settings: { origins: ['https://shop.example.com'] },
      tokens: [token('t1', 'dsp_AB12', { expiresAt: inDays(5) })],
    };
    await openList({ sources: [open] });

    await expect.element(testId('error-source-row-ending')).toHaveTextContent('Its token ends in 5 days.');
    await expect.element(testId('error-source-row')).toHaveTextContent('public token');
  });

  test('says what a source drops, and that fixes are not followed where no environment has its name', async () => {
    const dropping = { ...WEB, ignored: { count: 12, lastAt: minutesAgo(1), reason: 'ignore_rule' as const } };
    const quiet = {
      ...LOGS,
      lastErrorAt: null,
      ignored: { count: 1, lastAt: minutesAgo(1), reason: 'level' as const },
    };
    const desk = await openList({
      sources: [dropping, quiet],
      environments: { SHOP: { revision: 1, environments: [environmentOf('SHOP', 'staging', 0)] } },
    });

    await expect
      .poll(rows)
      .toEqual([
        'shop-logs | It works. No error yet. 1 report had a level below error.',
        'shop-web | Last error 2 min ago. A rule dropped 12 reports.',
      ]);
    await expect.element(testId('error-source-rules')).toHaveAttribute('href', '/settings/projects/SHOP/ignored');
    await expect
      .element(testId('error-source-row-unfollowed').first())
      .toHaveTextContent('No environment is called production. Fixes are not followed there. Environments');
    await testId('error-source-row-unfollowed')
      .first()
      .getByRole('link', { name: 'Environments', exact: true })
      .click();
    await expect.poll(desk.path).toBe('/settings/projects/SHOP/environments');
  });

  test('switches a source on at once, with Undo', async () => {
    const off = { ...WEB, enabled: false, health: 'off' as const };
    const desk = await openList({ sources: [off] });

    await button('Switch on Shop web').click();

    await barSays('Shop web is on again.');
    await expect.poll(() => desk.state.sources[0]?.enabled).toBe(true);
    await button('Undo').click();
    await barSays('Undone.');
    expect(desk.state.sources[0]?.enabled).toBe(false);
    expect(desk.writes().map((write) => write.body)).toEqual([
      { revision: 1, enabled: true },
      { revision: 2, enabled: false },
    ]);
  });

  test('reads a failing store at once and says what it answered', async () => {
    const problem = { code: 'victoria_connection_refused', stream: 'logs', since: hoursAgo(2) };
    const desk = await openList({ sources: [{ ...LOGS, health: 'failing', problem }] });
    const [stream] = desk.state.scan.sources;
    if (stream === undefined) throw new Error('the fake desk reads no stream');
    desk.state.scan = { sources: [{ ...stream, status: 'error', read: 0, accepted: 0, error: problem.code }] };

    await button('Read now Shop logs').click();

    await expect.element(question()).toHaveTextContent('Shop logs: connection refused.');
    desk.state.scan = { sources: [{ ...stream, status: 'ok', error: null }] };
    await button('Read now Shop logs').click();
    await barSays('Shop logs works again.');
  });

  test('makes a token for a source that has none, and shows it on its page', async () => {
    const mute = sourceOf('shop-web', 'SHOP', 'http', { displayName: 'Shop web', health: 'no_token' });
    const desk = await openList({ sources: [mute] });

    await button('Make token Shop web').click();

    await expect.poll(desk.path).toBe(sourceAt('shop-web'));
    await expect.element(testId('issued-source-token-value')).toHaveTextContent('dsp_secret-shop-web-1');
  });
});

describe('a token whose answer is on its way', () => {
  const mute = sourceOf('shop-web', 'SHOP', 'http', { displayName: 'Shop web', health: 'no_token' });
  const TOKENS = 'POST /api/projects/SHOP/error-sources/shop-web/tokens';
  const asks = () => expect.element(question()).toHaveTextContent('You never see this token again. Leave?');
  const made = (desk: Awaited<ReturnType<typeof openList>>) => desk.writes().length;

  test('asks before the reader leaves the page of its source, and shows it to whoever stays', async () => {
    const desk = await openSource('shop-web', [mute]);
    const release = desk.hold(TOKENS);
    await testId('source-token-new').click();
    await page.getByRole('menuitem', { name: 'Until you revoke it' }).click();
    await expect.poll(() => made(desk)).toBe(1);

    await link('Error sources').last().click();
    await asks();
    await button('Stay').click();
    release();

    await expect.element(testId('issued-source-token-value')).toBeVisible();
  });

  test('asks before the reader leaves the list, and takes nobody back who left', async () => {
    const desk = await openList({ sources: [mute] });
    const release = desk.hold(TOKENS);
    await button('Make token Shop web').click();
    await expect.poll(() => made(desk)).toBe(1);
    await link('Repositories').click();
    await asks();
    await button('Leave').click();
    await standsOn('Repositories');

    release();

    await expect.poll(() => desk.state.sources[0]?.tokens?.length ?? 0).toBe(1);
    await new Promise((later) => setTimeout(later, 300));
    expect(desk.path()).toBe('/settings/projects/SHOP/repositories');
  });

  test('asks before the reader leaves a source that is being made', async () => {
    const desk = await openList({ sources: [WEB] });
    await testId('error-sources-add').click();
    await testId('offer-otlp').click();
    const release = desk.hold('POST /api/projects/SHOP/error-sources');
    await testId('error-source-save').click();

    await link('Error sources').last().click();
    await asks();
    await button('Leave').click();
    await expect.element(testId('error-sources-add')).toBeVisible();
    release();

    await expect.poll(() => desk.state.sources.length).toBe(2);
    await new Promise((later) => setTimeout(later, 300));
    expect(desk.path()).toBe(LIST);
  });
});

describe('a new error source that is refused after the reader left', () => {
  test('is said in the bar with the page it was added on', async () => {
    const desk = await openList({ sources: [WEB] });
    await testId('error-sources-add').click();
    await testId('offer-otlp').click();
    const release = desk.hold('POST /api/projects/SHOP/error-sources');
    await testId('error-source-save').click();
    await link('Error sources').last().click();
    await button('Leave').click();
    await expect.element(testId('error-sources-add')).toBeVisible();
    desk.override('POST /api/projects/SHOP/error-sources', 409, { error: 'error_source_key_taken' });

    release();

    await barSays('Error source not saved on Error sources.');
  });
});

describe('a new error source', () => {
  test('starts from what the person has, when the project has no source', async () => {
    const desk = await openList({ sources: [] });

    await expect.element(panel()).toHaveTextContent('No error reaches Online shop yet.');
    await expect.element(page.getByRole('heading', { level: 2, name: 'What do you have?' })).toBeVisible();
    const offers = () =>
      Array.from(document.querySelectorAll('[data-testid^="offer-"]'), (offer) => offer.textContent ?? '');
    await expect
      .poll(offers)
      .toEqual([
        'My program can send an HTTP requestYou get a token and a line to paste. No library needed.',
        'My program uses OpenTelemetryYou get a token and 3 variables to set.',
        'I have VictoriaLogs or VictoriaTracesThe desk reads them every minute.',
        'A collector runs next to my logsFor logs that the desk cannot reach.',
      ]);
    expect(desk.path()).toBe(LIST);
  });

  test('is added from the list, and can be left again', async () => {
    const desk = await openList({ sources: [WEB] });

    await testId('error-sources-add').click();

    await expect.poll(desk.path).toBe(`${LIST}?add`);
    await expect.element(panel()).toHaveTextContent('What do you have?');
    await testId('offer-otlp').click();
    await expect.poll(desk.path).toBe(`${LIST}?add=otlp`);
    await expect
      .element(panel())
      .toHaveTextContent('Online shop gets an error source.Next: its token and 3 variables.');
    await link('What do you have?').click();
    await link('Error sources').last().click();
    await expect.poll(desk.path).toBe(LIST);
    expect(desk.writes()).toEqual([]);
  });

  test('holds name and environment already, and folds the key, the tag, services and links', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-victoria').click();

    await expect.element(field('name')).toHaveValue('Online shop production');
    await expect.element(field('environment')).toHaveValue('production');
    await expect.element(setting('logsUrl')).toHaveValue('');
    await expect.element(setting('tracesUrl')).toBeVisible();
    expect(setting('environmentTag').query()).toBeNull();
    expect(field('key').query()).toBeNull();

    await button('Key, tag, services and links').click();
    await expect.element(field('key')).toHaveValue('shop-production');
    await expect.element(setting('grafana.url')).toBeVisible();
    await field('environment').fill('staging');
    await expect.element(setting('environmentTag')).toHaveValue('staging');
    await testId('error-source-save').click();

    await expect
      .element(setting('logsUrl'))
      .toHaveAccessibleDescription(expect.stringContaining('Give VictoriaLogs, VictoriaTraces, or both.'));
    await expect.element(setting('logsUrl')).toHaveFocus();
    await setting('logsUrl').fill('http://victoria-logs:9428');
    await testId('error-source-save').click();

    await expect.poll(desk.path).toBe(sourceAt('shop-production'));
    await expect.element(testId('error-source-test-result')).toHaveTextContent('Logs: 7 errors read.');
    expect(desk.writes().map((write) => [write.method, write.path])).toEqual([
      ['POST', '/api/projects/SHOP/error-sources'],
      ['POST', '/api/projects/SHOP/error-sources'],
      ['POST', '/api/projects/SHOP/error-sources/shop-production/scan-now'],
    ]);
    expect(desk.writes()[1]?.body).toMatchObject({
      key: 'shop-production',
      kind: 'victoria',
      environment: 'staging',
      settings: { environmentTag: 'staging', logsUrl: 'http://victoria-logs:9428' },
    });
  });

  test('keeps a key that somebody else took first, under its field', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-http').click();
    desk.override('POST /api/projects/SHOP/error-sources', 409, { error: 'error_source_key_taken' });

    await testId('error-source-save').click();

    await expect.element(field('key')).toHaveAccessibleDescription(expect.stringContaining('already used'));
    await expect.element(field('key')).toHaveFocus();
    await expect.element(field('key')).toHaveValue('shop-production');
  });

  test('says under its field that a key was used before and stays taken', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-http').click();
    desk.override('POST /api/projects/SHOP/error-sources', 409, {
      error: 'error_source_key_taken',
      reason: 'retired',
    });

    await testId('error-source-save').click();

    await expect
      .element(field('key'))
      .toHaveAccessibleDescription(expect.stringContaining('This key was used before. It is never free again.'));
    await expect.element(field('key')).not.toHaveAccessibleDescription(expect.stringContaining('already used'));
    await expect.element(field('key')).toHaveFocus();
  });

  test('offers no key that a deleted source had, and names the new one like the first', async () => {
    const old = sourceOf('shop-production', 'SHOP', 'http', { displayName: 'Online shop production' });
    const desk = await openSource('shop-production', [old]);
    await button('Switch off or delete').click();
    await testId('error-source-delete').click();
    await button('Delete it').click();
    await barSays('Online shop production is deleted.');

    await testId('offer-http').click();
    await expect.element(field('name')).toHaveValue('Online shop production');
    await testId('error-source-save').click();

    await expect.element(testId('issued-source-token-value')).toBeVisible();
    expect(desk.writes().at(-1)?.body).toMatchObject({
      key: 'shop-production-2',
      displayName: 'Online shop production',
    });
  });

  test('asks before leaving a form that was typed in', async () => {
    const desk = await openList({ sources: [WEB] });
    await testId('error-sources-add').click();
    await testId('offer-http').click();
    await field('name').fill('Half');

    await testId('error-source-cancel').click();

    await expect.element(question()).toHaveTextContent('Leave without saving?');
    await button('Stay').click();
    await expect.element(field('name')).toHaveValue('Half');
    await desk.back();
    await button('Leave').click();
    await expect.poll(desk.path).toBe(`${LIST}?add`);
  });

  test('of a program shows its token once, inside curl, JavaScript and Python, and waits for the first error', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-http').click();
    await testId('error-source-save').click();

    await expect.element(testId('issued-source-token-value')).toHaveTextContent('dsp_secret-shop-production-1');
    await expect
      .element(testId('issued-source-curl'))
      .toHaveTextContent("curl -sS -X POST 'https://desk.example.test/api/ingest/errors'");
    await expect.element(panel()).toHaveTextContent('Waiting for the first error.Its ticket appears here.');
    await button('curl, change the language').click();
    await page.getByRole('menuitemradio', { name: 'Python' }).click();
    await expect.element(testId('issued-source-curl')).toHaveTextContent('def report(error, operation=None):');
    await expect.element(testId('issued-source-curl')).toHaveTextContent('Bearer dsp_secret-shop-production-1');
    await expect.element(testId('issued-source-curl')).toHaveTextContent('https://desk.example.test/api/ingest/errors');

    await testId('send-test-error').click();

    await barSays('The desk took it.');
    await expect.element(panel(), { timeout: 10_000 }).toHaveTextContent('The first error arrived.');
    await expect.element(testId('first-ticket')).toHaveAttribute('href', '/tickets/SHOP-1');
    const sent = desk.writes().find((write) => write.path === '/api/ingest/errors');
    expect(JSON.stringify(sent?.body)).toContain('A test error for ');

    await testId('issued-source-dismiss').click();

    expect(testId('issued-source-token').query()).toBeNull();
    expect(document.body.textContent).not.toContain('dsp_secret-');
    await expect.poll(tokens).toHaveLength(1);
    await expect.element(panel().getByRole('heading', { level: 1 })).toHaveFocus();
  });

  test('keeps the token on the page until it is stored, and asks before anybody leaves', async () => {
    const desk = await openList({ sources: [WEB] });
    await testId('error-sources-add').click();
    await testId('offer-otlp').click();
    await testId('error-source-save').click();
    await expect.element(testId('issued-source-otlp')).toHaveTextContent('OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf');
    await expect.element(testId('issued-source-otlp')).toHaveTextContent('Bearer%20dsp_secret-shop-production-1');

    await link('Error sources').last().click();
    await expect.element(question()).toHaveTextContent('You never see this token again. Leave?');
    await button('Stay').click();
    await expect.element(testId('issued-source-token-value')).toBeVisible();

    await link('Error sources').last().click();
    await button('Leave').click();
    await expect.poll(desk.path).toBe(LIST);
    await link('Online shop production').click();
    await expect.element(testId('source-page')).toBeVisible();

    expect(testId('issued-source-token').query()).toBeNull();
    expect(document.body.textContent).not.toContain('dsp_secret-');
    expect(desk.calls.some((call) => call.path.includes('dsp_secret'))).toBe(false);
    expect(desk.path()).not.toContain('dsp_');
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain('dsp_secret');
    expect(JSON.stringify(window.history.state ?? null)).not.toContain('dsp_secret');
  });

  test('shows a second new token of a source whose first one was stored', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-http').click();
    await testId('error-source-save').click();
    await testId('issued-source-dismiss').click();
    desk.state.sources = desk.state.sources.map((source) => ({ ...source, health: 'no_token' as const, tokens: [] }));
    await link('Error sources').last().click();

    await button('Make token Online shop production').click();

    await expect.poll(desk.path).toBe(sourceAt('shop-production'));
    await expect.element(testId('issued-source-token-value')).toHaveTextContent('dsp_secret-shop-production-1');
  });

  test('of a collector that got no token says so, and why when one is asked for', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-collector').click();
    const made = sourceOf('shop-production', 'SHOP', 'collector', { displayName: 'Online shop production' });
    desk.override('POST /api/projects/SHOP/error-sources', 201, { errorSource: made });
    desk.state.sources = [{ ...made, health: 'no_token' }];

    await testId('error-source-save').click();

    await expect.element(panel()).toHaveTextContent('Nothing can send to Online shop production yet.');
    expect(testId('issued-source-token').query()).toBeNull();
    desk.override('POST /api/projects/SHOP/error-sources/shop-production/tokens', 409, {
      error: 'collector_unavailable',
    });
    await testId('source-token-new').click();
    await page.getByRole('menuitem', { name: /^30 days, until / }).click();
    await barSays('Not saved. The collector is locked out. Let it in under People.');
  });

  test('stops waiting when nothing can send to it any more', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-http').click();
    await testId('error-source-save').click();
    await expect.element(panel()).toHaveTextContent('Waiting for the first error.');

    desk.state.sources = desk.state.sources.map((source) => ({ ...source, health: 'no_token' as const, tokens: [] }));
    window.dispatchEvent(new Event('focus'));

    await expect.element(panel()).toHaveTextContent('Nothing can send to Online shop production yet.');
    await expect.element(panel()).not.toHaveTextContent('Waiting');
    await expect.element(testId('issued-source-token-value')).toBeVisible();
  });

  test('of a collector gives its token inside the file, and the command that starts it', async () => {
    await openList({ sources: [] });
    await testId('offer-collector').click();
    await expect.element(page.getByRole('radiogroup', { name: 'What it sends' })).toBeVisible();
    await expect.element(page.getByRole('radio', { name: 'Messages', exact: true })).toBeChecked();
    await expect
      .element(page.getByRole('radio', { name: 'No messages' }))
      .toHaveAccessibleDescription('Only fields, such as service, error code and version.');
    await page.getByRole('radio', { name: 'No messages' }).click();
    await testId('error-source-save').click();

    await expect
      .element(testId('collector-env'))
      .toHaveTextContent("DESK_COLLECTOR_TOKEN='dsk_secret-shop-production-1'");
    await expect.element(testId('collector-env')).toHaveTextContent("DESK_ERROR_SOURCE='shop-production'");
    await expect.element(testId('collector-env')).toHaveTextContent("DESK_COLLECTOR_PAYLOAD='structured'");
    await expect
      .element(testId('collector-start'))
      .toHaveTextContent('cd deploy && docker compose -f compose.collector.yml up -d');
    await expect.element(panel()).toHaveTextContent('Waiting for the collector.');
    expect(testId('send-test-error').query()).toBeNull();
  });
});

describe('the page of an error source', () => {
  test('saves its settings with Enter, says so, and can undo', async () => {
    const desk = await openSource('shop-web', [WEB]);

    await field('name').fill('Web shop');
    await userEvent.keyboard('{Enter}');

    await barSays('Name saved.');
    await expect.element(page.getByRole('heading', { level: 2, name: 'Web shop' })).toBeVisible();
    await button('Undo').click();
    await barSays('Undone.');
    await expect.element(field('name')).toHaveValue('Shop web');
    expect(desk.writes().map((write) => write.body)).toEqual([
      { revision: 1, displayName: 'Web shop' },
      { revision: 2, displayName: 'Shop web' },
    ]);
  });

  test('says who saved first, keeps what was typed and overwrites nothing by itself', async () => {
    const desk = await openSource('shop-web', [WEB]);
    await field('name').fill('My name');
    desk.state.sources = [{ ...WEB, displayName: 'Their name', revision: 2 }];

    await button('Save').click();

    await expect.element(question()).toHaveTextContent('Farah saved this first.');
    await expect.element(field('name')).toHaveValue('My name');
    await expect.element(field('name')).toHaveAccessibleDescription('Farah saved “Their name”.');
    await button('Save mine').click();

    await barSays('Name saved.');
    expect(desk.state.sources[0]).toMatchObject({ displayName: 'My name', revision: 3 });
  });

  test('opens a setting that does not fit with its reason', async () => {
    const broken = sourceOf('shop-old', 'SHOP', 'victoria', {
      displayName: 'Shop old',
      health: 'broken',
      settings: { environmentTag: 'production' },
      issues: [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }],
    });
    await openList({ sources: [broken] });

    await link('Correct it Shop old').click();

    await expect.element(setting('logsUrl')).toHaveFocus();
    await expect
      .element(setting('logsUrl'))
      .toHaveAccessibleDescription(expect.stringContaining('Give VictoriaLogs, VictoriaTraces, or both.'));
    await expect
      .element(panel())
      .toHaveTextContent('Nothing is read from Shop old.Its VictoriaLogs address does not fit.');
    expect(testId('error-source-test').query()).toBeNull();
  });

  test('offers no Undo after a setting that did not fit, since the old one cannot be saved', async () => {
    const broken = sourceOf('shop-old', 'SHOP', 'victoria', {
      displayName: 'Shop old',
      health: 'broken',
      settings: { environmentTag: 'production' },
      issues: [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }],
    });
    await openSource('shop-old', [broken]);

    await setting('logsUrl').fill('http://victoria-logs:9428');
    await button('Save').click();

    await barSays('saved.');
    expect(button('Undo').query()).toBeNull();
  });

  test('says under the address why a store could not be read, and reads it again', async () => {
    const problem = { code: 'victoria_name_not_found', stream: 'logs', since: hoursAgo(2) };
    await openSource('shop-logs', [{ ...LOGS, health: 'failing', problem }]);

    await expect.element(setting('logsUrl')).toHaveAccessibleDescription('Check the host name in the address.');
    await expect.element(panel()).toHaveTextContent('Name not found.');
    await testId('error-source-test').click();

    await expect.element(testId('error-source-test-result')).toHaveTextContent('Logs: 7 errors read.');
    await expect.element(testId('error-source-test-result')).toHaveAttribute('data-failed', 'false');
  });

  test('keeps the kind, and offers no other', async () => {
    await openSource('shop-web', [WEB]);

    expect(page.getByRole('combobox', { name: 'Kind' }).query()).toBeNull();
    await button('Services and web pages').click();
    await expect.element(setting('origins')).toBeVisible();
  });

  test('lists its tokens with last use and end, and says which one a new one replaces', async () => {
    const source = {
      ...WEB,
      tokens: [token('t1', 'dsp_USED', { expiresAt: inDays(120) }), token('t2', 'dsp_IDLE', { lastUsedAt: null })],
    };
    const desk = await openSource('shop-web', [source]);

    await expect.poll(tokens).toHaveLength(2);
    expect(tokens()[0]).toMatch(/^Used 3 min ago\. Made \d+ \w+\. Ends \d+ \w+( \d+)?\.$/);
    expect(tokens()[1]).toMatch(/^Never used\. Made \d+ \w+\.$/);
    await testId('source-token-new').click();
    await expect.element(page.getByText('It replaces dsp_IDLE, which nobody used, and works')).toBeVisible();
    const terms = () =>
      page
        .getByRole('menuitem')
        .elements()
        .map((item) => item.textContent ?? '');
    expect(terms()).toEqual([
      'Until you revoke it',
      expect.stringMatching(/^30 days, until /),
      expect.stringMatching(/^90 days, until /),
      expect.stringMatching(/^1 year, until /),
    ]);
    await page.getByRole('menuitem', { name: 'Until you revoke it' }).click();

    await expect.element(testId('issued-source-token-value')).toHaveTextContent('dsp_secret-shop-web-3');
    expect(desk.writes()[0]?.body).toEqual({ expiresAt: null, replaceUnused: true });
    await testId('issued-source-dismiss').click();
    await expect.poll(tokens).toHaveLength(2);
    expect(document.body.textContent).not.toContain('dsp_IDLE');
  });

  test('holds 2 tokens that work, warns when one ends, and revokes one only after asking', async () => {
    const source = {
      ...WEB,
      tokens: [token('t1', 'dsp_SOON', { expiresAt: inDays(5) }), token('t2', 'dsp_NEXT')],
    };
    const desk = await openSource('shop-web', [source]);

    await expect.element(testId('source-tokens-full')).toHaveTextContent('Revoke a token to make another.');
    expect(testId('source-token-new').query()).toBeNull();
    await expect
      .element(testId('source-token-warning'))
      .toHaveTextContent('Give your program a new token before then.');
    expect(tokens()[0]).toContain('It ends in 5 days.');

    await button('Revoke dsp_SOON').click();
    await expect.element(question()).toHaveTextContent('Programs with dsp_SOON are refused from now on.');
    await button('Keep it').click();
    expect(desk.writes()).toEqual([]);
    await button('Revoke dsp_SOON').click();
    await button('Revoke it').click();

    await barSays('dsp_SOON is revoked.');
    await expect.poll(tokens).toHaveLength(1);
    await expect.element(testId('source-token-new')).toBeVisible();
    await expect.element(button('Revoke dsp_NEXT')).toHaveFocus();

    await button('Revoke dsp_NEXT').click();
    await button('Revoke it').click();

    await barSays('dsp_NEXT is revoked.');
    await expect.element(page.getByRole('heading', { level: 3, name: 'Token', exact: true })).toHaveFocus();
  });

  test('says that a token has ended, and that nothing can send with it', async () => {
    const source = {
      ...WEB,
      health: 'no_token' as const,
      tokens: [token('t1', 'dsp_DONE', { expiresAt: hoursAgo(2) })],
    };
    await openSource('shop-web', [source]);

    await expect.element(panel()).toHaveTextContent('Nothing can send to Shop web.Its token has ended.');
    await expect.element(testId('source-token-warning')).toHaveTextContent('Errors sent with it are refused.');
  });

  test('lists the tokens of a collector alike, never without an end, and never a test error', async () => {
    const desk = await openSource('shop-floor', [{ ...FLOOR, tokens: [token('t1', 'dsk_USED')] }]);

    await testId('source-token-new').click();
    await expect.element(page.getByText('It works', { exact: true })).toBeVisible();
    expect(page.getByRole('menuitem', { name: 'Until you revoke it' }).query()).toBeNull();
    await page.getByRole('menuitem', { name: /^1 year, until / }).click();

    await expect.element(testId('collector-env')).toHaveTextContent("DESK_COLLECTOR_TOKEN='dsk_secret-shop-floor-2'");
    expect(testId('send-test-error').query()).toBeNull();
    expect(desk.writes()[0]?.body).toEqual({ expiresAt: expect.stringMatching(/^20\d\d-/) });
  });

  test('shows how a program sends errors, without any token', async () => {
    await openSource('shop-web', [{ ...WEB, tokens: [token('t1', 'dsp_USED')] }]);

    await button('How to send errors').click();

    await expect.element(testId('source-ways')).toHaveTextContent("Authorization: Bearer <your token>'");
    await expect.element(testId('source-ways')).toHaveTextContent(`'${window.location.origin}/api/ingest/errors'`);
  });

  test('says where the log of a collector is read, while it is silent', async () => {
    const problem = { code: 'collector_silent', stream: null, since: hoursAgo(3) };
    await openSource('shop-floor', [{ ...FLOOR, health: 'failing', problem }]);

    await expect.element(panel()).toHaveTextContent('Shop floor has been silent for 3 h.');
    await expect.element(testId('collector-log')).toHaveTextContent('compose.collector.yml logs collector');
  });

  test('tells the collector to be changed too, when its file changed', async () => {
    await openSource('shop-floor', [FLOOR]);

    await page.getByRole('radio', { name: 'No messages' }).click();
    await button('Save').click();

    await barSays('Saved. Change it in the collector too.');
  });

  test('names the web pages in the bar as they are written, and no longer list', async () => {
    await openSource('shop-web', [WEB]);
    await button('Services and web pages').click();

    await setting('origins').fill('https://shop.example.com');
    await button('Save').click();

    await barSays('Web pages saved.');
  });

  test('switches off at its end, with Undo, and then offers to switch on', async () => {
    const desk = await openSource('shop-web', [WEB]);
    await field('name').fill('Typed');
    await button('Switch off or delete').click();

    await button('Switch off').click();

    await barSays('Shop web is off.');
    await expect.element(panel()).toHaveTextContent('Shop web is off.It takes no errors.');
    await expect.element(field('name')).toHaveValue('Typed');
    await expect.element(button('Switch on')).toBeVisible();
    expect(testId('source-end').element().textContent).not.toContain('Switch');
    await expect.element(button('Delete this error source')).toHaveAttribute('aria-expanded', 'true');
    await button('Undo').click();
    await expect.element(panel()).toHaveTextContent('Shop web works.');
    await button('Save').click();
    await barSays('Name saved.');
    expect(desk.state.sources[0]).toMatchObject({ displayName: 'Typed', enabled: true, revision: 4 });
  });

  test('deletes it after saying what stays and what stops', async () => {
    const source = { ...WEB, tokens: [token('t1', 'dsp_A'), token('t2', 'dsp_B')] };
    const desk = await openSource('shop-web', [source], {
      sourceTickets: { 'shop-web': { count: 3, first: null } },
    });
    await button('Switch off or delete').click();
    await expect
      .element(testId('source-end-kept'))
      .toHaveTextContent('Its 3 tickets stay. The key shop-web is never free again.');

    await testId('error-source-delete').click();
    await expect.element(question()).toHaveTextContent('Delete Shop web? Its 2 tokens stop now.');
    await button('Keep it').click();
    expect(desk.writes()).toEqual([]);
    await testId('error-source-delete').click();
    await button('Delete it').click();

    await barSays('Shop web is deleted.');
    await expect.poll(desk.path).toBe(LIST);
    await expect.element(panel()).toHaveTextContent('No error reaches Online shop yet.');
    await expect.element(panel().getByRole('heading', { level: 1 })).toHaveFocus();
    expect(desk.writes()).toEqual([
      { method: 'DELETE', path: '/api/projects/SHOP/error-sources/shop-web?revision=1', body: undefined },
    ]);
  });

  test('asks again when somebody else saved before the delete', async () => {
    const desk = await openSource('shop-web', [WEB]);
    await button('Switch off or delete').click();
    await testId('error-source-delete').click();
    desk.state.sources = [{ ...WEB, revision: 2 }];

    await button('Delete it').click();

    await expect.element(question()).toHaveTextContent('Farah saved this first.');
    await button('Save mine').click();
    await barSays('Shop web is deleted.');
  });

  test('takes the question about deleting back when somebody saves it meanwhile', async () => {
    const desk = await openSource('shop-web', [WEB]);
    await button('Switch off or delete').click();
    await testId('error-source-delete').click();
    await expect.element(question()).toHaveTextContent('Delete Shop web?');

    desk.state.sources = [{ ...WEB, displayName: 'Their name', revision: 2 }];
    window.dispatchEvent(new Event('focus'));

    await expect.element(field('name')).toHaveValue('Their name');
    await expect.poll(() => question().query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  test('takes the question about revoking back when somebody revoked it meanwhile', async () => {
    const source = { ...WEB, tokens: [token('t1', 'dsp_GONE'), token('t2', 'dsp_KEPT')] };
    const desk = await openSource('shop-web', [source]);
    await button('Revoke dsp_GONE').click();
    await expect.element(question()).toBeVisible();

    desk.state.sources = [{ ...source, tokens: [token('t2', 'dsp_KEPT')] }];
    window.dispatchEvent(new Event('focus'));

    await expect.poll(tokens).toHaveLength(1);
    await expect.poll(() => question().query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  test('takes nobody back to the list who left while it was deleted', async () => {
    const desk = await openSource('shop-web', [WEB]);
    const release = desk.hold('DELETE /api/projects/SHOP/error-sources/shop-web');
    await button('Switch off or delete').click();
    await testId('error-source-delete').click();
    await button('Delete it').click();
    await link('Privacy').click();
    await standsOn('Privacy');

    release();

    await barSays('Shop web is deleted.');
    expect(desk.path()).toBe('/settings/projects/SHOP/privacy');
  });

  test('says that somebody deleted it while it was open', async () => {
    const desk = await openSource('shop-web', [WEB]);
    await field('name').fill('Typed');
    desk.state.sources = [];

    window.dispatchEvent(new Event('focus'));

    await expect.element(panel()).toHaveTextContent('Shop web is gone.Somebody deleted it.');
    await link('Error sources').last().click();
    await expect.poll(desk.path).toBe(LIST);
  });

  test('does not ask about a token of a source that somebody deleted', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-http').click();
    await testId('error-source-save').click();
    await expect.element(testId('issued-source-token-value')).toBeVisible();
    desk.state.sources = [];
    window.dispatchEvent(new Event('focus'));
    await expect.element(panel()).toHaveTextContent('Online shop production is gone.');

    await link('Error sources').last().click();

    await expect.poll(desk.path).toBe(LIST);
    expect(question().query()).toBeNull();
    expect(document.body.textContent).not.toContain('dsp_secret-');
  });

  test('switches a source off over a save somebody else made meanwhile, when asked to', async () => {
    const desk = await openSource('shop-web', [WEB]);
    await button('Switch off or delete').click();
    desk.state.sources = [{ ...WEB, displayName: 'Their name', revision: 2 }];

    await button('Switch off').click();

    await expect.element(question()).toHaveTextContent('Farah saved this first.');
    await button('Save mine').click();
    await barSays('Shop web is off.');
    expect(desk.state.sources[0]).toMatchObject({ displayName: 'Their name', enabled: false, revision: 3 });
  });

  test('says when somebody else made the second token or revoked it first', async () => {
    const source = { ...WEB, tokens: [token('t1', 'dsp_ONE1')] };
    const desk = await openSource('shop-web', [source]);
    await testId('source-token-new').click();
    desk.state.sources = [{ ...source, tokens: [token('t1', 'dsp_ONE1'), token('t2', 'dsp_TWO2')] }];

    await page.getByRole('menuitem', { name: 'Until you revoke it' }).click();

    await barSays('Not saved. It has 2 tokens. Revoke a token to make another.');
    await expect.poll(tokens).toHaveLength(2);
    desk.override('DELETE /api/projects/SHOP/error-sources/shop-web/tokens/t2', 404, { error: 'token_not_found' });
    await button('Revoke dsp_TWO2').click();
    await button('Revoke it').click();
    await barSays('Not saved. This token is gone.');
  });

  test('says when there is no such source', async () => {
    await openSettings(sourceAt('nope'), { sources: [WEB] });

    await expect.element(panel()).toHaveTextContent('There is no error source nope.');
  });

  test('refuses a test error of a source that is off, and switches it on', async () => {
    const desk = await openList({ sources: [] });
    await testId('offer-http').click();
    await testId('error-source-save').click();
    await expect.element(testId('send-test-error')).toBeVisible();
    desk.state.sources = desk.state.sources.map((source) => ({ ...source, enabled: false, health: 'off' as const }));
    window.dispatchEvent(new Event('focus'));
    await expect.element(panel()).toHaveTextContent('is off.');

    await testId('send-test-error').click();

    await expect.element(question()).toHaveTextContent('The desk refused it: it is off.');
    await button('Switch it on').click();
    await expect.poll(() => desk.state.sources[0]?.enabled).toBe(true);
  });
});

const OUTBOX: SourceKindView = {
  kind: 'outbox',
  label: 'Outbox table',
  offer: 'My program writes failures to a table',
  offerHint: null,
  pulls: true,
  heartbeat: false,
  sourceTokens: false,
  protocol: 'http',
  fields: [
    { name: 'table', label: 'Table', placeholder: 'mail_failures' },
    { name: 'environmentTag', label: 'Environment tag' },
  ],
};

describe('a kind the web does not know by name', () => {
  test('is offered, created and edited from what the server says about it', async () => {
    const desk = await openList({ sources: [], kinds: [...KINDS, OUTBOX] });
    await testId('offer-outbox').click();
    await expect.element(panel()).toHaveTextContent('Next: the desk tries to read it.');
    await setting('table').fill('mail_failures');
    await expect.element(setting('environmentTag')).toHaveValue('production');
    await testId('error-source-save').click();

    await expect.element(testId('source-page')).toHaveTextContent('Outbox table, key shop-production');
    await button('Services').click();
    await setting('table').fill('late_failures');
    await button('Save').click();

    await barSays('Table saved.');
    expect(desk.state.sources[0]?.settings).toEqual({ table: 'late_failures', environmentTag: 'production' });
  });
});

describe('the pages of error sources', () => {
  const PAGES = [
    { name: 'the list', path: LIST, ready: 'error-sources-editor' },
    { name: 'the offers', path: `${LIST}?add`, ready: 'error-sources-editor' },
    { name: 'a new source', path: `${LIST}?add=victoria`, ready: 'new-source' },
    { name: 'one source', path: sourceAt('shop-web'), ready: 'source-page' },
  ];
  const LONG = 'PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers';
  const state = (): Partial<SettingsState> => ({
    sources: [
      {
        ...WEB,
        displayName: `Shop web ${LONG}`,
        settings: { origins: [`https://${LONG.toLowerCase()}.example.com`] },
        tokens: [token('t1', 'dsp_AB12', { expiresAt: inDays(5) })],
      },
      {
        ...LOGS,
        health: 'failing',
        problem: { code: 'victoria_network_error', stream: 'logs', since: hoursAgo(2) },
      },
    ],
    environments: { SHOP: { revision: 1, environments: [environmentOf('SHOP', 'staging', 0)] } },
  });

  test.each(PAGES.flatMap((entry) => [390, 820, 1440].map((width) => ({ ...entry, width }))))(
    '$name has no finding and no sideways scroll at $width pixels',
    async ({ path, ready, width }) => {
      await page.viewport(width, 900);
      await openSettings(path, state());
      await expect.element(testId(ready)).toBeVisible();
      await settled();
      await expect.poll(sideways).toEqual([]);
      window.scrollTo(0, 0);

      await inBothModes();
    },
  );

  test.each([390, 1440])('a new token has no finding at %i pixels', async (width) => {
    await page.viewport(width, 900);
    await openSettings(`${LIST}?add=collector`, { sources: [] });
    await testId('error-source-save').click();
    await expect.element(testId('collector-env')).toBeVisible();
    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);

    await inBothModes();
  });

  test('are not for members', async () => {
    await openSettings(LIST, { sources: [WEB], role: 'member' });

    await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
    expect(testId('error-sources-editor').query()).toBeNull();
  });

  test('keep what was typed when the session ended', async () => {
    const desk = await openSource('shop-web', [WEB]);
    await field('name').fill('Typed');
    desk.override('PATCH /api/projects/SHOP/error-sources/shop-web', 401, { error: 'unauthorized' });

    await button('Save').click();

    await expect.element(page.getByText('You are signed out.').first()).toBeVisible();
    await expect.element(field('name')).toHaveValue('Typed');
    expect(panelText()).not.toContain('saved');
  });

  test('say why nothing was saved while the desk does not answer, and try again', async () => {
    const desk = await openSource('shop-web', [WEB]);
    await field('name').fill('Typed');
    desk.down('PATCH /api/projects/SHOP/error-sources/shop-web');

    await button('Save').click();

    await expect.element(question()).toHaveTextContent('Not saved. The desk does not answer.');
    desk.restore('PATCH /api/projects/SHOP/error-sources/shop-web');
    await button('Try again').click();
    await barSays('Name saved.');
  });
});

describe('the project of the sources', () => {
  test('is the one of the address', async () => {
    await openSettings('/settings/projects/KIOSK/sources', {
      projects: [SHOP, { ...SHOP, key: 'KIOSK', name: 'Kiosk', isDefault: false }],
      sources: [WEB, sourceOf('kiosk-app', 'KIOSK', 'http', { displayName: 'Kiosk app' })],
    });

    await expect.element(panel()).toHaveTextContent('1 error source. It waits for the first error.');
    expect(document.body.textContent).not.toContain('Shop web');
  });
});
