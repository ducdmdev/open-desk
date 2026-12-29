import type { ApiError, DeskUser, Installation, InviteRole, Me } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { shownClientName } from '@web/client-lines.ts';
import { clientName, printable } from '@web/client-names.ts';
import { epochMs } from '@web/format.ts';
import { ago, count, day, firstName, moment, number } from '@web/say.ts';

const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const LOGIN_LENGTH = 39;
const MS_PER_HOUR = 3_600_000;
const CLIENT_DAYS = 7;
const MS_PER_DAY = 24 * MS_PER_HOUR;

const NOT_A_LOGIN = 'Not a GitHub login. It has letters, digits and single hyphens.';
const ORGANISATION_SENTENCE = 'Members of your GitHub organisation get in by themselves.';

export const SELF_HINT = 'Another admin can change you';
export const SELF_LOCK_HINT = 'Another admin can lock you out';
export const LOCKED_OUT = 'Locked out.';
export const OUTSIDE_HINT = 'For people from outside';
export const HIDDEN_LINKS = 'Sees no GitHub links.';
export const INVITE_HINT = 'Everybody sees every project.';

const ROLE_WORDS: Record<InviteRole, string> = { admin: 'an admin', member: 'a member' };

export const ROLE_CHOICES: readonly { value: InviteRole; name: string; hint: string }[] = [
  { value: 'member', name: ROLE_WORDS.member, hint: 'Works on tickets' },
  { value: 'admin', name: ROLE_WORDS.admin, hint: 'Also changes settings and people' },
];

export const LINK_CHOICES: readonly { value: boolean; name: string; hint?: string }[] = [
  { value: true, name: 'with GitHub links' },
  { value: false, name: 'without GitHub links', hint: OUTSIDE_HINT },
];

export type SignInWay = Installation['signIn'];

export type Person = {
  id: string;
  name: string;
  first: string;
  login: string | null;
  githubLogin: string | null;
  role: InviteRole;
  self: boolean;
  lockedOut: boolean;
  signedIn: boolean;
  seesGithub: boolean;
  cameBy: NonNullable<DeskUser['cameBy']> | null;
  invitedAt: string | null;
  browserAt: string | null;
  client: { at: string; name: string } | null;
};

export type Part = string | { of: 'client' | 'browser' | 'invitation'; at: string; said: string };

function usedName({ lastClientName, lastClientSignIn }: DeskUser): string {
  const raw = lastClientName ?? '';
  const name = lastClientSignIn === true ? clientName(raw) : printable(raw);
  return name === null || name === '' ? 'an AI client' : shownClientName(name);
}

function personOf(user: DeskUser, me: Pick<Me, 'id'>): Person {
  const name = user.displayName ?? user.handle;
  const githubLogin = user.githubLogin ?? null;
  return {
    id: user.id,
    name,
    first: firstName(name),
    login: githubLogin?.toLowerCase() === name.toLowerCase() ? null : githubLogin,
    githubLogin,
    role: user.role === 'admin' ? 'admin' : 'member',
    self: user.id === me.id,
    lockedOut: user.disabled,
    signedIn: user.signedIn === true,
    seesGithub: user.internalTeam === true,
    cameBy: user.cameBy ?? null,
    invitedAt: user.invitedAt ?? null,
    browserAt: user.lastBrowserAt ?? null,
    client: user.lastClientAt == null ? null : { at: user.lastClientAt, name: usedName(user) },
  };
}

export function peopleOf(users: readonly DeskUser[], me: Pick<Me, 'id'>): Person[] {
  return users
    .filter((user) => user.role !== 'collector')
    .map((user) => personOf(user, me))
    .sort((left, right) => Number(left.lockedOut) - Number(right.lockedOut) || left.name.localeCompare(right.name));
}

export function roleMark(person: Pick<Person, 'role' | 'self'>): string | null {
  if (person.self) return person.role === 'admin' ? 'You, admin.' : 'You.';
  return person.role === 'admin' ? 'Admin.' : null;
}

export function neverHere({ signedIn, client, browserAt }: Person): boolean {
  return !signedIn && client === null && browserAt === null;
}

function cameBy(person: Person, signIn: SignInWay, now: string): string | null {
  switch (person.cameBy) {
    case 'invitation':
      return person.invitedAt === null ? 'Came by invitation' : `Came by invitation, ${day(person.invitedAt, now)}`;
    case 'sign_in':
      if (signIn === 'organization-or-invitation') return 'Came with your GitHub organisation';
      return signIn === 'invitation' ? 'Came through the allow list' : null;
    case 'first_admin':
      return 'Set up this desk';
    case 'setup':
      return 'Added at desk setup';
    case null:
      return null;
    default:
      return person.cameBy satisfies never;
  }
}

export function cameWords(person: Person, signIn: SignInWay, now: string): string | null {
  const came = neverHere(person) ? null : cameBy(person, signIn, now);
  return came === null ? null : `${came}.`;
}

function seen(at: string, now: string): string {
  const older = epochMs(now) - epochMs(at) >= MS_PER_HOUR;
  return older && moment(at, now) === 'yesterday' ? 'yesterday' : ago(at, now);
}

export function latelyOf(person: Person, now: string): Part[] | null {
  const parts = lastHere(person, now);
  if (!person.lockedOut) return parts;
  return parts === null ? [LOCKED_OUT] : [LOCKED_OUT, ' ', ...parts];
}

function lastHere(person: Person, now: string): Part[] | null {
  const { client, browserAt, invitedAt } = person;
  if (client === null && browserAt === null) {
    if (person.signedIn) return null;
    if (invitedAt === null) return ['Never signed in.'];
    return ['Invited ', { of: 'invitation', at: invitedAt, said: seen(invitedAt, now) }, '.'];
  }
  const parts: Part[] = ['Last in '];
  if (client !== null) parts.push(`${client.name} `, { of: 'client', at: client.at, said: seen(client.at, now) });
  if (client !== null && browserAt !== null) parts.push(', in ');
  if (browserAt !== null) parts.push('the browser ', { of: 'browser', at: browserAt, said: seen(browserAt, now) });
  parts.push('.');
  return parts;
}

export function peopleSaid(people: readonly Person[], signIn: SignInWay, now: string) {
  const inside = people.filter((person) => !person.lockedOut);
  const lately = (at: string) => epochMs(now) - epochMs(at) < CLIENT_DAYS * MS_PER_DAY;
  const clients = inside.filter((person) => person.client !== null && lately(person.client.at)).length;
  const using = clients === 0 ? '' : ` ${number(clients)}\u00a0${clients === 1 ? 'uses' : 'use'} an AI\u00a0client.`;
  return {
    say: `${count(inside.length, 'person', 'people')} can sign in.${using}`,
    sub: signIn === 'organization-or-invitation' ? ORGANISATION_SENTENCE : null,
  };
}

export function roleQuestion(person: Person, role: InviteRole): { text: string; name: string } {
  switch (role) {
    case 'admin':
      return { text: `${person.first} can then change every setting, and people.`, name: 'Make admin' };
    case 'member':
      return { text: `${person.first} can no longer change settings.`, name: 'Make member' };
    default:
      return role satisfies never;
  }
}

export function roleSaid(person: Person, role: InviteRole): string {
  return `${person.first} is ${ROLE_WORDS[role]} now.`;
}

export function lockQuestion(person: Person): { text: string; name: string } {
  const { first } = person;
  const stops = `${first}’s sign-in, AI clients and tokens stop now. You can let ${first} in again.`;
  const had = person.signedIn || person.client !== null;
  return { text: had ? stops : `${first} can no longer sign in.`, name: 'Lock out' };
}

export function lockSaid(person: Person, out: boolean): string {
  if (out) return `${person.first} is locked out.`;
  const again = `${person.first} can sign in again.`;
  return person.client === null ? again : `${again} The same AI clients work.`;
}

export function githubSaid(person: Person, sees: boolean): string {
  const links = sees ? 'GitHub links' : 'no GitHub links';
  return person.self ? `You see ${links} now. Reload the page.` : `${person.first} sees ${links} now.`;
}

export const alreadySaid = {
  role: (person: Person, role: InviteRole) => `${person.first} is ${ROLE_WORDS[role]} already.`,
  github: (person: Person, sees: boolean) => {
    const links = sees ? 'GitHub links' : 'no GitHub links';
    return person.self ? `You see ${links} already.` : `${person.first} sees ${links} already.`;
  },
  lock: (person: Person, out: boolean) =>
    out ? `${person.first} is locked out already.` : `${person.first} can sign in already.`,
};

export function changeRefusal(error: ApiError, first: string): string {
  if (error.kind === 'request_failed') {
    if (error.code === 'last_admin') return '1 admin has to stay.';
    if (error.code === 'user_not_found') return `${first} is gone.`;
    if (error.status === 403) return 'Only admins change people.';
  }
  return describeApiError(error);
}

export function inviteLogin(text: string): string {
  return text.trim().replace(/^@/, '');
}

export function loginRefusal(text: string, me: Pick<Me, 'githubLogin'>): string | null {
  const login = inviteLogin(text);
  if (login === '') return 'Whom? Enter a GitHub login.';
  if (login.length > LOGIN_LENGTH) return `A GitHub login has at most ${LOGIN_LENGTH} characters.`;
  if (!GITHUB_LOGIN_PATTERN.test(login)) return NOT_A_LOGIN;
  return login.toLowerCase() === me.githubLogin?.toLowerCase() ? 'This is you.' : null;
}

type InviteRefusal = { field: string | null; problem: string | null };

const atField = (field: string): InviteRefusal => ({ field, problem: null });

export function inviteRefusal(error: ApiError, login: string, people: readonly Person[]): InviteRefusal {
  const unplaced = () => ({ field: null, problem: `Not invited. ${describeApiError(error)}` });
  if (error.kind !== 'request_failed') return unplaced();
  const known = people.find((person) => person.githubLogin?.toLowerCase() === login.toLowerCase());
  const lockedOut = `${known?.name ?? login} is locked out. Let them in again below.`;
  switch (error.code) {
    case 'user_locked_out':
      return atField(lockedOut);
    case 'already_invited':
      if (error.detail?.lockedOut === true) return atField(lockedOut);
      return atField(known?.signedIn === true ? `${known.name} is here already.` : `${login} is invited already.`);
    case 'login_taken':
      return atField(`${login} was removed for good. The login cannot come back.`);
    case 'invalid_login':
      return atField(NOT_A_LOGIN);
    default:
      return unplaced();
  }
}

export function invitedQuestion(
  name: string,
  chosen: InviteRole,
  kept: InviteRole,
  here: boolean,
): { text: string; change: InviteRole | null } {
  if (chosen === kept) {
    if (here) return { text: `${name} is here already.`, change: null };
    return { text: `${name} can sign in now, as ${ROLE_WORDS[kept]}. Send them the address.`, change: null };
  }
  return { text: `${name} was here before and is still ${ROLE_WORDS[kept]}.`, change: chosen };
}

export function replaceUser(users: readonly DeskUser[], changed: DeskUser): DeskUser[] {
  if (!users.some((user) => user.id === changed.id)) return [...users, changed];
  return users.map((user) =>
    user.id === changed.id
      ? {
          ...changed,
          lastSeenAt: changed.lastSeenAt ?? user.lastSeenAt,
          lastBrowserAt: changed.lastBrowserAt ?? user.lastBrowserAt,
          lastClientAt: changed.lastClientAt ?? user.lastClientAt,
          lastClientName: changed.lastClientName ?? user.lastClientName,
        }
      : user,
  );
}
