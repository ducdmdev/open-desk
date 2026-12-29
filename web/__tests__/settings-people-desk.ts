import type { DeskUser } from '@web/api.ts';
import { z } from 'zod';

type PeopleState = { people: DeskUser[]; removedLogins: string[] };

const INVITED_AT = '2026-11-25T08:00:00.000Z';

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

const Role = z.enum(['admin', 'member']);

const Invitation = z.strictObject({ githubLogin: z.string(), role: Role, internalTeam: z.boolean() });

const Change = z.strictObject({
  role: Role.nullish(),
  disabled: z.boolean().nullish(),
  internalTeam: z.boolean().nullish(),
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function personOf(handle: string, fields: Partial<DeskUser> = {}): DeskUser {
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
    createdAt: INVITED_AT,
    ...fields,
  };
}

function answered({ lastSeenAt, lastBrowserAt, lastClientAt, lastClientName, ...user }: DeskUser) {
  return user;
}

function replace(state: PeopleState, next: DeskUser): void {
  state.people = state.people.map((person) => (person.id === next.id ? next : person));
}

function invite(state: PeopleState, body: unknown): Response {
  const { githubLogin, role, internalTeam } = Invitation.parse(body);
  if (!LOGIN.test(githubLogin)) return json({ error: 'invalid_login' }, 400);
  if (state.removedLogins.includes(githubLogin.toLowerCase())) return json({ error: 'login_taken' }, 409);
  const known = state.people.find((person) => person.githubLogin?.toLowerCase() === githubLogin.toLowerCase());
  if (known === undefined) {
    const created = personOf(githubLogin, {
      role,
      internalTeam,
      invitedAt: INVITED_AT,
      signedIn: false,
      cameBy: 'invitation',
    });
    state.people = [...state.people, created];
    return json({ user: answered(created), created: true }, 201);
  }
  if (!known.disabled && known.signedIn === true) return json({ user: answered(known), created: false, here: true });
  if (known.invitedAt != null) return json({ error: 'already_invited', user: answered(known) }, 409);
  if (known.disabled) return json({ error: 'user_locked_out', user: answered(known) }, 409);
  const next = { ...known, invitedAt: INVITED_AT, internalTeam, role: role === 'admin' ? role : known.role };
  replace(state, next);
  return json({ user: answered(next), created: false });
}

function change(state: PeopleState, id: string, body: unknown): Response {
  const patch = Change.parse(body);
  const target = state.people.find((person) => person.id === id);
  if (target === undefined) return json({ error: 'user_not_found' }, 404);
  const role = patch.role ?? target.role;
  const disabled = patch.disabled ?? target.disabled;
  const admins = state.people.filter((person) => person.role === 'admin' && !person.disabled);
  const stays = role === 'admin' && !disabled;
  if (admins.some((admin) => admin.id === id) && !stays && admins.length <= 1) {
    return json({ error: 'last_admin' }, 409);
  }
  const next = { ...target, role, disabled, internalTeam: patch.internalTeam ?? target.internalTeam };
  replace(state, next);
  return json({ user: answered(next) });
}

export function peopleAnswer(
  state: PeopleState,
  request: { method: string; parts: string[]; body: unknown },
): Response {
  const [, , , id] = request.parts;
  if (id !== undefined) return change(state, id, request.body);
  return request.method === 'POST' ? invite(state, request.body) : json({ users: state.people });
}
