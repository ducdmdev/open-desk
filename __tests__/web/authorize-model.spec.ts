import { cleanClientName, UNNAMED_CLIENT as SERVER_UNNAMED_CLIENT } from '@desk/domain/oauth-clients.ts';
import {
  GRANT_ABSOLUTE_DAYS as SERVER_ABSOLUTE_DAYS,
  GRANT_IDLE_DAYS as SERVER_IDLE_DAYS,
} from '@desk/domain/oauth-tokens.ts';
import type { OAuthAuthorization } from '@web/api.ts';
import {
  answered,
  consentWords,
  GRANT_ABSOLUTE_DAYS,
  GRANT_IDLE_DAYS,
  MISSING_REQUEST,
  navigableRedirect,
  notSent,
  refusalOf,
  requestTokenFrom,
  retryable,
} from '@web/authorize-model.ts';
import { clientName, quotedName, UNNAMED_CLIENT } from '@web/client-names.ts';
import { describe, expect, test } from 'vitest';

const TOKEN = `oar_${'a'.repeat(43)}`;

function authorization(fields: Partial<OAuthAuthorization> = {}): OAuthAuthorization {
  return {
    client: { id: 'client-1', name: 'Claude Code' },
    redirectUri: 'http://127.0.0.1:53682/callback',
    redirect: { kind: 'loopback', host: '127.0.0.1' },
    expiresAt: '2026-12-13T12:10:00.000Z',
    resource: 'https://desk.example.com/mcp',
    user: { handle: 'alice', role: 'admin' },
    ...fields,
  };
}

const words = (fields: Partial<OAuthAuthorization> = {}, project: string | null = null) =>
  consentWords(authorization(fields), project);

describe('the request in the address', () => {
  test.concurrent('is taken only in its exact form', ({ expect }) => {
    expect(requestTokenFrom(TOKEN)).toBe(TOKEN);
    for (const other of [null, '', `oar_${'a'.repeat(42)}`, `oar_${'a'.repeat(44)}`, `x${TOKEN}`, `${TOKEN} `]) {
      expect(requestTokenFrom(other)).toBeNull();
    }
  });
});

describe('where the answer may take the browser', () => {
  test.concurrent.each([
    'https://client.example.com/cb?code=oac_x&state=s',
    'http://localhost:8080/cb',
    'http://127.0.0.1:53682/callback?error=access_denied',
    'http://[::1]:9/cb',
    'com.example.app:/oauth2redirect?code=oac_x',
  ])('%s is opened', (target) => {
    expect(navigableRedirect(target)).toBe(new URL(target).href);
  });

  test.concurrent.each([
    ['a javascript address', 'javascript:alert(1)'],
    ['a data address', 'data:text/html,<p>x</p>'],
    ['a file address', 'file:///etc/passwd'],
    ['plain http on another machine', 'http://client.example.com/cb'],
    ['a blob address', 'blob:https://client.example.com/1'],
    ['a private-use scheme with no dot', 'myapp:/cb?code=oac_x'],
    ['credentials in the address', 'https://user:secret@client.example.com/cb'],
    ['a relative address', '/connect/authorize'],
    ['nothing', ''],
  ])('%s is refused', (_name, target) => {
    expect(navigableRedirect(target)).toBeNull();
  });
});

describe('the words of a request', () => {
  test.concurrent('say who asks, what it may do and until when', ({ expect }) => {
    expect(words()).toEqual({
      who: 'A program on this computer',
      name: 'Claude Code',
      where: null,
      may: 'Read, file, comment on and move all tickets. Also change projects, the workflow and rules.',
      limits: [],
      ends: 'After 30 days unused, or after 90 days.',
      warning: null,
      care: 'Allow it only if you started this yourself.',
    });
  });

  test.concurrent('give a website, an app and an unknown one their own words', ({ expect }) => {
    const web = words({
      redirectUri: 'https://agents.acme.example/oauth/callback',
      redirect: { kind: 'web', host: 'agents.acme.example' },
    });
    const app = words({
      redirectUri: 'example.acme.notes://cb',
      redirect: { kind: 'app', host: 'example.acme.notes' },
    });
    const unknown = words({ redirect: { kind: 'app', host: 'unknown' } });

    expect(web.who).toBe('A website');
    expect(web.where).toBe('The website agents.acme.example');
    expect(web.warning).toBe(
      'agents.acme.example is a website, not a program here. Allow only if you trust it and started there.',
    );
    expect(web.care).toBeNull();
    expect([app.who, app.where, app.warning]).toEqual(['An app on this device', null, null]);
    expect(unknown.who).toBe('Something unknown');
  });

  test.concurrent('say the rights of the person who answers', ({ expect }) => {
    expect(words({ user: { handle: 'bob', role: 'member' } }).may).toBe('Read, file, comment on and move all tickets.');
  });

  test.concurrent('say the project the address asked for, and that the sign-in covers every one', ({ expect }) => {
    const limited = words({ project: 'SHOP' }, 'Online shop');

    expect(limited.may).toBe('Read, file, comment on and move tickets. Also change projects, the workflow and rules.');
    expect(limited.limits).toEqual([
      'It asks for Online shop only.',
      'The sign-in itself works for every project you see.',
    ]);
  });

  test.concurrent('say that an address only reads, and that the sign-in could do more', ({ expect }) => {
    const reads = words({ readOnly: true });
    const both = words({ project: 'SHOP', readOnly: true }, 'Online shop');

    expect(reads.may).toBe('Read all tickets.');
    expect(reads.limits).toEqual(['At this address it can change nothing. Your sign-in could do more.']);
    expect(both.may).toBe('Read tickets.');
    expect(both.limits).toEqual([
      'It asks for Online shop only.',
      'At this address it can change nothing. Your sign-in could do more.',
    ]);
  });

  test.concurrent('name a project by its key when the desk does not know its name', ({ expect }) => {
    expect(words({ project: 'GONE' }).limits[0]).toBe('It asks for GONE only.');
  });

  test.concurrent('keep the whole name the client gave on the page that asks for the sign-in', ({ expect }) => {
    expect(words({ client: { id: 'c', name: 'Claude Code (desk)' } }).name).toBe('Claude Code (desk)');
    expect(words({ client: { id: 'c', name: 'Claude Code” (desk)' } }).name).toBe('Claude Code (desk)');
  });

  test.concurrent('say that a client gave no name', ({ expect }) => {
    expect(words({ client: { id: 'c', name: UNNAMED_CLIENT } }).name).toBeNull();
    expect(UNNAMED_CLIENT).toBe(SERVER_UNNAMED_CLIENT);
  });

  test.concurrent('put the name a client gave in quotes, so it cannot read as words of the desk', ({ expect }) => {
    expect(['Claude Code', 'Claude Code (desk)', 'agents.acme.example'].map(quotedName)).toEqual([
      '“Claude Code”',
      '“Claude Code (desk)”',
      '“agents.acme.example”',
    ]);
    expect(quotedName(null)).toBe('a program without a name');
  });

  test.concurrent.each([
    ['closing quotes', 'Claude Code”. Checked as “Claude Code', 'Claude Code. Checked as Claude Code'],
    ['every kind of quote', '"a" \'b\' «c» ‹d› „e‟ 「f」 ″g″ ＂h＂ `i´ 〝j〞 ❝k❞', 'a b c d e f g h i j k'],
    ['control and format characters', 'Cl\u0000au\u0007de\u200b C\u202eode\u2066\ufffe', 'Claude Code'],
    ['lines, tabs and spaces', '  Claude\u2028\u2029\n\t  \u00a0Code  ', 'Claude Code'],
    ['only quotes and controls', '”“"\u200b \u202e', 'MCP client'],
    ['only letters that show nothing', '\u3164\u115f \u1160\uffa0\u2800', 'MCP client'],
    ['nothing but a selector and a filler', '\ufe0f\u3164', 'MCP client'],
    ['none of the invisible characters inside a name', 'Acme\u3164notes ❤\ufe0f', 'Acme\u3164notes ❤\ufe0f'],
  ])('take %s out of a name, as the desk does when it registers one', (_label, given, kept) => {
    expect(cleanClientName(given)).toBe(kept);
    expect(clientName(given)).toBe(kept === 'MCP client' ? null : kept);
  });

  test.concurrent('keep a name as the text it is', ({ expect }) => {
    const name = `<img src=x onerror=alert(1)> agents.acme.example ${'x'.repeat(60)}`;

    expect(words({ client: { id: 'c', name } }).name).toBe(name);
  });

  test.concurrent('state the lifetimes the desk enforces', ({ expect }) => {
    expect([GRANT_IDLE_DAYS, GRANT_ABSOLUTE_DAYS]).toEqual([SERVER_IDLE_DAYS, SERVER_ABSOLUTE_DAYS]);
  });
});

describe('after the answer', () => {
  const RETURN = 'http://127.0.0.1:53682/callback?code=oac_x&state=s';
  const LOOPBACK: OAuthAuthorization['redirect'] = { kind: 'loopback', host: '127.0.0.1' };
  const WEB: OAuthAuthorization['redirect'] = { kind: 'web', host: 'agents.acme.example' };
  const APP: OAuthAuthorization['redirect'] = { kind: 'app', host: 'example.acme.notes' };

  test.concurrent('an approval returns to a program on this computer, and the tab can be closed', ({ expect }) => {
    expect(answered('approve', RETURN, 'Claude Code', LOOPBACK)).toEqual({
      say: 'Allowed. You can close this tab.',
      more: '“Claude Code” says when it is signed in.',
      target: RETURN,
      back: null,
    });
  });

  test.concurrent('an approval returns to a website or an app by itself: the request named it', ({ expect }) => {
    const approved = 'https://agents.acme.example/oauth/callback?code=oac_x';

    expect(answered('approve', approved, 'Acme agents', WEB)).toMatchObject({
      say: 'Allowed. “Acme agents” opens again.',
      target: approved,
    });
    expect(answered('approve', 'example.acme.notes:/cb', 'Acme notes', APP).target).toBe('example.acme.notes:/cb');
  });

  test.concurrent('a denial tells a program on this computer by itself', ({ expect }) => {
    const denied = 'http://127.0.0.1:53682/callback?error=access_denied&state=s';

    expect(answered('deny', denied, 'Claude Code', LOOPBACK)).toEqual({
      say: 'Denied. You can close this tab.',
      more: '“Claude Code” gets no access.',
      target: denied,
      back: null,
    });
  });

  test.concurrent('a denial never leaves the desk by itself for a website or an app', ({ expect }) => {
    const denied = 'https://agents.acme.example/oauth/callback?error=access_denied';

    expect(answered('deny', denied, 'Acme agents', WEB)).toEqual({
      say: 'Denied. Nothing was sent to agents.acme.example.',
      more: '“Acme agents” gets no access.',
      target: null,
      back: denied,
    });
    expect(answered('deny', 'example.acme.notes:/cb', 'Acme notes', APP)).toMatchObject({
      say: 'Denied. Nothing was sent to the app example.acme.notes.',
      target: null,
      back: 'example.acme.notes:/cb',
    });
    expect(answered('deny', 'example.acme.notes:/cb', null, { kind: 'app', host: 'unknown' }).say).toBe(
      'Denied. Nothing was sent.',
    );
  });

  test.concurrent('an address the page will not open is neither opened nor linked', ({ expect }) => {
    expect(answered('approve', 'javascript:alert(1)', 'Claude Code', WEB)).toEqual({
      say: 'Allowed.',
      more: 'This page cannot open the return address. Go back to “Claude Code” yourself.',
      target: null,
      back: null,
    });
    expect(answered('deny', 'http://agents.acme.example/cb', 'Claude Code', WEB)).toMatchObject({
      say: 'Denied.',
      target: null,
      back: null,
    });
  });

  test.concurrent('says your client when it gave no name', ({ expect }) => {
    expect(answered('approve', RETURN, null, LOOPBACK).more).toBe('Your AI client says when it is signed in.');
  });
});

describe('a request that cannot be answered', () => {
  const failed = (code: string, status: number) => refusalOf({ kind: 'request_failed', status, code });

  test.concurrent.each([
    ['authorization_not_found', 404, 'This request is not known in this browser.'],
    ['authorization_expired', 410, 'This request has ended.'],
    ['authorization_decided', 409, 'This request is answered already.'],
    ['authorization_session_mismatch', 403, 'This request belongs to another sign-in.'],
    ['session_required', 403, 'Only a signed-in browser can answer this.'],
    ['teapot', 418, 'This request cannot be answered.'],
  ])('%s has its sentence and says how to start again', (code, status, say) => {
    const refusal = failed(code, status);

    expect(refusal.say).toBe(say);
    expect(refusal.more).toMatch(/your AI client|the sign-in again/);
  });

  test.concurrent('says that nothing was allowed to somebody whose session ended', ({ expect }) => {
    expect(refusalOf({ kind: 'unauthorized' })).toEqual({
      say: 'You are signed out. Nothing was allowed.',
      more: 'Start the sign-in again from your AI client.',
    });
  });

  test.concurrent('says how to start without a request', ({ expect }) => {
    expect(MISSING_REQUEST).toEqual({
      say: 'This page needs the link of your AI client.',
      more: 'Start the sign-in there again.',
    });
  });

  test.concurrent('only a lost connection or a failing desk is worth another try', ({ expect }) => {
    expect(retryable({ kind: 'network' })).toBe(true);
    expect(retryable({ kind: 'request_failed', status: 503, code: 'unavailable' })).toBe(true);
    expect(retryable({ kind: 'request_failed', status: 410, code: 'authorization_expired' })).toBe(false);
    expect(retryable({ kind: 'invalid_response' })).toBe(false);
    expect(notSent({ kind: 'network' })).toBe('Not sent. The desk does not answer.');
    expect(notSent({ kind: 'request_failed', status: 500, code: 'internal' })).toBe(
      'Not sent. The desk made a mistake. Try again.',
    );
  });
});
