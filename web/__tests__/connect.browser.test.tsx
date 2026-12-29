import '@web/styles.css';
import { type ApiToken, createApiClient, type FetchLike, type Me, type ProjectView } from '@web/api.ts';
import { DESK_ROUTES } from '@web/app.tsx';
import { repositoryFile, signInScript, tokenScript } from '@web/client-lines.ts';
import { InstallationGate } from '@web/components/installation-gate.tsx';
import { ApiContext } from '@web/session.tsx';
import { MODES } from '@web/theme/neutrals.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { findingsWithin, inBothModes, sideways } from './axe-checks.ts';
import { regionOf, statusRegions } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string | RegExp) => page.getByRole('button', { name });
const headline = () => page.getByRole('heading', { level: 1 });
const PLAINTEXT = `dsk_${'s'.repeat(43)}`;
const origin = () => window.location.origin;
const DAY_MS = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();
const PLAIN = { project: null, access: 'work', everywhere: false } as const;

function row(id: string, fields: Partial<ApiToken> = {}): ApiToken {
  return {
    id,
    userId: 'u-alice',
    name: id,
    prefix: 'dsk_aaaa',
    scopes: ['admin'],
    errorSourceId: null,
    oauthClient: null,
    signIn: null,
    endedBy: null,
    expiresAt: at(60),
    lastUsedAt: null,
    revokedAt: null,
    createdAt: at(-1),
    createdBy: 'u-alice',
    ...fields,
  };
}

function client(
  id: string,
  name = 'Claude Code',
  fields: Partial<ApiToken> = {},
  grant: Partial<NonNullable<ApiToken['signIn']>> = {},
): ApiToken {
  const place = Number(/\d+$/.exec(id)?.[0] ?? 0);
  return row(id, {
    name,
    oauthClient: { id: `oauth-${id}`, name },
    signIn: { since: at(-3), latestExpiresAt: at(87), project: null, readOnly: false, ...grant },
    expiresAt: at(27),
    lastUsedAt: at(-(4 + place / 100) / 1440),
    ...fields,
  });
}

function projectOf(key: string, name: string): ProjectView {
  return {
    key,
    name,
    isDefault: key === 'DESK',
    repos: [],
    areaLabels: [],
    issueLabels: [],
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
  };
}

const TWO = [projectOf('DESK', 'Default'), projectOf('SHOP', 'Online shop')];

type State = {
  role: Me['role'];
  tokens: ApiToken[];
  projects: ProjectView[];
  failing: Set<string>;
};

type Call = { method: string; path: string; body: unknown };

async function openConnect(fields: Partial<State> = {}) {
  const state: State = { role: 'admin', tokens: [], projects: TWO, failing: new Set(), ...fields };
  const calls: Call[] = [];
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const me = () => ({
    id: 'u-alice',
    handle: 'alice',
    displayName: 'Alice Novak',
    role: state.role,
    disabled: false,
    createdAt: at(-100),
    via: 'session',
    expiresAt: at(1),
  });
  const revoke = (id: string) => {
    const found = state.tokens.find((token) => token.id === id);
    if (found === undefined) return reply({ error: 'token_not_found' }, 404);
    const revoked: ApiToken = { ...found, revokedAt: new Date().toISOString(), endedBy: 'holder' };
    state.tokens = state.tokens.map((token) => (token.id === id ? revoked : token));
    return reply({ token: revoked });
  };
  const create = (body: unknown) => {
    const asked = typeof body === 'object' && body !== null && 'name' in body ? String(body.name) : '';
    const token = row(`t-${state.tokens.length + 1}`, { name: asked });
    state.tokens = [...state.tokens, token];
    return reply({ plaintext: PLAINTEXT, token }, 201);
  };
  const fetch: FetchLike = async (target, init) => {
    const { pathname } = new URL(target, 'http://desk.invalid');
    const method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: pathname, body });
    if (state.failing.has(`${method} ${pathname}`)) return reply({ error: 'internal' }, 500);
    if (pathname === '/api/me') return reply(me());
    if (pathname === '/api/installation') return reply({ name: 'open-desk', accent: '#0b7285' });
    if (pathname === '/api/projects') return reply({ projects: state.projects });
    if (pathname === '/api/me/notifications') return reply({ notifications: [], unreadCount: 0, nextCursor: null });
    if (pathname === '/api/tokens') return method === 'POST' ? create(body) : reply({ tokens: state.tokens });
    if (method === 'DELETE') return revoke(pathname.slice('/api/tokens/'.length));
    return reply({ error: 'not_found' }, 404);
  };
  const api = createApiClient({ fetch, onUnauthorized: () => undefined });
  const router = createMemoryRouter(DESK_ROUTES, { initialEntries: ['/connect'] });
  await render(
    <ApiContext.Provider value={api}>
      <InstallationGate>
        <RouterProvider router={router} />
      </InstallationGate>
    </ApiContext.Provider>,
  );
  const reads = () => calls.filter((call) => call.method === 'GET' && call.path === '/api/tokens').length;
  return {
    state,
    calls,
    reads,
    path: () => router.state.location.pathname,
    go: (to: string) => router.navigate(to),
  };
}

const lines = () => testId('client-lines').element().textContent?.trimEnd();
const holdsThePage = () => {
  const leaving = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  return leaving.defaultPrevented;
};
const client_ = (name: string) => page.getByRole('radio', { name, exact: true });

async function choose(word: RegExp, entry: string | RegExp) {
  await button(word).click();
  await page.getByRole('menuitemradio', { name: entry }).click();
}

const copied: string[] = [];

beforeEach(async () => {
  copied.length = 0;
  window.localStorage.clear();
  window.sessionStorage.clear();
  Object.defineProperty(navigator.clipboard, 'writeText', {
    configurable: true,
    value: async (text: string) => {
      copied.push(text);
    },
  });
  await page.viewport(1440, 900);
});

afterEach(() => {
  Reflect.deleteProperty(navigator.clipboard, 'writeText');
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('what the panel says', () => {
  test('that no client acts yet, what one may do and that ticket changes are recorded', async () => {
    await openConnect();

    await expect.element(headline()).toHaveTextContent('No AI client acts as you yet.');
    await expect
      .element(testId('connect-rights'))
      .toHaveTextContent(
        'An AI client reads, comments on and moves tickets. It may also change projects, workflow and rules. Ticket changes are recorded with your name.',
      );
    await expect.element(page.getByRole('heading', { name: 'Connect an AI client' })).toBeVisible();
    await expect.poll(() => document.title).toBe('Connect an AI client · open-desk');
  });

  test('to a member nothing about settings', async () => {
    await openConnect({ role: 'member' });

    await expect.element(testId('connect-rights')).toBeVisible();
    await expect.element(testId('connect-rights')).not.toHaveTextContent('workflow');
  });

  test('who acts, what ends soon, and who has to sign in again', async () => {
    await openConnect({
      tokens: [
        client('c1', 'Codex'),
        client('c2', 'Claude Code', { expiresAt: at(-0.1) }),
        row('nightly', { expiresAt: at(5) }),
      ],
    });

    await expect.element(headline()).toHaveTextContent('Claude Code has to sign in again.');
    await expect.element(testId('connect-rights')).toHaveTextContent('Its sign-in ran out 2 h ago.');
    await expect.element(testId('connect-warning')).toHaveTextContent('nightly ends in 5 days.');
    await expect.element(testId('sign-in-line')).toHaveTextContent('claude mcp login desk');
    await expect.element(testId('copy-sign-in-line')).toBeVisible();
    await expect.element(page.getByRole('heading', { name: 'Connect another AI client' })).toBeVisible();
  });

  test('in the panel that the list could not be loaded and why, and reads it again', async () => {
    const desk = await openConnect({ failing: new Set(['GET /api/tokens']) });

    await expect.element(headline()).toHaveTextContent('Your AI clients could not be loaded.');
    await expect
      .element(testId('panel').getByTestId('tokens-error'))
      .toHaveTextContent('could not be loaded.The desk made a mistake.Try again');
    await expect.element(testId('client-lines')).toBeVisible();
    expect(testId('tokens-error').elements()).toHaveLength(1);
    desk.state.failing.clear();
    await testId('tokens-error').getByRole('button', { name: 'Try again' }).click();

    await expect.element(headline()).toHaveTextContent('No AI client acts as you yet.');
    expect(testId('tokens-error').query()).toBeNull();
  });
});

describe('the name a client gives itself', () => {
  const said = () => page.getByTestId('connect-page');

  test('cannot make the panel say that nothing acts as the reader', async () => {
    await openConnect({ tokens: [client('c1', 'Nothing')] });

    await expect.element(headline()).toHaveTextContent('“Nothing” acts as you.');
    expect(headline().element().querySelector('bdi')?.textContent).toBe('“Nothing”');
    await expect.element(testId('connected-row')).toHaveTextContent('“Nothing”');
  });

  test('cannot close its quotes, hide characters or break a line, also where it was stored so', async () => {
    const name = 'Claude Code”.\u2028Nothing was\u202e sent “Claude Code';
    await openConnect({ tokens: [client('c1', name, { expiresAt: at(3) })] });

    const shown = '“Claude Code. Nothing was sent Claude Code”';
    await expect.element(headline()).toHaveTextContent(`${shown} acts as you.`);
    await expect.element(testId('connected-row')).toHaveTextContent(shown);
    await expect.element(testId('connect-warning')).toHaveTextContent(`${shown} ends in 3 days without use.`);
    await button(`End it, ${shown}`).click();
    const question = page.getByRole('alertdialog', { name: `End ${shown}? It has to sign in again.` });
    await expect.element(question).toBeVisible();
    expect(question.element().querySelector('bdi')?.textContent).toBe(shown);
  });

  test('reads as a program without a name when it is only such characters', async () => {
    const tokens = [client('c1', '“”"\u200b '), client('c2', 'MCP client', {}, { since: at(-30) })];
    await openConnect({ tokens });

    await expect.element(headline()).toHaveTextContent('2 AI clients act as you.');
    await expect.element(testId('connected-row').first()).toHaveTextContent('A program without a name');
    await expect.element(said()).not.toHaveTextContent('MCP client');
  });
});

describe('the lines of the chosen client', () => {
  test('are only its own, with 1 button that copies exactly them', async () => {
    await openConnect();
    await expect.element(testId('client-lines')).toBeVisible();

    expect(lines()).toBe(signInScript('claude-code', origin(), PLAIN).text);
    await button('Copy both lines').click();
    await client_('Codex').click();
    expect(lines()).toBe(signInScript('codex', origin(), PLAIN).text);
    await button('Copy line').click();
    await client_('Another one').click();
    expect(lines()).toBe(`${origin()}/mcp`);
    await button('Copy address').click();

    expect(copied).toEqual([
      signInScript('claude-code', origin(), PLAIN).text,
      signInScript('codex', origin(), PLAIN).text,
      `${origin()}/mcp`,
    ]);
    await client_('Claude Desktop').click();
    await expect.element(testId('token-form')).toHaveTextContent('Claude Desktop signs in with a token.');
    expect(testId('client-lines').query()).toBeNull();
  });

  test('change at once with the words above them', async () => {
    await openConnect();
    await expect
      .element(testId('connect-limits'))
      .toHaveTextContent('In this folder, it sees all projects and works on tickets.');

    await choose(/change the projects it sees/, 'Online shop');
    await choose(/change what it can do/, /^only reads/);
    await choose(/change where it works/, /^every folder/);

    await expect
      .element(testId('connect-limits'))
      .toHaveTextContent('In every folder, it sees only Online shop and only reads.');
    const limits = { project: 'SHOP', access: 'read', everywhere: true } as const;
    expect(lines()).toBe(signInScript('claude-code', origin(), limits).text);
    await client_('Codex').click();
    await expect.element(testId('connect-limits')).toHaveTextContent('It sees only Online shop and only reads.');
    expect(lines()).toBe(signInScript('codex', origin(), limits).text);
  });

  test('offer no project on a desk with one', async () => {
    await openConnect({ projects: [projectOf('DESK', 'Default')] });

    await expect.element(testId('connect-limits')).toHaveTextContent('In this folder, it works on tickets.');
  });

  test('come with a file for a repository, behind its name', async () => {
    await openConnect();
    await button('One file for a whole team').click();

    await expect.element(testId('team-file')).toHaveTextContent('"mcpServers"');
    expect(testId('team-file').element().textContent?.trimEnd()).toBe(repositoryFile(origin(), PLAIN));
  });
});

describe('a token', () => {
  async function openForm(fields: Partial<State> = {}) {
    const desk = await openConnect(fields);
    await testId('use-token').click();
    await expect.element(testId('token-form')).toBeVisible();
    return desk;
  }

  test('is filled in, and an admin can leave the admin rights out', async () => {
    const desk = await openForm();

    await expect.element(testId('token-name')).toHaveValue('Claude Code');
    await expect.element(testId('token-days')).toHaveValue('90');
    await page.getByRole('checkbox', { name: 'Only member rights' }).click();
    await choose(/change what it can do/, /^only reads/);
    await expect
      .element(testId('token-form'))
      .toHaveTextContent('Only this address is read-only. The token itself can change things.');
    await testId('token-make').click();

    await expect.element(testId('token-shown')).toBeVisible();
    expect(desk.calls.find((call) => call.method === 'POST')?.body).toEqual({
      name: 'Claude Code',
      ttlDays: 90,
      scopes: ['member'],
    });
  });

  test('offers a member no rights to leave out', async () => {
    await openForm({ role: 'member' });

    expect(page.getByRole('checkbox', { name: 'Only member rights' }).query()).toBeNull();
  });

  test('refuses a missing name and wrong days at their fields', async () => {
    const desk = await openForm();
    await testId('token-name').fill('');
    await testId('token-days').fill('400');

    await testId('token-make').click();

    await expect.element(page.getByText('It needs a name, so you know it later.')).toBeVisible();
    await expect.element(page.getByText('A number from 1 to 365.')).toBeVisible();
    await expect.element(testId('token-name')).toHaveFocus();
    expect(desk.calls.filter((call) => call.method === 'POST')).toEqual([]);
  });

  test('is shown once inside the lines, and is in no storage, address or log', async () => {
    const logged: unknown[][] = [];
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const originals = methods.map((name) => console[name]);
    for (const name of methods) console[name] = (...args: unknown[]) => logged.push(args);
    try {
      const desk = await openForm();
      await testId('token-make').click();
      await expect.element(testId('token-shown')).toBeVisible();

      const script = tokenScript('claude-code', origin(), PLAIN, PLAINTEXT);
      expect(testId('token-lines').element().textContent?.trimEnd()).toBe(script.text);
      await button('Copy both lines').click();
      await button('Copy only the token').click();
      expect(copied).toEqual([script.text, PLAINTEXT]);
      const kept = [
        JSON.stringify(window.localStorage),
        JSON.stringify(window.sessionStorage),
        window.location.href,
        desk.path(),
        JSON.stringify(window.history.state),
        JSON.stringify(desk.calls),
        JSON.stringify(logged),
      ];
      expect(kept.filter((text) => text.includes(PLAINTEXT))).toEqual([]);

      await button('I have stored it').click();
      await expect.element(testId('token-form')).toBeVisible();
      expect(document.body.textContent).not.toContain(PLAINTEXT);
      await desk.go('/board');
      await expect.poll(() => testId('connect-page').query()).toBeNull();
      await desk.go('/connect');
      await expect.element(testId('connect-page')).toBeVisible();
      expect(document.body.textContent).not.toContain(PLAINTEXT);
    } finally {
      methods.forEach((name, index) => {
        console[name] = originals[index] ?? console[name];
      });
    }
  });

  test('holds the page until it was copied', async () => {
    const desk = await openForm();
    await testId('token-make').click();
    await expect.element(testId('token-shown')).toBeVisible();
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);

    void desk.go('/board');

    const question = page.getByRole('alertdialog', { name: 'You never see this token again. Leave?' });
    await question.getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toBe('/connect');
    await client_('Codex').click();
    await expect.element(testId('token-shown')).toBeVisible();
    await button('Copy both lines').click();
    await desk.go('/board');
    await expect.poll(desk.path).toBe('/board');
    expect(page.getByRole('alertdialog').query()).toBeNull();
  });

  test('leaves when the person says so, and is gone', async () => {
    const desk = await openForm();
    await testId('token-make').click();
    await expect.element(testId('token-shown')).toBeVisible();

    void desk.go('/board');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Leave' }).click();

    await expect.poll(() => testId('connect-page').query()).toBeNull();
    await desk.go('/connect');
    await expect.element(testId('connect-page')).toBeVisible();
    expect(testId('token-shown').query()).toBeNull();
    expect(document.body.textContent).not.toContain(PLAINTEXT);
  });

  test('counts as connected once it was used, like a client that signed in', async () => {
    const desk = await openForm();
    await testId('token-make').click();
    await button('Copy both lines').click();
    await expect.element(testId('waiting').first()).toHaveTextContent('Waiting for Claude Code.');

    desk.state.tokens = desk.state.tokens.map((token) => ({ ...token, lastUsedAt: at(0) }));

    await expect.element(testId('waiting').first(), { timeout: 8000 }).toHaveTextContent('Claude Code is connected.');
  });

  test('is waited for as soon as it is made, also when it was copied by hand', async () => {
    const desk = await openForm();
    await testId('token-make').click();
    await expect.element(testId('waiting').first()).toHaveTextContent('Waiting for Claude Code.');

    desk.state.tokens = desk.state.tokens.map((token) => ({ ...token, lastUsedAt: at(0) }));

    await expect.element(testId('waiting').first(), { timeout: 8000 }).toHaveTextContent('Claude Code is connected.');
    await expect.poll(holdsThePage).toBe(false);
    await desk.go('/board');
    await expect.poll(desk.path).toBe('/board');
    expect(page.getByRole('alertdialog').query()).toBeNull();
  });

  test('is put away when that very token is ended', async () => {
    await openForm();
    await testId('token-make').click();
    await expect.element(testId('token-shown')).toBeVisible();

    await button('End it, Claude Code').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'End it' }).click();

    await expect.element(testId('token-form')).toBeVisible();
  });
});

describe('waiting for the client', () => {
  const waiting = () => testId('waiting').first();

  test('starts with copying and ends with what to ask it', async () => {
    const desk = await openConnect();
    await expect.element(testId('client-lines')).toBeVisible();
    await button('Copy both lines').click();

    await expect.element(waiting()).toHaveTextContent('Waiting for Claude Code.');
    desk.state.tokens = [client('c1')];

    await expect
      .element(waiting(), { timeout: 6000 })
      .toHaveTextContent('Claude Code is connected. Ask it: “What needs me on the desk?”');
    await expect.element(headline()).toHaveTextContent('Claude Code acts as you.');
    const after = desk.reads();
    await new Promise((later) => setTimeout(later, 2500));
    expect(desk.reads()).toBe(after);
  });

  test('follows the client that is chosen, and stops when its lines are gone', async () => {
    await openConnect();
    await expect.element(testId('client-lines')).toBeVisible();
    await button('Copy both lines').click();
    await expect.element(waiting()).toHaveTextContent('Waiting for Claude Code.');

    await client_('Codex').click();
    await expect.element(waiting()).toHaveTextContent('Waiting for Codex.');
    await testId('use-token').click();
    await expect.element(testId('token-form')).toBeVisible();
    await expect.element(waiting()).toBeEmptyDOMElement();

    await testId('token-make').click();
    await expect.element(testId('token-shown')).toBeVisible();
    await expect.element(waiting()).toHaveTextContent('Waiting for Codex.');
    await button('I have stored it').click();
    await expect.element(waiting()).toBeEmptyDOMElement();
  });

  test('goes on while another client connects, and names that one', async () => {
    const desk = await openConnect();
    await expect.element(testId('client-lines')).toBeVisible();
    await button('Copy both lines').click();

    desk.state.tokens = [client('c1', 'Codex')];

    await expect.element(waiting(), { timeout: 6000 }).toHaveTextContent('Codex is connected.');
    await expect.element(waiting()).toHaveTextContent('Waiting for Claude Code.');
  });

  test('goes on while nothing comes', async () => {
    const desk = await openConnect({ tokens: [client('c-old', 'Codex')] });
    await expect.element(testId('client-lines')).toBeVisible();
    await button('Copy both lines').click();

    const before = desk.reads();
    await expect.poll(desk.reads, { timeout: 8000 }).toBeGreaterThan(before + 1);
    await expect.element(waiting()).toHaveTextContent('Waiting for Claude Code.');
    await expect.element(waiting()).not.toHaveTextContent('connected');
  });

  test('asks nothing while the tab is in the background, and at once when it is back', async () => {
    const desk = await openConnect();
    await expect.element(testId('client-lines')).toBeVisible();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await button('Copy both lines').click();
    const before = desk.reads();

    await new Promise((later) => setTimeout(later, 4500));
    expect(desk.reads()).toBe(before);
    desk.state.tokens = [client('c1')];
    Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));

    await expect.element(waiting(), { timeout: 6000 }).toHaveTextContent('Claude Code is connected.');
  });

  test('waits for a sign-in again, and still says that it worked', async () => {
    const desk = await openConnect({ tokens: [client('c1', 'Claude Code', { expiresAt: at(-1) })] });
    await testId('copy-sign-in-line').click();
    expect(copied).toEqual(['claude mcp login desk']);
    await expect.element(waiting()).toHaveTextContent('Waiting for Claude Code.');

    desk.state.tokens = [...desk.state.tokens, client('c2', 'Claude Code', {}, { since: at(0) })];

    await expect.element(headline(), { timeout: 6000 }).toHaveTextContent('Claude Code acts as you.');
    await expect.element(page.getByText('Claude Code is connected. Ask it')).toBeVisible();
    expect(testId('sign-in-line').query()).toBeNull();
  });
});

describe('what is connected', () => {
  const rows = () => testId('connected-row');

  test('stands with its last use and end, only what is special, and what ended is folded', async () => {
    await openConnect({
      tokens: [
        client('c1', 'Claude Code', {}, { project: 'SHOP', readOnly: true }),
        client('c2', 'Claude Code', { scopes: ['member'] }, { since: at(-30) }),
        row('nightly', { prefix: 'dsk_7Qm2', expiresAt: at(5) }),
        row('old', { expiresAt: at(-12) }),
        row('stopped', { revokedAt: at(-2), endedBy: 'holder' }),
      ],
    });

    await expect.element(rows().nth(0)).toHaveTextContent('Claude Code');
    await expect.element(rows().nth(0)).toHaveTextContent('Used 4 min ago.');
    await expect.element(rows().nth(0)).toHaveTextContent('Set up for Online shop');
    await expect.element(rows().nth(0)).toHaveTextContent('Only reads');
    await expect.element(rows().nth(0)).toHaveTextContent('Signed in');
    await expect.element(rows().nth(1)).toHaveTextContent('Member rights');
    await expect.element(rows().nth(2)).toHaveTextContent('Token dsk_7Qm2…');
    await expect.element(rows().nth(2)).toHaveTextContent('Ends in 5 days.');
    await expect.element(rows().nth(2).getByText('Ends in 5 days.', { exact: true })).toHaveClass('text-warning-ink');
    expect(testId('ended-row').query()).toBeNull();

    await button('2 have ended').click();

    await expect.element(testId('ended-row').nth(0)).toHaveTextContent('You ended it 2 d ago.');
    await expect.element(testId('ended-row').nth(1)).toHaveTextContent('It ran out 12 d ago.');
  });

  test('is ended after a question that says what cannot come back, under the name it has now', async () => {
    const desk = await openConnect({ tokens: [client('c1')] });
    await button('End it, Claude Code').click();
    const question = page.getByRole('alertdialog', { name: 'End Claude Code? It has to sign in again.' });
    await question.getByRole('button', { name: 'Keep it' }).click();
    expect(desk.calls.filter((call) => call.method === 'DELETE')).toEqual([]);
    desk.state.tokens = desk.state.tokens.map((token) => ({ ...token, id: 'c1-renewed' }));

    await button('End it, Claude Code').click();
    await question.getByRole('button', { name: 'End it' }).click();

    await expect.element(page.getByText('Claude Code stops at its next request.')).toBeVisible();
    expect(desk.calls.filter((call) => call.method === 'DELETE').map((call) => call.path)).toEqual([
      '/api/tokens/c1-renewed',
    ]);
    await expect.element(page.getByText('Nothing acts as you.')).toBeVisible();
    await expect.element(button('1 has ended')).toBeVisible();
    await expect.element(headline()).toHaveTextContent('No AI client acts as you yet.');
  });

  test('leaves the focus on the row that follows what was ended, else on the heading', async () => {
    await openConnect({ tokens: [client('c1'), client('c2', 'Codex')] });
    await expect.element(rows().nth(0)).toHaveTextContent('Claude Code');
    await expect.element(rows().nth(1)).toHaveTextContent('Codex');
    const confirm = () => page.getByRole('alertdialog').getByRole('button', { name: 'End it' }).click();

    await button('End it, Claude Code').click();
    await confirm();
    await expect.element(button('End it, Codex')).toHaveFocus();

    await button('End it, Codex').click();
    await confirm();
    await expect.element(page.getByRole('heading', { level: 2, name: 'Connected', exact: true })).toHaveFocus();
  });

  test('says that a token still works when ending it failed, and tries again', async () => {
    const desk = await openConnect({ tokens: [row('nightly')], failing: new Set(['DELETE /api/tokens/nightly']) });
    await button('End it, nightly').click();
    await page
      .getByRole('alertdialog', { name: 'End nightly? It cannot come back.' })
      .getByRole('button', { name: 'End it' })
      .click();

    const failed = page.getByRole('alertdialog', { name: /^nightly still works\./ });
    await expect.element(failed).toBeVisible();
    desk.state.failing.clear();
    await failed.getByRole('button', { name: 'Try again' }).click();

    await expect.element(page.getByText('nightly stops at its next request.')).toBeVisible();
  });

  test('says in a status that the list could not be read again', async () => {
    const desk = await openConnect({ tokens: [client('c1'), client('c2', 'Codex')] });
    await expect.element(rows().nth(1)).toHaveTextContent('Codex');
    const before = statusRegions();
    desk.state.failing.add('GET /api/tokens');

    await button('End it, Claude Code').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'End it' }).click();

    await expect.element(testId('tokens-refresh-error')).toBeVisible();
    expect(before.has(regionOf('tokens-refresh-error'))).toBe(true);
    expect(testId('tokens-refresh-error').element().getAttribute('role')).not.toBe('alert');
  });
});

describe('the connect page by keyboard alone', () => {
  const focused = () => document.activeElement?.textContent ?? '';

  async function tabTo(target: () => Element | null) {
    for (let step = 0; step < 40 && document.activeElement !== target(); step += 1) await userEvent.tab();
    expect(document.activeElement, focused()).toBe(target());
  }

  test('chooses a client, changes a word, copies and ends one', async () => {
    const desk = await openConnect({ tokens: [row('nightly')] });
    await expect.element(testId('client-lines')).toBeVisible();

    await tabTo(() => client_('Claude Code').element());
    await userEvent.keyboard('{ArrowRight>}');
    await expect.element(client_('Codex')).toBeChecked();
    await userEvent.keyboard('{/ArrowRight}');
    await tabTo(() => button('Copy line').element());
    await userEvent.keyboard('{Enter}');
    expect(copied).toEqual([signInScript('codex', origin(), PLAIN).text]);

    await tabTo(() => button(/change what it can do/).element());
    await userEvent.keyboard('{Enter}');
    const entry = (name: RegExp) => page.getByRole('menuitemradio', { name });
    await expect.element(entry(/^works on tickets/)).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(entry(/^does everything/)).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(entry(/^only reads/)).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(testId('connect-limits')).toHaveTextContent('only reads.');
    await expect.element(button(/change what it can do/)).toHaveFocus();

    await tabTo(() => button('End it, nightly').element());
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('button', { name: 'Keep it' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => page.getByRole('alertdialog').query()).toBeNull();
    await expect.element(button('End it, nightly')).toHaveFocus();
    expect(desk.calls.filter((call) => call.method === 'DELETE')).toEqual([]);
  });
});

describe('the connect page on every screen', () => {
  const WIDE = client('c1', 'Claude Code (desk)', {}, { project: 'SHOP' });
  const tokens = [
    WIDE,
    client('c2', 'Codex', { expiresAt: at(-1) }),
    row('n'.repeat(100), { expiresAt: at(3) }),
    row('old', { expiresAt: at(-12) }),
  ];

  test('has no finding and no sideways scroll with everything open', async () => {
    await openConnect({ tokens });
    await button('1 has ended').click();
    await button('One file for a whole team').click();
    await testId('use-token').click();
    await testId('token-make').click();
    await expect.element(testId('token-shown')).toBeVisible();

    for (const width of [1440, 390, 320]) {
      await page.viewport(width, 844);
      await expect.poll(sideways, { message: `${width}px` }).toEqual([]);
    }
    await page.viewport(390, 844);
    await inBothModes();
    await page.viewport(1440, 900);
    await inBothModes();
  });

  test('has no finding for its question and its menus', async () => {
    await openConnect({ tokens });
    await button('End it, Claude Code').click();
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    await inBothModes();
    await page.getByRole('button', { name: 'Keep it' }).click();

    await button(/change what it can do/).click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    for (const mode of MODES) {
      applyTheme(mode);
      expect(await findingsWithin(page.getByRole('menu').element()), mode).toEqual([]);
    }
    applyTheme('system');
  });
});
