import type { ApiError, ApiToken, IssuedToken, Me, NewTokenRequest, Projects } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import {
  CLIENTS,
  type ClientAccess,
  type ClientId,
  clientOfName,
  loginLine,
  shownClientName,
} from '@web/client-lines.ts';
import { clientName, NO_NAME, quotedName, startingSentence } from '@web/client-names.ts';
import { epochMs } from '@web/format.ts';
import type { Resource } from '@web/resource-controller.ts';
import { ago, clock, count, day, daysUntil, list, until } from '@web/say.ts';

export const DEFAULT_TTL_DAYS = 90;
export const MAX_TTL_DAYS = 365;
const MAX_NAME_LENGTH = 100;
const EXPIRING_SOON_DAYS = 7;
const ENDED_SHOWN_DAYS = 90;
const MS_PER_DAY = 86_400_000;

export const ACCESS_CHOICES: readonly { id: ClientAccess; words: string; help: string }[] = [
  { id: 'work', words: 'works on tickets', help: 'Reads, comments and moves. The list of tools stays short.' },
  {
    id: 'all',
    words: 'does everything you may',
    help: 'Also files tickets and changes what you may change. A longer list of tools.',
  },
  { id: 'read', words: 'only reads', help: 'At this address it can change nothing.' },
];

export type ProjectName = { key: string; name: string };

export function projectNames(resource: Resource<Projects>): ProjectName[] {
  if (resource.state !== 'ready') return [];
  return resource.data.projects.map(({ key, name }) => ({ key, name }));
}

function nameOfProject(key: string, projects: readonly ProjectName[]): string {
  return projects.find((project) => project.key === key)?.name ?? key;
}

export function limitedProject(choice: string | null, projects: readonly ProjectName[]): string | null {
  if (projects.length < 2) return null;
  return projects.find((project) => project.key === choice)?.key ?? null;
}

export function projectWords(project: string | null, projects: readonly ProjectName[]): string {
  return project === null ? 'all projects' : `only ${nameOfProject(project, projects)}`;
}

type Ending = { words: string; soon: boolean; end: string; unused: boolean };

export type Connected = {
  id: string;
  key: string;
  name: string;
  said: string;
  label: string;
  kind: 'client' | 'token';
  used: string;
  lastUsedAt: string | null;
  which: string | null;
  ends: Ending;
  meta: string[];
  admin: boolean;
};

export type Ended = { id: string; key: string; name: string; said: string; words: string };

export type Lapsed = { id: string; key: string; name: string; said: string; line: string; at: string; byDesk: boolean };

export type Connections = { live: Connected[]; ended: Ended[]; lapsed: Lapsed[] };

type Viewer = Pick<Me, 'id' | 'role'>;

type How = 'yours' | 'theirs' | 'desk' | 'ran-out';

type Over = { token: ApiToken; at: string; how: How };

const HOW_REVOKED: Record<NonNullable<ApiToken['endedBy']>, How> = { holder: 'yours', other: 'theirs', desk: 'desk' };

const dated = (at: string, now: string) => day(at, now).replaceAll(' ', '\u00a0');

function ownName(raw: string): string | null {
  const name = clientName(raw);
  return name === null ? null : shownClientName(name);
}

const nameOf = (token: ApiToken) =>
  token.oauthClient == null ? token.name : (ownName(token.oauthClient.name) ?? NO_NAME);

function saidOf(token: ApiToken): string {
  if (token.oauthClient == null) return token.name;
  const name = ownName(token.oauthClient.name);
  const known = CLIENTS.some((client) => client.id !== 'other' && client.name === name);
  return name !== null && known ? name : quotedName(name);
}

const startOf = (token: ApiToken) => token.signIn?.since ?? token.createdAt;

function keyOf(token: ApiToken): string {
  return token.oauthClient == null ? token.id : `${token.oauthClient.id}:${startOf(token)}`;
}

function isPersonal(token: ApiToken, viewer: Viewer): boolean {
  return token.userId === viewer.id && token.errorSourceId == null && !token.scopes.includes('collector');
}

function endOf(token: ApiToken): string {
  const latest = token.signIn?.latestExpiresAt;
  return latest !== undefined && epochMs(latest) < epochMs(token.expiresAt) ? latest : token.expiresAt;
}

function isOver(token: ApiToken, now: string): boolean {
  return token.revokedAt != null || epochMs(endOf(token)) <= epochMs(now);
}

function endingOf(token: ApiToken, now: string): Ending {
  const end = endOf(token);
  const latest = token.signIn?.latestExpiresAt ?? end;
  const soon = daysUntil(end, now) <= EXPIRING_SOON_DAYS;
  const unused = epochMs(end) < epochMs(latest);
  const words = soon ? `Ends ${until(end, now)}${unused ? ' without use' : ''}.` : `Ends ${dated(latest, now)}.`;
  return { words, soon, end, unused };
}

function metaOf(token: ApiToken, viewer: Viewer, projects: readonly ProjectName[]): string[] {
  const rights = viewer.role === 'admin' && token.scopes[0] === 'member' ? ['Member rights'] : [];
  if (token.oauthClient == null) return [`Token ${token.prefix}…`, ...rights];
  const project = token.signIn?.project;
  return [
    ...(project == null ? [] : [`Set up for ${nameOfProject(project, projects)}`]),
    ...(token.signIn?.readOnly === true ? ['Only reads'] : []),
    ...rights,
  ];
}

function signedInAt(token: ApiToken, namesakes: readonly ApiToken[], now: string): string {
  const date = dated(startOf(token), now);
  const sameDay = namesakes.filter((other) => dated(startOf(other), now) === date).length > 1;
  return sameDay ? `${date} ${clock(startOf(token))}` : date;
}

const lastUse = (token: ApiToken, now: string) =>
  token.lastUsedAt == null ? 'never used' : `last used ${ago(token.lastUsedAt, now)}`;

function whichOf(token: ApiToken, alike: readonly ApiToken[], now: string): string | null {
  if (alike.length < 2) return null;
  if (token.oauthClient == null) return `token ${token.prefix}…`;
  const clients = alike.filter((other) => other.oauthClient != null);
  const mine = lastUse(token, now);
  const shared = clients.filter((other) => lastUse(other, now) === mine).length > 1;
  return shared ? `signed in ${signedInAt(token, clients, now)}` : mine;
}

function connectedOf(
  token: ApiToken,
  viewer: Viewer,
  now: string,
  projects: readonly ProjectName[],
  alike: readonly ApiToken[],
): Connected {
  const said = saidOf(token);
  const namesakes = token.oauthClient == null ? [] : alike.filter((other) => other.oauthClient != null);
  const twice = namesakes.length > 1;
  const signedIn = signedInAt(token, namesakes, now);
  return {
    id: token.id,
    key: keyOf(token),
    name: nameOf(token),
    said,
    label: twice ? `${said}, signed in ${signedIn}` : said,
    kind: token.oauthClient == null ? 'token' : 'client',
    used: token.lastUsedAt == null ? 'Never used.' : `Used ${ago(token.lastUsedAt, now)}.`,
    lastUsedAt: token.lastUsedAt ?? null,
    which: whichOf(token, alike, now),
    ends: endingOf(token, now),
    meta: [...(twice ? [`Signed in ${signedIn}`] : []), ...metaOf(token, viewer, projects)],
    admin: token.scopes[0] === 'admin',
  };
}

const daysBack = (at: string, now: string) => (epochMs(now) - epochMs(at)) / MS_PER_DAY;

function overOf(token: ApiToken): Over {
  if (token.revokedAt == null) return { token, at: endOf(token), how: 'ran-out' };
  return { token, at: token.revokedAt, how: token.endedBy == null ? 'theirs' : HOW_REVOKED[token.endedBy] };
}

function endedWords({ at, how }: Over, now: string): string {
  const when = ago(at, now);
  switch (how) {
    case 'yours':
      return `You ended it ${when}.`;
    case 'theirs':
      return `It was ended ${when}.`;
    case 'desk':
      return `The desk ended it ${when}. It was used 2 times.`;
    case 'ran-out':
      return `It ran out ${when}.`;
    default:
      return how satisfies never;
  }
}

function lapsedOf(over: readonly Over[], connected: ReadonlySet<string>): Lapsed[] {
  const seen = new Set<string>();
  return over.flatMap(({ token, at, how }) => {
    if (token.oauthClient == null) return [];
    const name = nameOf(token);
    if (seen.has(name)) return [];
    seen.add(name);
    const line = loginLine(name);
    const stopped = how === 'ran-out' || how === 'desk';
    if (!stopped || line === null || connected.has(name)) return [];
    return [{ id: token.id, key: keyOf(token), name, said: saidOf(token), line, at, byDesk: how === 'desk' }];
  });
}

function lastSignOf(token: ApiToken): string {
  return token.lastUsedAt ?? startOf(token);
}

export function connections(
  tokens: readonly ApiToken[],
  viewer: Viewer,
  now: string,
  projects: readonly ProjectName[],
): Connections {
  const own = tokens.filter((token) => isPersonal(token, viewer));
  const current = own
    .filter((token) => !isOver(token, now))
    .sort(
      (left, right) =>
        epochMs(lastSignOf(right)) - epochMs(lastSignOf(left)) || epochMs(startOf(right)) - epochMs(startOf(left)),
    );
  const clients = current.filter((token) => token.oauthClient != null);
  const names = clients.map(nameOf);
  const live = [...clients, ...current.filter((token) => token.oauthClient == null)].map((token) => {
    const alike = current.filter((other) => nameOf(other) === nameOf(token));
    return connectedOf(token, viewer, now, projects, alike);
  });
  const over = own
    .filter((token) => isOver(token, now))
    .map(overOf)
    .sort((left, right) => epochMs(right.at) - epochMs(left.at));
  const lapsed = lapsedOf(over, new Set(names));
  const stopped = new Set(lapsed.map((entry) => entry.key));
  const ended = over
    .filter((entry) => !stopped.has(keyOf(entry.token)) && daysBack(entry.at, now) <= ENDED_SHOWN_DAYS)
    .map((entry) => ({
      id: entry.token.id,
      key: keyOf(entry.token),
      name: nameOf(entry.token),
      said: saidOf(entry.token),
      words: endedWords(entry, now),
    }));
  return { live, ended, lapsed };
}

export type PanelWords = { say: string; sentences: string[]; warn: string | null };

type Subject = 'One' | 'It' | 'They';

const DOES: Record<Subject, string> = {
  One: 'An AI client reads, comments on and moves tickets.',
  It: 'It reads, comments on and moves tickets.',
  They: 'They read, comment on and move tickets.',
};

function actors(live: readonly Connected[]): { who: string | null; one: boolean } {
  const names = live.filter((entry) => entry.kind === 'client').map((entry) => entry.said);
  const tokens = live.length - names.length;
  const counted = names.length > 2 || new Set(names).size < names.length;
  const clients = counted ? [count(names.length, 'AI client')] : names;
  const who = [...clients, ...(tokens > 0 ? [count(tokens, 'token')] : [])];
  return { who: who.length === 0 ? null : list(who), one: live.length === 1 };
}

function headline(lapsed: readonly Lapsed[], who: string | null, one: boolean): string {
  if (lapsed.length > 0) {
    const names = list(lapsed.map((entry) => entry.said));
    return startingSentence(`${names} ${lapsed.length === 1 ? 'has' : 'have'} to sign in again.`);
  }
  if (who === null) return 'No AI client acts as you yet.';
  return startingSentence(`${who} ${one ? 'acts' : 'act'} as you.`);
}

function whyStopped(lapsed: readonly Lapsed[], now: string): string[] {
  const [first, ...rest] = lapsed;
  if (first === undefined) return [];
  if (rest.length > 0) {
    return [lapsed.some((entry) => entry.byDesk) ? 'Their sign-ins ended.' : 'Their sign-ins ran out.'];
  }
  const when = ago(first.at, now);
  return [first.byDesk ? `The desk ended its sign-in ${when}.` : `Its sign-in ran out ${when}.`];
}

function subjectOf(who: string | null, one: boolean, stopped: boolean): Subject {
  if (stopped || who === null) return 'One';
  return one ? 'It' : 'They';
}

function warning(live: readonly Connected[], now: string): string | null {
  const [first] = live
    .filter((entry) => entry.ends.soon)
    .sort((left, right) => epochMs(left.ends.end) - epochMs(right.ends.end));
  if (first === undefined) return null;
  const ends = `${first.said} ends ${until(first.ends.end, now)}${first.ends.unused ? ' without use' : ''}.`;
  return startingSentence(ends);
}

export function panelWords({ live, lapsed }: Connections, role: Viewer['role'], now: string): PanelWords {
  const { who, one } = actors(live);
  const stopped = lapsed.length > 0;
  const subject = subjectOf(who, one, stopped);
  const more = role === 'admin' && (subject === 'One' || live.some((entry) => entry.admin));
  return {
    say: headline(lapsed, who, one),
    sentences: [
      ...whyStopped(lapsed, now),
      DOES[subject],
      ...(more ? [`${subject === 'They' ? 'They' : 'It'} may also change projects, workflow and rules.`] : []),
      'Ticket changes are recorded with your name.',
    ],
    warn: warning(live, now),
  };
}

export function tokenName(typed: string | null, client: ClientId): string {
  if (typed !== null) return typed;
  if (client === 'other') return '';
  return CLIENTS.find((entry) => entry.id === client)?.name ?? '';
}

export type TokenProblems = { name: string | null; days: string | null };

function nameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === '') return 'It needs a name, so you know it later.';
  return trimmed.length > MAX_NAME_LENGTH ? `At most ${MAX_NAME_LENGTH} characters.` : null;
}

function daysProblem(text: string): string | null {
  const trimmed = text.trim();
  const days = Number(trimmed);
  const whole = /^\d+$/.test(trimmed) && days >= 1 && days <= MAX_TTL_DAYS;
  return whole ? null : `A number from 1 to ${MAX_TTL_DAYS}.`;
}

export function refuseToken(name: string, days: string): TokenProblems {
  return { name: nameProblem(name), days: daysProblem(days) };
}

export function tokenRequest(name: string, days: string, member: boolean): NewTokenRequest {
  const request = { name: name.trim(), ttlDays: Number(days.trim()) };
  return member ? { ...request, scopes: ['member'] } : request;
}

export function keepIssued(issued: IssuedToken | null, revokedId: string): IssuedToken | null {
  return issued !== null && issued.token.id === revokedId ? null : issued;
}

export function replaceToken(tokens: readonly ApiToken[], changed: ApiToken): ApiToken[] {
  const known = tokens.some((token) => token.id === changed.id);
  return known ? tokens.map((token) => (token.id === changed.id ? changed : token)) : [...tokens, changed];
}

export function currentId(tokens: readonly ApiToken[], entry: Pick<Connected, 'id' | 'key'>): string {
  return tokens.find((token) => keyOf(token) === entry.key)?.id ?? entry.id;
}

export function endQuestion({ said, which, kind }: Connected): string {
  const told = which === null ? said : `${said}, ${which}`;
  return `End ${told}? ${kind === 'client' ? 'It has to sign in again.' : 'It cannot come back.'}`;
}

export type Awaiting = { client: ClientId; before: readonly string[]; token?: string | null };

export type Pending = Awaiting & { again: boolean };

export type Arrival = { connected: string | null; meanwhile: string | null };

export type Shown = { client: ClientId; byToken: boolean; issued: string | null };

export function awaiting(client: ClientId, live: readonly Connected[], token: string | null = null): Awaiting {
  return { client, before: live.map((entry) => entry.key), token };
}

export function arrival({ client, before, token }: Awaiting, live: readonly Connected[]): Arrival {
  const fresh = live.filter((entry) => entry.kind === 'client' && !before.includes(entry.key));
  const signedIn = client === 'other' ? fresh[0] : fresh.find((entry) => clientOfName(entry.name) === client);
  if (signedIn !== undefined) return { connected: signedIn.said, meanwhile: null };
  const used = live.find((entry) => entry.id === token && entry.lastUsedAt !== null);
  if (used !== undefined)
    return { connected: client === 'other' ? used.said : tokenName(null, client), meanwhile: null };
  return { connected: null, meanwhile: fresh[0]?.said ?? null };
}

export function following(waiting: Pending, live: readonly Connected[], shown: Shown): Pending | null {
  if (waiting.again || arrival(waiting, live).connected !== null) return waiting;
  const { client, byToken, issued } = shown;
  if (byToken && issued === null) return null;
  return { ...waiting, client, token: byToken ? issued : null };
}

const TOKEN_ERRORS = new Map<string, string>(
  Object.entries({
    session_required: 'Only a signed-in browser can make tokens.',
    scope_exceeds_role: 'Your role does not allow those rights.',
    token_not_found: 'That token is gone. Reload the page.',
    invalid_request: `Use a name and 1 to ${MAX_TTL_DAYS} days.`,
  }),
);

export function describeTokenError(error: ApiError): string {
  if (error.kind === 'request_failed') {
    const message = TOKEN_ERRORS.get(error.code);
    if (message !== undefined) return message;
  }
  return describeApiError(error);
}
