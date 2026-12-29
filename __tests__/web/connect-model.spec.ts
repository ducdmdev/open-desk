import type { ApiToken } from '@web/api.ts';
import type { ClientId } from '@web/client-lines.ts';
import {
  ACCESS_CHOICES,
  arrival,
  awaiting,
  connections,
  DEFAULT_TTL_DAYS,
  describeTokenError,
  endQuestion,
  following,
  keepIssued,
  limitedProject,
  MAX_TTL_DAYS,
  panelWords,
  projectWords,
  refuseToken,
  replaceToken,
  tokenName,
  tokenRequest,
} from '@web/connect-model.ts';
import { clock } from '@web/say.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-12-13T12:00:00.000Z';
const ALICE = { id: 'u-alice', role: 'admin' } as const;
const BOB = { id: 'u-alice', role: 'member' } as const;
const PROJECTS = [
  { key: 'DESK', name: 'Default' },
  { key: 'SHOP', name: 'Online shop' },
];
const NBSP = '\u00a0';

const at = (days: number, hours = 0) => new Date(Date.parse(NOW) + (days * 24 + hours) * 3_600_000).toISOString();
const dated = (text: string) => text.replaceAll(' ', NBSP);

function token(fields: Partial<ApiToken> & Pick<ApiToken, 'id'>): ApiToken {
  return {
    userId: ALICE.id,
    name: 'laptop',
    prefix: 'dsk_aaaa',
    scopes: ['admin'],
    errorSourceId: null,
    expiresAt: at(90),
    lastUsedAt: null,
    revokedAt: null,
    createdAt: at(-10),
    createdBy: ALICE.id,
    ...fields,
  };
}

type SignIn = NonNullable<ApiToken['signIn']>;

function signIn(
  fields: Partial<ApiToken> & Pick<ApiToken, 'id'> & { client?: string; grant?: Partial<SignIn> },
): ApiToken {
  const { client = 'Claude Code', grant = {}, ...rest } = fields;
  return token({
    name: client,
    oauthClient: { id: `client-${client}`, name: client },
    signIn: { since: at(-10), latestExpiresAt: at(80), project: null, readOnly: false, ...grant },
    expiresAt: at(30),
    lastUsedAt: at(0, -1),
    ...rest,
  });
}

const read = (tokens: ApiToken[], viewer: { id: string; role: 'admin' | 'member' } = ALICE) =>
  connections(tokens, viewer, NOW, PROJECTS);

describe('what is connected', () => {
  test.concurrent("lists only the person's own clients and tokens, clients first, the newest first", ({ expect }) => {
    const { live } = read([
      token({ id: 't-old', name: 'old laptop', createdAt: at(-60) }),
      token({ id: 't-new', name: 'new laptop', createdAt: at(-1) }),
      signIn({ id: 'c-old', client: 'Codex', grant: { since: at(-30) } }),
      signIn({ id: 'c-new', grant: { since: at(-2) } }),
      token({ id: 't-bob', userId: 'u-bob', createdBy: 'u-bob' }),
      token({ id: 't-collector', userId: 'u-collector', scopes: ['collector'], errorSourceId: 'i-1' }),
      token({ id: 't-scope', scopes: ['collector'] }),
      token({ id: 't-source', errorSourceId: 'i-2' }),
    ]);

    expect(live.map((entry) => [entry.id, entry.kind])).toEqual([
      ['c-new', 'client'],
      ['c-old', 'client'],
      ['t-new', 'token'],
      ['t-old', 'token'],
    ]);
  });

  test.concurrent('starts with the client used last, not with the one connected last', ({ expect }) => {
    const { live } = read([
      signIn({ id: 'c-new', client: 'Codex', lastUsedAt: at(-1), grant: { since: at(-2) } }),
      signIn({ id: 'c-old', lastUsedAt: at(0, -1), grant: { since: at(-30) } }),
    ]);

    expect(live.map((entry) => entry.name)).toEqual(['Claude Code', 'Codex']);
  });

  test.concurrent('says for a client its last use and its last day, and only what is special', ({ expect }) => {
    const { live } = read([
      signIn({ id: 'c1' }),
      signIn({
        id: 'c2',
        client: 'Codex',
        scopes: ['member'],
        lastUsedAt: null,
        grant: { project: 'SHOP', readOnly: true },
      }),
    ]);

    expect(live.map(({ name, used, ends, meta }) => ({ name, used, ends: ends.words, meta }))).toEqual([
      { name: 'Claude Code', used: 'Used 1 h ago.', ends: `Ends ${dated('3 Mar 2027')}.`, meta: [] },
      {
        name: 'Codex',
        used: 'Never used.',
        ends: `Ends ${dated('3 Mar 2027')}.`,
        meta: ['Set up for Online shop', 'Only reads', 'Member rights'],
      },
    ]);
  });

  test.concurrent('names a project it cannot find by its key, and no member rights to a member', ({ expect }) => {
    const { live } = read([signIn({ id: 'c1', scopes: ['member'], grant: { project: 'GONE' } })], BOB);

    expect(live[0]?.meta).toEqual(['Set up for GONE']);
  });

  test.concurrent('says when two clients of one name signed in', ({ expect }) => {
    const { live } = read([
      signIn({ id: 'c1', grant: { since: at(-10) } }),
      signIn({ id: 'c2', grant: { since: at(-1) } }),
    ]);

    expect(live.map((entry) => [entry.meta, entry.label])).toEqual([
      [[`Signed in ${dated('12 Dec')}`], `Claude Code, signed in ${dated('12 Dec')}`],
      [[`Signed in ${dated('3 Dec')}`], `Claude Code, signed in ${dated('3 Dec')}`],
    ]);
  });

  test.concurrent('adds the time when two of one name signed in on the same day', ({ expect }) => {
    const { live } = read([
      signIn({ id: 'c1', grant: { since: at(-1) } }),
      signIn({ id: 'c2', grant: { since: at(-1, 1) } }),
    ]);

    expect(live.map((entry) => entry.meta)).toEqual([
      [`Signed in ${dated('12 Dec')} ${clock(at(-1, 1))}`],
      [`Signed in ${dated('12 Dec')} ${clock(at(-1))}`],
    ]);
  });

  test.concurrent('says for a token its start of the secret, and member rights of an admin', ({ expect }) => {
    const { live } = read([token({ id: 't1', name: 'nightly', prefix: 'dsk_7Qm2', scopes: ['member'] })]);

    expect(live[0]).toMatchObject({
      label: 'nightly',
      used: 'Never used.',
      meta: ['Token dsk_7Qm2…', 'Member rights'],
      admin: false,
    });
  });

  test.concurrent.each([
    { days: 90, words: `Ends ${dated('13 Mar 2027')}.`, soon: false },
    { days: 8, words: `Ends ${dated('21 Dec')}.`, soon: false },
    { days: 7, words: 'Ends in 7 days.', soon: true },
    { days: 1, words: 'Ends tomorrow.', soon: true },
    { days: 0, words: 'Ends today.', soon: true },
  ])('a token with $days days left reads "$words"', ({ days, words, soon }) => {
    const { live } = read([token({ id: 't1', expiresAt: at(days, days === 0 ? 1 : 0) })]);

    expect(live[0]?.ends).toMatchObject({ words, soon });
  });

  test.concurrent.each([
    { idle: 30, latest: 80, words: `Ends ${dated('3 Mar 2027')}.` },
    { idle: 5, latest: 80, words: 'Ends in 5 days without use.' },
    { idle: 5, latest: 5, words: 'Ends in 5 days.' },
  ])('a client that stays unused $idle days of $latest reads "$words"', ({ idle, latest, words }) => {
    const { live } = read([signIn({ id: 'c1', expiresAt: at(idle), grant: { latestExpiresAt: at(latest) } })]);

    expect(live[0]?.ends.words).toBe(words);
  });

  test.concurrent('folds what ended, the latest first, with how it ended', ({ expect }) => {
    const { live, ended } = read([
      token({ id: 't-mine', name: 'mine', revokedAt: at(-2), endedBy: 'holder' }),
      token({ id: 't-theirs', name: 'theirs', revokedAt: at(-3), endedBy: 'other' }),
      token({ id: 't-out', name: 'ran out', expiresAt: at(-12) }),
      signIn({ id: 'c-desk', client: 'Acme agents', revokedAt: at(-1), endedBy: 'desk' }),
      signIn({ id: 'c-idle', client: 'Acme notes', expiresAt: at(-20) }),
    ]);

    expect(live).toEqual([]);
    expect(ended.map(({ name, words }) => [name, words])).toEqual([
      ['Acme agents', 'The desk ended it 24 h ago. It was used 2 times.'],
      ['mine', 'You ended it 2 d ago.'],
      ['theirs', 'It was ended 3 d ago.'],
      ['ran out', 'It ran out 12 d ago.'],
      ['Acme notes', 'It ran out 20 d ago.'],
    ]);
  });
});

describe('what ended long ago', () => {
  test.concurrent('leaves the list after 90 days, and the count with it', ({ expect }) => {
    const { ended } = read([
      token({ id: 't-last', name: 'last day', revokedAt: at(-90), endedBy: 'holder' }),
      token({ id: 't-over', name: 'an hour more', revokedAt: at(-90, -1), endedBy: 'holder' }),
      token({ id: 't-out', name: 'ran out', expiresAt: at(-91) }),
      signIn({ id: 'c-old', client: 'Acme notes', expiresAt: at(-100) }),
      token({ id: 't-new', name: 'yesterday', revokedAt: at(-1), endedBy: 'other' }),
    ]);

    expect(ended.map((entry) => entry.name)).toEqual(['yesterday', 'last day']);
  });

  test.concurrent('is still asked to sign in again, however long ago it ran out', ({ expect }) => {
    const { lapsed, ended } = read([signIn({ id: 'c-codex', client: 'Codex', expiresAt: at(-200) })]);

    expect(lapsed.map((entry) => entry.name)).toEqual(['Codex']);
    expect(ended).toEqual([]);
  });
});

describe('a client that has to sign in again', () => {
  const names = (tokens: ApiToken[]) => read(tokens).lapsed.map(({ name, line }) => [name, line]);

  test.concurrent('is one whose sign-in ran out or was ended by the desk, when it can sign in itself', ({ expect }) => {
    const tokens = [
      signIn({ id: 'c1', expiresAt: at(-1) }),
      signIn({ id: 'c2', client: 'Codex', revokedAt: at(-2), endedBy: 'desk' }),
      signIn({ id: 'c3', client: 'Acme agents', expiresAt: at(-1) }),
    ];

    expect(names(tokens)).toEqual([
      ['Claude Code', 'claude mcp login desk'],
      ['Codex', 'codex mcp login desk'],
    ]);
    expect(read(tokens).ended.map((entry) => entry.name)).toEqual(['Acme agents']);
  });

  test.concurrent('is not one that is connected again, or that the person ended since', ({ expect }) => {
    expect(names([signIn({ id: 'c1', expiresAt: at(-1) }), signIn({ id: 'c2' })])).toEqual([]);
    expect(
      names([signIn({ id: 'c1', expiresAt: at(-40) }), signIn({ id: 'c2', revokedAt: at(-1), endedBy: 'holder' })]),
    ).toEqual([]);
    expect(names([signIn({ id: 'c1', revokedAt: at(-1), endedBy: 'holder' })])).toEqual([]);
  });

  test.concurrent('is listed once, by its latest sign-in', ({ expect }) => {
    const { lapsed, ended } = read([
      signIn({ id: 'c-before', expiresAt: at(-40), grant: { since: at(-70) } }),
      signIn({ id: 'c-last', expiresAt: at(-1) }),
    ]);

    expect(lapsed.map((entry) => entry.id)).toEqual(['c-last']);
    expect(ended.map((entry) => entry.id)).toEqual(['c-before']);
  });
});

describe('what the panel says', () => {
  const said = (tokens: ApiToken[], viewer: { id: string; role: 'admin' | 'member' } = BOB) =>
    panelWords(read(tokens, viewer), viewer.role, NOW);

  test.concurrent('says that no client acts yet, and what one may do', ({ expect }) => {
    expect(said([])).toEqual({
      say: 'No AI client acts as you yet.',
      sentences: ['An AI client reads, comments on and moves tickets.', 'Ticket changes are recorded with your name.'],
      warn: null,
    });
    expect(said([], ALICE).sentences).toEqual([
      'An AI client reads, comments on and moves tickets.',
      'It may also change projects, workflow and rules.',
      'Ticket changes are recorded with your name.',
    ]);
  });

  test.concurrent('names the clients that act as the person, or counts them', ({ expect }) => {
    const one = signIn({ id: 'c1', scopes: ['member'] });
    const codex = signIn({ id: 'c2', client: 'Codex', scopes: ['member'] });
    const third = signIn({ id: 'c3', client: 'Acme agents', scopes: ['member'] });

    expect(said([one]).say).toBe('Claude Code acts as you.');
    expect(said([one, codex]).say).toBe('Claude Code and Codex act as you.');
    expect(said([one, codex, third]).say).toBe('3 AI clients act as you.');
    expect(said([one, signIn({ id: 'c4', scopes: ['member'] })]).say).toBe('2 AI clients act as you.');
    expect(said([token({ id: 't1' })]).say).toBe('1 token acts as you.');
    expect(said([token({ id: 't1' }), token({ id: 't2' })]).say).toBe('2 tokens act as you.');
    expect(said([one, token({ id: 't1' })]).say).toBe('Claude Code and 1 token act as you.');
    expect(said([one, codex, token({ id: 't1' })]).say).toBe('Claude Code, Codex and 1 token act as you.');
    expect(said([one, codex, third, token({ id: 't1' }), token({ id: 't2' })]).say).toBe(
      '3 AI clients and 2 tokens act as you.',
    );
    expect(said([one]).sentences[0]).toBe('It reads, comments on and moves tickets.');
    expect(said([one, codex]).sentences[0]).toBe('They read, comment on and move tickets.');
  });

  test.concurrent('says that an admin changes more, only while a client holds those rights', ({ expect }) => {
    const member = signIn({ id: 'c1', scopes: ['member'] });

    expect(said([member], ALICE).sentences).not.toContain('It may also change projects, workflow and rules.');
    expect(said([signIn({ id: 'c2' })], ALICE).sentences).toContain('It may also change projects, workflow and rules.');
    expect(said([signIn({ id: 'c2' })]).sentences.join(' ')).not.toContain('workflow');
  });

  test.concurrent('says which clients have to sign in again, and why', ({ expect }) => {
    const ranOut = signIn({ id: 'c1', expiresAt: at(0, -2) });
    const desk = signIn({ id: 'c2', client: 'Codex', revokedAt: at(0, -3), endedBy: 'desk' });

    expect(said([ranOut])).toMatchObject({ say: 'Claude Code has to sign in again.' });
    expect(said([ranOut]).sentences[0]).toBe('Its sign-in ran out 2 h ago.');
    expect(said([desk]).sentences[0]).toBe('The desk ended its sign-in 3 h ago.');
    expect(said([ranOut, desk]).say).toBe('Claude Code and Codex have to sign in again.');
    expect(said([ranOut, desk]).sentences[0]).toBe('Their sign-ins ended.');
    expect(said([ranOut, signIn({ id: 'c3', client: 'Codex', expiresAt: at(-1) })]).sentences[0]).toBe(
      'Their sign-ins ran out.',
    );
  });

  test.concurrent('warns about the one that ends first, within 7 days', ({ expect }) => {
    const { warn } = said([
      token({ id: 't1', name: 'later', expiresAt: at(6) }),
      token({ id: 't2', name: 'nightly', expiresAt: at(5) }),
      signIn({ id: 'c1', expiresAt: at(7), grant: { latestExpiresAt: at(70) } }),
    ]);

    expect(warn).toBe('nightly ends in 5 days.');
    expect(said([signIn({ id: 'c1', expiresAt: at(1), grant: { latestExpiresAt: at(70) } })]).warn).toBe(
      'Claude Code ends tomorrow without use.',
    );
  });
});

describe('a client that calls itself after this server', () => {
  const DESK_CLIENT = 'Claude Code (desk)';

  test.concurrent('is named without the " (desk)" wherever the desk names it', ({ expect }) => {
    const { live, ended } = read([
      signIn({ id: 'c1', client: DESK_CLIENT }),
      signIn({ id: 'c2', client: 'Codex', lastUsedAt: at(0, -2) }),
      signIn({ id: 'c3', client: DESK_CLIENT, revokedAt: at(-1), endedBy: 'holder' }),
      token({ id: 't1', name: 'laptop (desk)' }),
    ]);

    expect(live.map((entry) => [entry.name, entry.label])).toEqual([
      ['Claude Code', 'Claude Code'],
      ['Codex', 'Codex'],
      ['laptop (desk)', 'laptop (desk)'],
    ]);
    expect(ended.map((entry) => entry.name)).toEqual(['Claude Code']);
    expect(live.map(endQuestion)[0]).toBe('End Claude Code? It has to sign in again.');
    expect(panelWords(read([signIn({ id: 'c1', client: DESK_CLIENT })]), 'member', NOW).say).toBe(
      'Claude Code acts as you.',
    );
  });

  test.concurrent('still has the line to sign in again, and counts as the client that was waited for', ({ expect }) => {
    const lapsed = read([signIn({ id: 'c1', client: DESK_CLIENT, expiresAt: at(-1) })]).lapsed;

    expect(lapsed.map(({ name, line }) => [name, line])).toEqual([['Claude Code', 'claude mcp login desk']]);
  });
});

describe('the token form', () => {
  test.concurrent('is filled in with the name of the client and 90 days', ({ expect }) => {
    expect(tokenName(null, 'claude-code')).toBe('Claude Code');
    expect(tokenName(null, 'claude-desktop')).toBe('Claude Desktop');
    expect(tokenName(null, 'other')).toBe('');
    expect(tokenName('nightly checks', 'codex')).toBe('nightly checks');
    expect(DEFAULT_TTL_DAYS).toBe(90);
    expect(MAX_TTL_DAYS).toBe(365);
  });

  test.concurrent.each([
    ['   ', '90', { name: 'It needs a name, so you know it later.', days: null }],
    ['a'.repeat(101), '90', { name: 'At most 100 characters.', days: null }],
    [`  ${'a'.repeat(100)}  `, '1', { name: null, days: null }],
    ['x', '', { name: null, days: 'A number from 1 to 365.' }],
    ['x', 'abc', { name: null, days: 'A number from 1 to 365.' }],
    ['x', '1.5', { name: null, days: 'A number from 1 to 365.' }],
    ['x', '0', { name: null, days: 'A number from 1 to 365.' }],
    ['x', '366', { name: null, days: 'A number from 1 to 365.' }],
    ['x', ' 365 ', { name: null, days: null }],
  ])('refuses %j with %j days as it says', (name, days, refused) => {
    expect(refuseToken(name, days)).toEqual(refused);
  });

  test.concurrent('asks for member rights only when they were ticked', ({ expect }) => {
    expect(tokenRequest(' nightly ', ' 30 ', false)).toEqual({ name: 'nightly', ttlDays: 30 });
    expect(tokenRequest('nightly', '30', true)).toEqual({ name: 'nightly', ttlDays: 30, scopes: ['member'] });
  });

  test.concurrent('says what went wrong in the words of the desk', ({ expect }) => {
    expect(describeTokenError({ kind: 'request_failed', status: 403, code: 'session_required' })).toBe(
      'Only a signed-in browser can make tokens.',
    );
    expect(describeTokenError({ kind: 'request_failed', status: 418, code: 'teapot' })).toBe('The desk refused this.');
    expect(describeTokenError({ kind: 'network' })).toContain('The desk does not answer.');
  });
});

describe('waiting for a client', () => {
  const live = (tokens: ApiToken[]) => read(tokens).live;
  const before = live([signIn({ id: 'c-old' })]);

  test.concurrent('ends when the client that was waited for is there', ({ expect }) => {
    const waited = awaiting('claude-code', before);

    expect(arrival(waited, before)).toEqual({ connected: null, meanwhile: null });
    expect(arrival(waited, live([signIn({ id: 'c-old' }), signIn({ id: 'c-new', grant: { since: at(0) } })]))).toEqual({
      connected: 'Claude Code',
      meanwhile: null,
    });
  });

  test.concurrent('does not take a client that renewed its token for a new one', ({ expect }) => {
    const waited = awaiting('claude-code', before);

    expect(arrival(waited, live([signIn({ id: 'c-old-renewed' })]))).toEqual({ connected: null, meanwhile: null });
  });

  test.concurrent('goes on while only another client connects, and names it', ({ expect }) => {
    const waited = awaiting('claude-code', before);

    const codex = signIn({ id: 'c-codex', client: 'Codex' });

    expect(arrival(waited, live([signIn({ id: 'c-old' }), codex]))).toEqual({ connected: null, meanwhile: 'Codex' });
    expect(arrival(waited, live([codex, signIn({ id: 'c-new', client: 'Claude Code (desk)' })]))).toEqual({
      connected: 'Claude Code',
      meanwhile: null,
    });
  });

  test.concurrent('counts the token whose lines were copied as connected once it is used', ({ expect }) => {
    const fresh = token({ id: 't-new', name: 'Claude Code' });
    const unused = live([signIn({ id: 'c-old' }), fresh]);
    const used = live([signIn({ id: 'c-old' }), { ...fresh, lastUsedAt: at(0) }]);
    const older = live([signIn({ id: 'c-old' }), token({ id: 't-old', lastUsedAt: at(0) })]);
    const waited = awaiting('claude-code', before, 't-new');

    expect(arrival(waited, unused)).toEqual({ connected: null, meanwhile: null });
    expect(arrival(waited, used)).toEqual({ connected: 'Claude Code', meanwhile: null });
    expect(arrival(awaiting('claude-code', used, 't-new'), used).connected).toBe('Claude Code');
    expect(arrival(waited, older)).toEqual({ connected: null, meanwhile: null });
    expect(arrival(awaiting('claude-code', before), used)).toEqual({ connected: null, meanwhile: null });
  });

  test.concurrent('names the client whose lines are shown, whatever the token is called', ({ expect }) => {
    const made = token({ id: 't-new', name: 'Codex', lastUsedAt: at(0) });
    const tokens = live([signIn({ id: 'c-old' }), made]);

    expect(arrival(awaiting('claude-code', before, 't-new'), tokens).connected).toBe('Claude Code');
    expect(arrival(awaiting('claude-desktop', before, 't-new'), tokens).connected).toBe('Claude Desktop');
    expect(arrival(awaiting('other', before, 't-new'), tokens).connected).toBe('Codex');
  });

  test.concurrent('follows the chosen client, and stops when its lines are gone', ({ expect }) => {
    const waited = { ...awaiting('claude-code', before), again: false };
    const on = (client: ClientId, byToken: boolean, issued: string | null) =>
      following(waited, before, { client, byToken, issued });

    expect(on('codex', false, null)).toEqual({ ...waited, client: 'codex' });
    expect(on('codex', true, 't-new')).toEqual({ ...waited, client: 'codex', token: 't-new' });
    expect(on('claude-code', true, null)).toBeNull();
    expect(on('claude-desktop', true, null)).toBeNull();
  });

  test.concurrent('keeps what has connected, and a wait for signing in again', ({ expect }) => {
    const done = { ...awaiting('claude-code', before), again: false };
    const now = live([signIn({ id: 'c-old' }), signIn({ id: 'c-new', grant: { since: at(0) } })]);
    const again = { ...awaiting('codex', before), again: true };
    const elsewhere = { client: 'claude-desktop' as const, byToken: true, issued: null };

    expect(following(done, now, elsewhere)).toBe(done);
    expect(following(again, before, elsewhere)).toBe(again);
  });

  test.concurrent('takes any client for another one, and never a token', ({ expect }) => {
    const waited = awaiting('other', before);
    const tokens = live([signIn({ id: 'c-old' }), token({ id: 't-new' })]);

    expect(arrival(waited, tokens)).toEqual({ connected: null, meanwhile: null });
    expect(arrival(waited, live([signIn({ id: 'c-new', client: 'Acme agents' })]))).toEqual({
      connected: '“Acme agents”',
      meanwhile: null,
    });
  });
});

describe('the words that go into the address', () => {
  test.concurrent('offers what a client can do, each with its half sentence', ({ expect }) => {
    expect(ACCESS_CHOICES.map((choice) => [choice.id, choice.words])).toEqual([
      ['work', 'works on tickets'],
      ['all', 'does everything you may'],
      ['read', 'only reads'],
    ]);
    expect(ACCESS_CHOICES[1]?.help).toBe('Also files tickets and changes what you may change. A longer list of tools.');
  });

  test.concurrent('offers a project only when there is more than one', ({ expect }) => {
    expect(limitedProject('SHOP', PROJECTS)).toBe('SHOP');
    expect(limitedProject('GONE', PROJECTS)).toBeNull();
    expect(limitedProject(null, PROJECTS)).toBeNull();
    expect(limitedProject('DESK', [PROJECTS[0] ?? { key: '', name: '' }])).toBeNull();
    expect(projectWords('SHOP', PROJECTS)).toBe('only Online shop');
    expect(projectWords(null, PROJECTS)).toBe('all projects');
  });
});

describe('a name a client gave itself', () => {
  test.concurrent('loses its quotes and hidden characters, and never breaks out of its own', ({ expect }) => {
    const found = read([signIn({ id: 'c1', client: 'Nothing” acts\u2028as you “\u202eCodex' })]);

    expect(panelWords(found, 'member', NOW).say).toBe('“Nothing acts as you Codex” acts as you.');
  });

  test.concurrent('reads as a program without a name when nothing is left of it', ({ expect }) => {
    const found = read([signIn({ id: 'c1', client: '“”"\u200b ' })]);

    expect(found.live.map((entry) => entry.said)).toEqual(['a program without a name']);
    expect(panelWords(found, 'member', NOW).say).toBe('A program without a name acts as you.');
    expect(found.live.map(endQuestion)).toEqual(['End a program without a name? It has to sign in again.']);
  });
});

describe('ending one', () => {
  test.concurrent('asks what cannot come back', ({ expect }) => {
    const [client, other] = read([signIn({ id: 'c1' }), token({ id: 't1', name: 'nightly' })]).live;

    expect(client === undefined ? '' : endQuestion(client)).toBe('End Claude Code? It has to sign in again.');
    expect(other === undefined ? '' : endQuestion(other)).toBe('End nightly? It cannot come back.');
  });

  test.concurrent('names what tells apart 2 of one name', ({ expect }) => {
    const said = (tokens: ApiToken[]) => read(tokens).live.map(endQuestion);

    expect(said([signIn({ id: 'c1' }), token({ id: 't1', name: 'Claude Code', prefix: 'dsk_7Qm2' })])).toEqual([
      'End Claude Code, last used 1 h ago? It has to sign in again.',
      'End Claude Code, token dsk_7Qm2…? It cannot come back.',
    ]);
    expect(
      said([
        signIn({ id: 'c1', lastUsedAt: at(0, -2) }),
        signIn({ id: 'c2', lastUsedAt: null, grant: { since: at(-1) } }),
      ]),
    ).toEqual([
      'End Claude Code, last used 2 h ago? It has to sign in again.',
      'End Claude Code, never used? It has to sign in again.',
    ]);
    expect(
      said([signIn({ id: 'c1', grant: { since: at(-10) } }), signIn({ id: 'c2', grant: { since: at(-1) } })]),
    ).toEqual([
      `End Claude Code, signed in ${dated('12 Dec')}? It has to sign in again.`,
      `End Claude Code, signed in ${dated('3 Dec')}? It has to sign in again.`,
    ]);
  });

  test.concurrent('drops a shown token only when that very one is ended', ({ expect }) => {
    const issued = { plaintext: 'dsk_x', token: token({ id: 't-new' }) };

    expect(keepIssued(issued, 't-new')).toBeNull();
    expect(keepIssued(issued, 't-other')).toBe(issued);
    expect(keepIssued(null, 't-new')).toBeNull();
  });

  test.concurrent('puts the answer of the desk in the place of the row', ({ expect }) => {
    const live = token({ id: 't-1' });
    const other = token({ id: 't-2' });
    const revoked = { ...live, revokedAt: NOW };

    expect(replaceToken([live, other], revoked)).toEqual([revoked, other]);
    expect(replaceToken([other], live)).toEqual([other, live]);
  });
});
