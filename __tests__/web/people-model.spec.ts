import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ApiError, DeskUser } from '@web/api.ts';
import {
  alreadySaid,
  cameWords,
  changeRefusal,
  githubSaid,
  invitedQuestion,
  inviteLogin,
  inviteRefusal,
  latelyOf,
  lockQuestion,
  lockSaid,
  loginRefusal,
  type Part,
  peopleOf,
  peopleSaid,
  replaceUser,
  roleQuestion,
  roleSaid,
} from '@web/people-model.ts';
import { describe, expect, test } from 'vitest';

process.env.TZ = 'UTC';

const NOW = '2026-12-03T10:00:00.000Z';
const ME = { id: 'u-alice', githubLogin: 'alice-novak' };

const at = (minutesAgo: number) => new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();
const DAY = 24 * 60;

function user(handle: string, fields: Partial<DeskUser> = {}): DeskUser {
  return {
    id: `u-${handle}`,
    handle,
    displayName: null,
    githubLogin: handle,
    role: 'member',
    disabled: false,
    internalTeam: true,
    invitedAt: null,
    signedIn: true,
    cameBy: 'sign_in',
    createdAt: at(100 * DAY),
    ...fields,
  };
}

const only = (fields: Partial<DeskUser>) => {
  const [person] = peopleOf([user('bob', fields)], ME);
  if (person === undefined) throw new Error('nobody');
  return person;
};

const textOf = (parts: readonly Part[]) => parts.map((part) => (typeof part === 'string' ? part : part.said)).join('');

const lately = (fields: Partial<DeskUser>) => {
  const parts = latelyOf(only(fields), NOW);
  return parts === null ? null : textOf(parts);
};

describe('who is listed', () => {
  test('everybody but collectors, locked out people last, each group by name', () => {
    const people = peopleOf(
      [
        user('lena', { displayName: 'Lena Brandt', disabled: true }),
        user('jweber', { displayName: 'Jonas Weber' }),
        user('collector-dev', { role: 'collector', githubLogin: null }),
        user('alice-novak', { id: 'u-alice', displayName: 'Alice Novak', role: 'admin' }),
        user('m-kowalski'),
        user('amy', { disabled: true }),
      ],
      ME,
    );

    expect(people.map((person) => person.name)).toEqual([
      'Alice Novak',
      'Jonas Weber',
      'm-kowalski',
      'amy',
      'Lena Brandt',
    ]);
  });

  test('the name, the login beside it only when it says more, and the first name for questions', () => {
    const [named, bare, handled] = peopleOf(
      [
        user('bobmeyer', { id: 'u-1', displayName: 'Bob Meyer' }),
        user('m-kowalski', { id: 'u-2' }),
        user('Octo', { id: 'u-3', displayName: 'octo' }),
      ],
      ME,
    );

    expect(named).toMatchObject({ name: 'Bob Meyer', login: 'bobmeyer', first: 'Bob', self: false });
    expect(bare).toMatchObject({ name: 'm-kowalski', login: null, first: 'm-kowalski' });
    expect(handled).toMatchObject({ name: 'octo', login: null });
  });

  test('who is me, who is an admin and who sees no GitHub links', () => {
    const me = only({ id: 'u-alice', role: 'admin' });
    const outside = only({ internalTeam: false });
    const unknown = only({ internalTeam: null });

    expect([me.self, me.role]).toEqual([true, 'admin']);
    expect([outside.seesGithub, unknown.seesGithub, only({}).seesGithub]).toEqual([false, false, true]);
  });

  test('how somebody came in, in a sentence, as the desk can tell it', () => {
    const came = (fields: Partial<DeskUser>, signIn?: 'invitation' | 'organization-or-invitation') =>
      cameWords(only(fields), signIn, NOW);

    expect(came({ cameBy: 'invitation', invitedAt: '2026-10-10T12:00:00.000Z' })).toBe('Came by invitation, 10 Oct.');
    expect(came({ cameBy: 'sign_in' }, 'organization-or-invitation')).toBe('Came with your GitHub organisation.');
    expect(came({ cameBy: 'sign_in' }, 'invitation')).toBe('Came through the allow list.');
    expect(came({ cameBy: 'sign_in' })).toBeNull();
    expect(came({ cameBy: 'first_admin', role: 'admin' })).toBe('Set up this desk.');
    expect(came({ cameBy: 'first_admin' })).toBe('Set up this desk.');
    expect(came({ cameBy: 'setup', role: 'admin' })).toBe('Added at desk setup.');
    expect(came({ cameBy: 'setup' })).toBe('Added at desk setup.');
    expect(came({ cameBy: null })).toBeNull();
  });

  test('how somebody came is left out while they were never here', () => {
    const invited = only({ cameBy: 'invitation', signedIn: false, invitedAt: at(3 * DAY) });
    const used = only({ cameBy: 'invitation', signedIn: false, lastClientAt: at(5), lastClientName: 'ci' });

    expect(cameWords(invited, 'invitation', NOW)).toBeNull();
    expect(cameWords(used, 'invitation', NOW)).toBe('Came by invitation.');
  });
});

describe('the client a sign-in was last used by', () => {
  const last = (lastClientName: string, lastClientSignIn = true) =>
    lately({ lastClientAt: at(0), lastClientName, lastClientSignIn });

  test('is named as Connect names it: without quotes, and by nothing when it shows nothing', () => {
    expect(last('Claude Code” “(desk)')).toBe('Last in Claude Code just now.');
    expect(last('"Acme" notes')).toBe('Last in Acme notes just now.');
    expect(last('\u3164\u2800')).toBe('Last in an AI client just now.');
    expect(last('MCP client')).toBe('Last in an AI client just now.');
  });

  test('leaves the name of a token as somebody typed it', () => {
    expect(last("Bob's CI", false)).toBe("Last in Bob's CI just now.");
  });
});

describe('when somebody was last here', () => {
  test('an AI client or a token first, then the browser, each with its own time', () => {
    expect(lately({ lastClientAt: at(5), lastClientName: 'Claude Code', lastBrowserAt: at(DAY) })).toBe(
      'Last in Claude Code 5 min ago, in the browser yesterday.',
    );
    expect(lately({ lastClientAt: at(0), lastClientName: 'Cursor' })).toBe('Last in Cursor just now.');
    expect(lately({ lastClientAt: at(0), lastClientName: 'Claude Code (desk)' })).toBe('Last in Claude Code just now.');
    expect(lately({ lastClientAt: at(0), lastClientName: 'Cur\u202esor\n\u200b' })).toBe('Last in Cursor just now.');
    expect(lately({ lastBrowserAt: at(26 * DAY) })).toBe('Last in the browser 26 d ago.');
  });

  test('keeps the minutes of a visit just before midnight, and says yesterday only for older ones', () => {
    const early = '2026-12-03T00:20:00.000Z';
    const [person] = peopleOf([user('bob', { lastBrowserAt: '2026-12-02T23:50:00.000Z' })], ME);
    const [older] = peopleOf([user('bob', { lastBrowserAt: '2026-12-02T20:00:00.000Z' })], ME);
    if (person === undefined || older === undefined) throw new Error('nobody');

    expect(textOf(latelyOf(person, early) ?? [])).toBe('Last in the browser 30 min ago.');
    expect(textOf(latelyOf(older, early) ?? [])).toBe('Last in the browser yesterday.');
  });

  test('carries the exact times for the reader who points at them', () => {
    const parts = latelyOf(only({ lastClientAt: at(5), lastClientName: 'Cursor', lastBrowserAt: at(90) }), NOW);

    expect(parts?.filter((part) => typeof part !== 'string')).toEqual([
      { of: 'client', at: at(5), said: '5 min ago' },
      { of: 'browser', at: at(90), said: '2 h ago' },
    ]);
  });

  test('somebody who never signed in was invited, or has never been here', () => {
    expect(lately({ signedIn: false, invitedAt: at(3 * DAY) })).toBe('Invited 3 d ago.');
    expect(lately({ signedIn: false, invitedAt: at(1) })).toBe('Invited 1 min ago.');
    expect(lately({ signedIn: false, invitedAt: at(0) })).toBe('Invited just now.');
    expect(lately({ signedIn: false })).toBe('Never signed in.');
    expect(lately({ signedIn: false, invitedAt: at(3 * DAY), lastClientAt: at(5), lastClientName: 'ci' })).toBe(
      'Last in ci 5 min ago.',
    );
  });

  test('says nothing about somebody who signed in while the desk recorded no visit', () => {
    expect(lately({})).toBeNull();
    expect(lately({ invitedAt: at(3 * DAY) })).toBeNull();
  });

  test('keeps the last times of somebody who is locked out', () => {
    expect(lately({ disabled: true, lastBrowserAt: at(5) })).toBe('Locked out. Last in the browser 5 min ago.');
    expect(lately({ disabled: true })).toBe('Locked out.');
    expect(lately({ disabled: true, signedIn: false })).toBe('Locked out. Never signed in.');
  });
});

describe('the panel', () => {
  const inside = (count: number, fields: Partial<DeskUser> = {}) =>
    Array.from({ length: count }, (_, index) => user(`p${index}`, fields));
  const said = (users: DeskUser[], signIn?: 'invitation' | 'organization-or-invitation') =>
    peopleSaid(peopleOf(users, ME), signIn, NOW);

  test('counts who can sign in, and who used an AI client in the last 7 days', () => {
    const users = [
      ...inside(5, { lastClientAt: at(5), lastClientName: 'Claude Code' }),
      user('stale', { lastClientAt: at(7 * DAY + 1), lastClientName: 'Claude Code' }),
      user('quiet'),
      user('gone', { disabled: true, lastClientAt: at(5), lastClientName: 'Claude Code' }),
    ];

    const spaced = (text: string) => text.replace(/\u00a0/g, ' ');
    expect(spaced(said(users).say)).toBe('7 people can sign in. 5 use an AI client.');
    expect(said(inside(1)).say).toBe('1 person can sign in.');
    expect(spaced(said(inside(2, { lastClientAt: at(6 * DAY), lastClientName: 'x' })).say)).toBe(
      '2 people can sign in. 2 use an AI client.',
    );
    expect(spaced(said([...inside(1, { lastClientAt: at(1), lastClientName: 'x' }), user('quiet')]).say)).toBe(
      '2 people can sign in. 1 uses an AI client.',
    );
    expect(said(users).say).toContain('5\u00a0use an AI\u00a0client.');
  });

  test('says who gets in without an invitation only where members of an organisation do', () => {
    expect(said(inside(2), 'organization-or-invitation').sub).toBe(
      'Members of your GitHub organisation get in by themselves.',
    );
    expect(said(inside(2), 'invitation').sub).toBeNull();
    expect(said(inside(2)).sub).toBeNull();
  });
});

describe('what is asked and said', () => {
  const bob = () => only({ displayName: 'Bob Meyer', lastClientAt: at(5), lastClientName: 'Claude Code' });
  const invited = () => only({ signedIn: false, invitedAt: at(5) });

  test('what a person can do from then on, before a role changes', () => {
    expect(roleQuestion(bob(), 'admin')).toEqual({
      text: 'Bob can then change every setting, and people.',
      name: 'Make admin',
    });
    expect(roleQuestion(bob(), 'member')).toEqual({ text: 'Bob can no longer change settings.', name: 'Make member' });
    expect([roleSaid(bob(), 'admin'), roleSaid(bob(), 'member')]).toEqual([
      'Bob is an admin now.',
      'Bob is a member now.',
    ]);
  });

  test('what stops, before somebody is locked out', () => {
    expect(lockQuestion(bob())).toEqual({
      text: 'Bob’s sign-in, AI clients and tokens stop now. You can let Bob in again.',
      name: 'Lock out',
    });
    expect(lockQuestion(invited())).toEqual({ text: 'bob can no longer sign in.', name: 'Lock out' });
    expect(lockSaid(bob(), true)).toBe('Bob is locked out.');
    expect(lockSaid(bob(), false)).toBe('Bob can sign in again. The same AI clients work.');
    expect(lockSaid(invited(), false)).toBe('bob can sign in again.');
  });

  test('what the GitHub links are now, and that one’s own change needs a reload', () => {
    expect([githubSaid(bob(), false), githubSaid(bob(), true)]).toEqual([
      'Bob sees no GitHub links now.',
      'Bob sees GitHub links now.',
    ]);
    const me = only({ id: 'u-alice' });
    expect([githubSaid(me, false), githubSaid(me, true)]).toEqual([
      'You see no GitHub links now. Reload the page.',
      'You see GitHub links now. Reload the page.',
    ]);
  });

  test('that somebody else was faster', () => {
    expect([alreadySaid.role(bob(), 'admin'), alreadySaid.lock(bob(), true), alreadySaid.lock(bob(), false)]).toEqual([
      'Bob is an admin already.',
      'Bob is locked out already.',
      'Bob can sign in already.',
    ]);
    expect(alreadySaid.github(bob(), false)).toBe('Bob sees no GitHub links already.');
    expect(alreadySaid.github(only({ id: 'u-alice' }), true)).toBe('You see GitHub links already.');
  });

  test('why a change did not happen', () => {
    const refused = (status: number, code: string): ApiError => ({ kind: 'request_failed', status, code });

    expect(changeRefusal(refused(409, 'last_admin'), 'Bob')).toBe('1 admin has to stay.');
    expect(changeRefusal(refused(404, 'user_not_found'), 'Bob')).toBe('Bob is gone.');
    expect(changeRefusal(refused(403, 'forbidden'), 'Bob')).toBe('Only admins change people.');
    expect(changeRefusal(refused(422, 'other'), 'Bob')).toBe('The desk refused this.');
  });
});

describe('an invitation', () => {
  const me = { id: 'u-alice', githubLogin: 'alice-novak' };

  test.each([
    ['', 'Whom? Enter a GitHub login.'],
    ['   ', 'Whom? Enter a GitHub login.'],
    ['-bad', 'Not a GitHub login. It has letters, digits and single hyphens.'],
    ['two--hyphens', 'Not a GitHub login. It has letters, digits and single hyphens.'],
    ['a b', 'Not a GitHub login. It has letters, digits and single hyphens.'],
    ['a'.repeat(40), 'A GitHub login has at most 39 characters.'],
    ['a'.repeat(39), null],
    [' @Octo-Cat ', null],
    ['Alice-Novak', 'This is you.'],
    ['@alice-novak', 'This is you.'],
  ])('%j is refused before it is sent as %j', (text, expected) => {
    expect(loginRefusal(text, me)).toBe(expected);
  });

  test('sends the login without the surrounding space and a leading @', () => {
    expect(inviteLogin(' @Octo-Cat ')).toBe('Octo-Cat');
  });

  const refused = (code: string, lockedOut?: boolean): ApiError => ({
    kind: 'request_failed',
    status: 409,
    code,
    ...(lockedOut === undefined ? {} : { detail: { lockedOut } }),
  });

  const known = peopleOf(
    [
      user('carol', { displayName: 'Carol Ng', disabled: true }),
      user('dana'),
      user('emil', { signedIn: false, invitedAt: at(5) }),
    ],
    me,
  );

  test('puts at the field why the desk takes no invitation', () => {
    const field = (error: ApiError, login: string) => inviteRefusal(error, login, known).field;

    expect(field(refused('user_locked_out'), 'Carol')).toBe('Carol Ng is locked out. Let them in again below.');
    expect(field(refused('already_invited', true), 'carol')).toBe('Carol Ng is locked out. Let them in again below.');
    expect(field(refused('user_locked_out'), 'zed')).toBe('zed is locked out. Let them in again below.');
    expect(field(refused('already_invited', false), 'DANA')).toBe('dana is here already.');
    expect(field(refused('already_invited', false), 'emil')).toBe('emil is invited already.');
    expect(field(refused('already_invited'), 'frank')).toBe('frank is invited already.');
    expect(field(refused('login_taken'), 'tomr')).toBe('tomr was removed for good. The login cannot come back.');
    expect(field(refused('invalid_login'), 'x')).toBe('Not a GitHub login. It has letters, digits and single hyphens.');
  });

  test('says beside the button what fits no field', () => {
    expect(inviteRefusal({ kind: 'network' }, 'octo', known)).toEqual({
      field: null,
      problem: 'Not invited. The desk does not answer.',
    });
    expect(inviteRefusal({ kind: 'request_failed', status: 500, code: 'internal' }, 'octo', known).problem).toBe(
      'Not invited. The desk made a mistake. Try again.',
    );
  });

  test('tells the admin to send the address, and says when the role did not change', () => {
    expect(invitedQuestion('octo', 'member', 'member', false)).toEqual({
      text: 'octo can sign in now, as a member. Send them the address.',
      change: null,
    });
    expect(invitedQuestion('Bob Meyer', 'admin', 'admin', false).text).toBe(
      'Bob Meyer can sign in now, as an admin. Send them the address.',
    );
    expect(invitedQuestion('Bob Meyer', 'member', 'member', true)).toEqual({
      text: 'Bob Meyer is here already.',
      change: null,
    });
    expect(invitedQuestion('Bob Meyer', 'member', 'admin', true)).toEqual({
      text: 'Bob Meyer was here before and is still an admin.',
      change: 'member',
    });
  });
});

describe('a person the desk has answered', () => {
  test('replaces the one in the list and keeps when they were last here', () => {
    const bob = user('bob', {
      lastSeenAt: at(5),
      lastBrowserAt: at(5),
      lastClientAt: at(9),
      lastClientName: 'Cursor',
    });
    const answered = user('bob', { role: 'admin' });

    expect(replaceUser([bob], answered)).toEqual([{ ...bob, role: 'admin' }]);
    expect(replaceUser([bob], user('carol'))).toEqual([bob, user('carol')]);
  });
});

describe('the words of the page', () => {
  test('are in the voice of the desk', () => {
    const bob = only({ displayName: 'Bob Meyer', lastClientAt: at(5), lastClientName: 'Claude Code' });
    const me = only({ id: 'u-alice' });
    const sentences = [
      peopleSaid([bob, me], 'organization-or-invitation', NOW).say,
      peopleSaid([bob, me], 'organization-or-invitation', NOW).sub ?? '',
      roleQuestion(bob, 'admin').text,
      roleQuestion(bob, 'member').text,
      lockQuestion(bob).text,
      lockSaid(bob, true),
      lockSaid(bob, false),
      githubSaid(me, false),
      githubSaid(bob, false),
      roleSaid(bob, 'admin'),
      alreadySaid.role(bob, 'member'),
      alreadySaid.github(me, false),
      alreadySaid.lock(bob, false),
      changeRefusal({ kind: 'request_failed', status: 409, code: 'last_admin' }, 'Bob'),
      cameWords(bob, 'organization-or-invitation', NOW) ?? '',
      loginRefusal('', ME) ?? '',
      loginRefusal('-x', ME) ?? '',
      loginRefusal('a'.repeat(40), ME) ?? '',
      invitedQuestion('octo', 'member', 'member', false).text,
      invitedQuestion('octo', 'member', 'member', true).text,
      invitedQuestion('octo', 'member', 'admin', false).text,
      inviteRefusal({ kind: 'request_failed', status: 409, code: 'login_taken' }, 'tomr', []).field ?? '',
    ];

    expect(sentences.flatMap(brokenVoice)).toEqual([]);
  });
});
