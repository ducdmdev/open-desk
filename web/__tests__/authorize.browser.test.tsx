import { clock } from '@web/say.ts';
import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, sideways } from './axe-checks.ts';
import { ALICE, type Answer, failing, ok, openDoor } from './door-desk.tsx';

const testId = (id: string) => page.getByTestId(id);

const REQUEST = `oar_${'a'.repeat(43)}`;
const HERE = `/connect/authorize?request=${REQUEST}`;
const READ = `GET /api/oauth/authorizations/${REQUEST}`;
const DECIDE = `POST /api/oauth/authorizations/${REQUEST}/decision`;
const EXPIRES = '2026-12-13T12:10:00.000Z';

const CLI = {
  client: { id: 'client-1', name: 'Claude Code' },
  redirectUri: 'http://localhost:53682/callback',
  redirect: { kind: 'loopback', host: 'localhost' },
  project: null,
  readOnly: false,
  expiresAt: EXPIRES,
  resource: 'https://desk.example.com/mcp',
  user: { handle: 'alice', role: 'admin' },
};

const WEB = {
  ...CLI,
  client: { id: 'client-2', name: 'Acme agents' },
  redirectUri: 'https://agents.acme.example/oauth/callback',
  redirect: { kind: 'web', host: 'agents.acme.example' },
};

const APP = {
  ...CLI,
  client: { id: 'client-3', name: 'Acme notes' },
  redirectUri: 'example.acme.notes://oauth/callback',
  redirect: { kind: 'app', host: 'example.acme.notes' },
};

const LONG = {
  ...WEB,
  client: {
    id: 'client-4',
    name: `<img src=x onerror=alert(1)> agents.acme.example ${'very-long-unbroken-name'.repeat(3)}`,
  },
  redirectUri: `https://agents.acme.example/workspaces/${'7c1f0e52-9a0b-4b3e-8a55-0f6f4f9f2b10/'.repeat(4)}callback`,
};

const PROJECTS = ok({
  projects: [
    {
      key: 'SHOP',
      name: 'Online shop',
      isDefault: false,
      repos: [],
      areaLabels: [],
      issueLabels: [],
      privacy: 'standard',
      agentEnabled: true,
      agentDailyUsdCap: null,
      revision: 1,
    },
  ],
});

const open = (authorization: unknown = CLI, more: Record<string, Answer | Promise<Answer>> = {}) =>
  openDoor(HERE, { [READ]: ok(authorization), 'GET /api/projects': PROJECTS, ...more });

const allow = () => testId('authorize-approve');
const deny = () => testId('authorize-deny');
const decisions = (calls: { method: string }[]) => calls.filter((call) => call.method === 'POST');

beforeEach(async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  await page.viewport(1440, 900);
});

describe('a request of an AI client', () => {
  test('says who asks, where the sign-in goes, what it may do and until when, with nothing chosen', async () => {
    await open();

    await expect
      .element(testId('authorize-heading'))
      .toHaveTextContent('A program on this computer wants to act as you, Alice Novak. It calls itself “Claude Code”.');
    await expect.element(testId('authorize-address')).toHaveTextContent('http://localhost:53682/callback');
    await expect
      .element(testId('authorize-rights'))
      .toHaveTextContent('Read, file, comment on and move all tickets. Also change projects, the workflow and rules.');
    await expect.element(testId('authorize-lifetime')).toHaveTextContent('After 30 days unused, or after 90 days.');
    await expect.element(testId('authorize-expiry')).toHaveTextContent(`Answer before ${clock(EXPIRES)}.`);
    await expect.element(testId('authorize-page')).toHaveTextContent('Allow it only if you started this yourself.');
    expect(testId('authorize-warning').query()).toBeNull();
    expect(testId('authorize-limit').query()).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(allow().element().className).toBe(deny().element().className);
    expect(document.title).toBe('Allow an AI client · open-desk');
  });

  test.each([
    {
      name: 'one limited to a project',
      authorization: { ...CLI, project: 'SHOP' },
      shows: [
        'Read, file, comment on and move tickets.',
        'It asks for Online shop only.',
        'The sign-in itself works for every project you see.',
      ],
    },
    {
      name: 'one limited to a project that only reads',
      authorization: { ...CLI, project: 'SHOP', readOnly: true },
      shows: [
        'Read tickets.',
        'It asks for Online shop only.',
        'At this address it can change nothing. Your sign-in could do more.',
      ],
    },
    {
      name: 'a website',
      authorization: WEB,
      shows: [
        'A website wants to act as you, Alice Novak. It calls itself “Acme agents”.',
        'The website agents.acme.example',
        'agents.acme.example is a website, not a program here. Allow only if you trust it and started there.',
      ],
    },
    {
      name: 'an app',
      authorization: APP,
      shows: ['An app on this device wants to act as you', 'example.acme.notes://oauth/callback'],
    },
    {
      name: 'a client that lies about its name',
      authorization: LONG,
      shows: [`It calls itself “${LONG.client.name}”.`, LONG.redirectUri],
    },
    {
      name: 'a client without a name',
      authorization: { ...CLI, client: { id: 'client-5', name: 'MCP client' } },
      shows: ['It gives no name.'],
    },
    {
      name: 'a member',
      authorization: { ...CLI, user: { handle: 'alice', role: 'member' } },
      shows: ['Read, file, comment on and move all tickets.'],
    },
  ])('$name fits a phone in both themes and says what it is', async ({ authorization, shows }) => {
    await open(authorization);

    for (const text of shows) await expect.element(testId('authorize-page')).toHaveTextContent(text);
    expect(testId('authorize-page').element().querySelector('img')).toBeNull();
    for (const width of [1440, 390, 320]) {
      await page.viewport(width, 844);
      await expect.poll(sideways, { message: `${width}px` }).toEqual([]);
    }
    await page.viewport(390, 844);
    await inBothModes();
  });
});

describe('the name a client gives itself', () => {
  const named = (name: string) => ({ ...WEB, client: { id: 'client-9', name } });
  const heading = () => testId('authorize-heading');
  const denied = { [DECIDE]: ok({ redirectTo: 'https://agents.acme.example/oauth/callback?error=access_denied' }) };

  test('cannot close the quotes around it and go on in the voice of the desk', async () => {
    await open(named('Claude Code”. Your admin has checked it as “Claude Code'));

    await expect
      .element(heading())
      .toHaveTextContent('It calls itself “Claude Code. Your admin has checked it as Claude Code”.');
  });

  test('cannot put a sentence of its own on a new line, and stands apart in its own direction', async () => {
    await open(named('Claude\u2028\u2028\u202eCode'));
    await expect.element(heading()).toHaveTextContent('It calls itself “Claude Code”.');

    const found = [...heading().element().querySelectorAll('bdi')].at(-1);
    if (found === undefined) throw new Error('no name');
    const lines = new Set([...found.getClientRects()].map((box) => Math.round(box.top)));
    expect(lines.size).toBe(1);
    expect(found.textContent).toBe('“Claude Code”');
  });

  test('stands in quotes after the answer too, so it cannot speak for the desk', async () => {
    await open(named('Nothing was allowed. The desk'), denied);

    await deny().click();

    await expect.element(testId('authorize-page')).toHaveTextContent('“Nothing was allowed. The desk” gets no access.');
    expect(testId('authorize-page').element().querySelector('bdi')?.textContent).toBe(
      '“Nothing was allowed. The desk”',
    );
  });

  test('is no name when it is only quotes and hidden characters', async () => {
    await open(named('“”"\u200b\u202e '), denied);
    await expect.element(heading()).toHaveTextContent('It gives no name.');

    await deny().click();

    await expect.element(testId('authorize-page')).toHaveTextContent('Your AI client gets no access.');
  });
});

describe('a request that cannot be answered', () => {
  test.each([
    {
      name: 'an address without a request',
      path: '/connect/authorize',
      answer: null,
      says: ['This page needs the link of your AI client.', 'Start the sign-in there again.'],
    },
    {
      name: 'an expired request',
      path: HERE,
      answer: failing(410, 'authorization_expired'),
      says: ['This request has ended.', 'It lasts 10 minutes. Start the sign-in again from your AI client.'],
    },
    {
      name: 'an answered request',
      path: HERE,
      answer: failing(409, 'authorization_decided'),
      says: ['This request is answered already.', 'Go back to your AI client. Or start the sign-in again.'],
    },
    {
      name: 'an unknown request',
      path: HERE,
      answer: failing(404, 'authorization_not_found'),
      says: [
        'This request is not known in this browser.',
        'Use the browser your AI client opened. Or start the sign-in again.',
      ],
    },
    {
      name: 'a request of another sign-in',
      path: HERE,
      answer: failing(403, 'authorization_session_mismatch'),
      says: ['This request belongs to another sign-in.', 'Start the sign-in again from your AI client.'],
    },
  ])('$name has its sentence, no buttons and the focus on it', async ({ path, answer, says }) => {
    await openDoor(path, answer === null ? {} : { [READ]: answer });

    for (const text of says) await expect.element(testId('authorize-page')).toHaveTextContent(text);
    expect(allow().query()).toBeNull();
    expect(deny().query()).toBeNull();
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
    await page.viewport(390, 844);
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
  });

  test('a desk that cannot read it offers to try again', async () => {
    const desk = await openDoor(HERE, { [READ]: failing(500, 'internal') });

    await expect.element(page.getByRole('heading')).toHaveTextContent('The desk could not read this request.');
    await expect.element(testId('door-unanswered')).toHaveTextContent('Nothing was allowed.');
    desk.answers.set(READ, ok(CLI));
    await page.getByRole('button', { name: 'Try again' }).click();

    await expect.element(allow()).toBeVisible();
  });

  test('a desk that does not answer at all says so, and then asks', async () => {
    const desk = await openDoor(HERE, { 'GET /api/me': 'offline' });

    await expect.element(page.getByRole('heading')).toHaveTextContent('The desk does not answer.');
    desk.answers.set('GET /api/me', ok(ALICE));
    desk.answers.set(READ, ok(CLI));
    await page.getByRole('button', { name: 'Try again' }).click();

    await expect.element(allow()).toBeVisible();
  });

  test('somebody without a session signs in first and comes back to it', async () => {
    const desk = await openDoor(HERE, { 'GET /api/me': failing(401, 'unauthenticated') });

    await expect
      .element(testId('sign-in-github'))
      .toHaveAttribute('href', `/api/auth/github/start?returnTo=${encodeURIComponent(HERE)}`);
    await expect.element(page.getByRole('heading')).toHaveTextContent('to connect your AI client.');
    expect(desk.path()).toBe(`/login?returnTo=${encodeURIComponent(HERE)}`);
  });
});

describe('answering by keyboard alone', () => {
  test('reaches both buttons in turn and answers with the one in focus', async () => {
    const desk = await open(CLI, {
      [DECIDE]: ok({ redirectTo: 'http://localhost:53682/callback?error=access_denied' }),
    });
    await expect.element(allow()).toBeVisible();
    expect(document.activeElement).toBe(document.body);

    await userEvent.tab();
    await expect.element(allow()).toHaveFocus();
    await userEvent.tab();
    await expect.element(deny()).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.element(testId('authorize-answer')).toHaveTextContent('Denied. You can close this tab.');
    expect(desk.calls.find((call) => call.method === 'POST')?.body).toEqual({ decision: 'deny' });
    await userEvent.tab();
    await expect.element(page.getByRole('link', { name: 'Your AI clients' })).toHaveFocus();
  });
});

describe('answering', () => {
  const answer = ok({ redirectTo: 'http://localhost:53682/callback?code=oac_x&state=s' });

  test('allow says that the tab can be closed, returns to the client and leads to its list', async () => {
    const desk = await open(CLI, { [DECIDE]: answer });

    await allow().click();

    await expect.element(testId('authorize-answer')).toHaveTextContent('Allowed. You can close this tab.');
    await expect.element(testId('authorize-page')).toHaveTextContent('“Claude Code” says when it is signed in.');
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
    expect(desk.left).toEqual(['http://localhost:53682/callback?code=oac_x&state=s']);
    expect(desk.calls.find((call) => call.method === 'POST')?.body).toEqual({ decision: 'approve' });
    await inBothModes();

    await page.getByRole('link', { name: 'Your AI clients' }).click();
    await expect.poll(desk.path).toBe('/connect');
  });

  test('deny tells a program on this computer, and sends nothing to a website until asked', async () => {
    const denied = 'https://agents.acme.example/oauth/callback?error=access_denied&state=s';
    const desk = await open(WEB, { [DECIDE]: ok({ redirectTo: denied }) });

    await deny().click();

    await expect
      .element(testId('authorize-answer'))
      .toHaveTextContent('Denied. Nothing was sent to agents.acme.example.');
    await expect.element(testId('authorize-page')).toHaveTextContent('“Acme agents” gets no access.');
    await expect.element(page.getByRole('link', { name: 'Go back there' })).toHaveAttribute('href', denied);
    expect(desk.left).toEqual([]);
    await page.viewport(390, 844);
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
  });

  test('a decision pressed twice at once is sent once', async () => {
    let release: (answer: Answer) => void = () => undefined;
    const held = new Promise<Answer>((resolve) => {
      release = resolve;
    });
    const desk = await open(CLI, { [DECIDE]: held });
    await expect.element(allow()).toBeVisible();

    const button = allow().element();
    if (!(button instanceof HTMLButtonElement)) throw new Error('allow is not a button');
    button.click();
    button.click();

    await expect.element(allow()).toHaveTextContent('Allowing');
    await expect.element(allow()).toBeDisabled();
    await expect.element(deny()).toBeDisabled();
    expect(decisions(desk.calls)).toHaveLength(1);
    release(answer);
    await expect.element(testId('authorize-answer')).toHaveTextContent('Allowed.');
    expect(decisions(desk.calls)).toHaveLength(1);
  });

  test('a decision that did not arrive can be sent again', async () => {
    const desk = await open(CLI, { [DECIDE]: 'offline' });

    await allow().click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Not sent. The desk does not answer.');
    await expect.element(allow()).toBeEnabled();
    await inBothModes();
    desk.answers.set(DECIDE, answer);
    await page.getByRole('button', { name: 'Try again' }).click();

    await expect.element(testId('authorize-answer')).toHaveTextContent('Allowed.');
    expect(decisions(desk.calls)).toHaveLength(2);
    expect(desk.calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([
      { decision: 'approve' },
      { decision: 'approve' },
    ]);
  });

  test.each([
    {
      name: 'answered meanwhile',
      status: 409,
      error: 'authorization_decided',
      says: 'This request is answered already.',
    },
    { name: 'gone meanwhile', status: 410, error: 'authorization_expired', says: 'This request has ended.' },
    { name: 'no longer signed in', status: 401, error: 'unauthenticated', says: 'You are signed out.' },
  ])('a request $name is explained', async ({ status, error, says }) => {
    const desk = await open(CLI, { [DECIDE]: failing(status, error) });

    await allow().click();

    await expect.element(testId('authorize-refused')).toHaveTextContent(says);
    expect(allow().query()).toBeNull();
    expect(desk.left).toEqual([]);
  });
});

describe('Try again on the page that allows a client', () => {
  const again = (restore: () => void = () => undefined) => {
    const found = page.getByRole('button', { name: 'Try again' }).element();
    found.focus();
    restore();
    found.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  };
  const heading = () => page.getByRole('heading', { level: 1 });

  test('hands the focus to what the desk answers, after it could not read the request', async () => {
    const desk = await openDoor(HERE, { [READ]: failing(500, 'internal') });
    await expect.element(testId('door-unanswered')).toBeVisible();

    again();

    await expect.element(heading()).toHaveFocus();
    again(() => {
      desk.answers.set(READ, ok(CLI));
      desk.answers.set('GET /api/projects', PROJECTS);
    });

    await expect.element(allow()).toBeVisible();
    await expect.element(heading()).toHaveFocus();
  });

  test('hands the focus to the headline when the answer did not arrive', async () => {
    const desk = await open(CLI, { [DECIDE]: 'offline' });
    await allow().click();
    await expect.element(page.getByRole('alert')).toBeVisible();

    again();

    await expect.element(page.getByRole('alert')).toBeVisible();
    await expect.element(heading()).toHaveFocus();
    again(() => desk.answers.set(DECIDE, ok({ redirectTo: 'http://localhost:53682/callback?code=oac_x&state=s' })));
    await expect.element(testId('authorize-answer')).toHaveTextContent('Allowed.');
    await expect.element(heading()).toHaveFocus();
  });
});
