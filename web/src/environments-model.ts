import type {
  ApiError,
  ClosingTickets,
  TrackedEnvironment,
  TrackedEnvironmentInput,
  WorkflowStatus,
} from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { namedTickets } from '@web/move-matching-model.ts';
import { UNREADABLE } from '@web/repositories-model.ts';
import { ago, count, lasts, list, number, partOf, type Shares } from '@web/say.ts';
import { isRepoSlug } from '@web/settings-model.ts';

export const CLOSES = ':closes';

const ENVIRONMENT_LIMITS = { environments: 20, key: 64, name: 64, versionUrl: 2048, versionField: 64 };

const KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MINUTES_PATTERN = /^\d+(?:\.\d+)?$/;
const MS_PER_MINUTE = 60_000;
const MIN_ASK_MS = 60_000;
const MAX_MS = 86_400_000;
const DEFAULT_FIELD = 'appVersion';
const DEFAULT_ASK_MS = 300_000;
const DEFAULT_GRACE_MS = 600_000;

export type MissingField = NonNullable<TrackedEnvironment['lastPollMissing']>;

export type Place = TrackedEnvironmentInput & {
  lastPolledAt: string | null;
  lastPollError: string | null;
  lastPollMissing: MissingField | null;
  lastVersion: string | null;
  lastGoodAt: string | null;
};

export type Goals = { deployed: { key: string; name: string }[]; closed: string };

export function placesOf(environments: readonly TrackedEnvironment[]): Place[] {
  return [...environments]
    .sort((left, right) => left.position - right.position)
    .map((environment) => ({
      key: environment.key,
      name: environment.name,
      versionUrl: environment.versionUrl ?? null,
      versionField: environment.versionField,
      repo: environment.repo,
      isClosing: environment.isClosing,
      statusKey: environment.statusKey ?? null,
      graceMs: environment.graceMs,
      pollIntervalMs: environment.pollIntervalMs,
      enabled: environment.enabled,
      lastPolledAt: environment.lastPolledAt ?? null,
      lastPollError: environment.lastPollError || null,
      lastPollMissing: environment.lastPollMissing ?? null,
      lastVersion: environment.lastVersion ?? null,
      lastGoodAt: environment.lastGoodAt ?? null,
    }));
}

export function inputOf(place: Place): TrackedEnvironmentInput {
  const { key, name, versionUrl, versionField, repo, isClosing, statusKey, graceMs, pollIntervalMs, enabled } = place;
  return { key, name, versionUrl, versionField, repo, isClosing, statusKey, graceMs, pollIntervalMs, enabled };
}

export function blankPlace(repo: string): Place {
  return {
    key: '',
    name: '',
    versionUrl: null,
    versionField: DEFAULT_FIELD,
    repo,
    isClosing: false,
    statusKey: null,
    graceMs: DEFAULT_GRACE_MS,
    pollIntervalMs: DEFAULT_ASK_MS,
    enabled: true,
    lastPolledAt: null,
    lastPollError: null,
    lastPollMissing: null,
    lastVersion: null,
    lastGoodAt: null,
  };
}

function isCloseTarget(status: WorkflowStatus): boolean {
  return (
    status.category === 'done' && status.lifecycleRole === null && (status.boardVisibility ?? 'column') === 'column'
  );
}

export function goalsOf(statuses: readonly WorkflowStatus[]): Goals {
  const ordered = [...statuses].sort((left, right) => left.position - right.position);
  const targets = ordered.filter(isCloseTarget);
  return {
    deployed: ordered.filter((status) => status.lifecycleRole === 'deployed').map(({ key, name }) => ({ key, name })),
    closed: (targets.find((status) => status.isTerminal) ?? targets[0])?.name ?? 'Closed',
  };
}

export function goalOf(place: Place): string {
  return place.isClosing ? CLOSES : (place.statusKey ?? '');
}

function statusName(goals: Goals, key: string): string {
  return goals.deployed.find((status) => status.key === key)?.name ?? key;
}

export function goalName(place: Place, goals: Goals): string {
  if (place.isClosing) return 'Closes tickets';
  return place.statusKey === null ? 'nowhere' : statusName(goals, place.statusKey);
}

export function goalFor(key: string, goals: Goals): string {
  return goals.deployed.find((status) => status.key === `ready-on-${key}`)?.key ?? '';
}

export function lead(places: readonly Place[], key: string, to: string): Place[] {
  return places.map((place) => {
    if (place.key === key) {
      return { ...place, isClosing: to === CLOSES, statusKey: to === CLOSES || to === '' ? null : to };
    }
    return to === CLOSES ? { ...place, isClosing: false } : place;
  });
}

function withAt(places: readonly Place[], at: number, place: Place): Place[] {
  return [...places.slice(0, at), place, ...places.slice(at)];
}

export function inserted(places: readonly Place[], place: Place): Place[] {
  const closing = places.findIndex((entry) => entry.isClosing);
  return withAt(places, closing === -1 ? places.length : closing, place);
}

export function movedBy(places: readonly Place[], key: string, by: number): Place[] | null {
  const from = places.findIndex((place) => place.key === key);
  const to = from + by;
  const moving = places[from];
  if (moving === undefined || by === 0 || to < 0 || to >= places.length) return null;
  return withAt(
    places.filter((place) => place.key !== key),
    to,
    moving,
  );
}

export function stoppedName(before: readonly Place[], after: readonly Place[]): string | null {
  const was = before.find((place) => place.isClosing);
  return was !== undefined && after.some((place) => place.isClosing && place.key !== was.key) ? was.name : null;
}

export type PlaceValues = {
  name: string;
  key: string;
  url: string;
  field: string;
  repo: string;
  to: string;
  ask: string;
  grace: string;
};

export const VALUE_NAMES: Record<keyof PlaceValues, string> = {
  name: 'Name',
  key: 'Key',
  url: 'Address',
  field: 'Field',
  repo: 'Repository',
  to: 'Status',
  ask: 'Timing',
  grace: 'Timing',
};

function minutesText(ms: number): string {
  return String(ms / MS_PER_MINUTE);
}

function milliseconds(text: string): number {
  const trimmed = text.trim();
  return MINUTES_PATTERN.test(trimmed) ? Math.round(Number(trimmed) * MS_PER_MINUTE) : Number.NaN;
}

export function valuesOf(place: Place): PlaceValues {
  return {
    name: place.name,
    key: place.key,
    url: place.versionUrl ?? '',
    field: place.versionField,
    repo: place.repo,
    to: goalOf(place),
    ask: minutesText(place.pollIntervalMs),
    grace: minutesText(place.graceMs),
  };
}

export function builtPlace(base: Place, values: PlaceValues): Place {
  const url = values.url.trim();
  return {
    ...base,
    name: values.name.trim(),
    key: values.key.trim(),
    versionUrl: url === '' ? null : url,
    versionField: values.field.trim(),
    repo: values.repo,
    pollIntervalMs: milliseconds(values.ask),
    graceMs: milliseconds(values.grace),
  };
}

const COMPARED: Record<keyof PlaceValues, (text: string) => string | number> = {
  name: (text) => text.trim(),
  key: (text) => text.trim(),
  url: (text) => text.trim(),
  field: (text) => text.trim(),
  repo: (text) => text,
  to: (text) => text,
  ask: (text) => milliseconds(text),
  grace: (text) => milliseconds(text),
};

const VALUE_KEYS: readonly (keyof PlaceValues)[] = ['name', 'key', 'url', 'field', 'repo', 'to', 'ask', 'grace'];

export function changedValues(base: PlaceValues, draft: PlaceValues): (keyof PlaceValues)[] {
  return VALUE_KEYS.filter((key) => !Object.is(COMPARED[key](base[key]), COMPARED[key](draft[key])));
}

export function applied(
  places: readonly Place[],
  key: string,
  values: PlaceValues,
  changed: readonly (keyof PlaceValues)[],
): Place[] {
  const next = places.map((place) => {
    if (place.key !== key) return place;
    const own = builtPlace(place, values);
    return {
      ...place,
      ...(changed.includes('name') ? { name: own.name } : {}),
      ...(changed.includes('url') ? { versionUrl: own.versionUrl } : {}),
      ...(changed.includes('field') ? { versionField: own.versionField } : {}),
      ...(changed.includes('repo') ? { repo: own.repo } : {}),
      ...(changed.includes('ask') ? { pollIntervalMs: own.pollIntervalMs } : {}),
      ...(changed.includes('grace') ? { graceMs: own.graceMs } : {}),
    };
  });
  return changed.includes('to') ? lead(next, key, values.to) : next;
}

type Wrong = { key: string; field: keyof PlaceValues; text: string };

function isPlainHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

const withinMs = (value: number, least: number) => Number.isInteger(value) && value >= least && value <= MAX_MS;

const WRONG = {
  name: `It needs a name of at most ${ENVIRONMENT_LIMITS.name} characters.`,
  key: `Small letters, digits and single dashes, at most ${ENVIRONMENT_LIMITS.key}.`,
  twice: 'Another environment has this key.',
  url: 'Start with http:// or https://, without a password.',
  unasked: 'The desk needs an address to ask.',
  field: 'Name the field, for example appVersion.',
  repo: 'Choose the repository it runs.',
  ask: 'Between 1 and 1,440 minutes.',
  grace: 'Between 0 and 1,440 minutes.',
  alone: 'The only environment has to close tickets.',
  many: `A project has at most ${ENVIRONMENT_LIMITS.environments} environments.`,
};

const notHeld = (repo: string) => `${repo} is not in this project.`;

const anotherCloses = (closed: string) => `Choose ${closed} at another environment first.`;

function ownWrongs(place: Place, earlier: readonly Place[], repos: readonly string[]): Wrong[] {
  const found: Wrong[] = [];
  const refuse = (field: keyof PlaceValues, wrong: boolean, text: string) => {
    if (wrong && !found.some((entry) => entry.field === field)) found.push({ key: place.key, field, text });
  };
  const { versionUrl } = place;
  refuse('name', place.name === '' || place.name.length > ENVIRONMENT_LIMITS.name, WRONG.name);
  refuse('key', place.key.length > ENVIRONMENT_LIMITS.key || !KEY_PATTERN.test(place.key), WRONG.key);
  const tooLong = versionUrl !== null && versionUrl.length > ENVIRONMENT_LIMITS.versionUrl;
  refuse('url', versionUrl !== null && (tooLong || !isPlainHttpUrl(versionUrl)), WRONG.url);
  refuse('url', place.enabled && versionUrl === null, WRONG.unasked);
  const field = place.versionField;
  refuse('field', field === '' || field.length > ENVIRONMENT_LIMITS.versionField, WRONG.field);
  refuse('repo', (place.enabled || place.repo !== '') && !isRepoSlug(place.repo), WRONG.repo);
  refuse('ask', !withinMs(place.pollIntervalMs, MIN_ASK_MS), WRONG.ask);
  refuse('grace', !withinMs(place.graceMs, 0), WRONG.grace);
  refuse(
    'key',
    earlier.some((entry) => entry.key === place.key),
    WRONG.twice,
  );
  const held = repos.some((repo) => repo.toLowerCase() === place.repo.toLowerCase());
  refuse('repo', place.repo !== '' && !held, notHeld(place.repo));
  return found;
}

export function wrongs(places: readonly Place[], repos: readonly string[], goals: Goals): Wrong[] {
  const found = places.flatMap((place, index) => ownWrongs(place, places.slice(0, index), repos));
  const many = places[ENVIRONMENT_LIMITS.environments];
  if (many !== undefined) found.push({ key: many.key, field: 'name', text: WRONG.many });
  const closing = places.filter((place) => place.isClosing);
  const asked = places.find((place) => place.enabled);
  const unclosed = asked !== undefined && closing[0]?.enabled !== true;
  const target = closing[1] ?? closing[0] ?? asked;
  if ((closing.length > 1 || unclosed) && target !== undefined) {
    const text = places.length === 1 ? WRONG.alone : anotherCloses(goals.closed);
    found.push({ key: target.key, field: 'to', text });
  }
  return found;
}

export function fieldErrors(found: readonly Wrong[], key: string): Partial<Record<keyof PlaceValues, string>> {
  const errors: Partial<Record<keyof PlaceValues, string>> = {};
  for (const wrong of found) {
    if (wrong.key === key || wrong.field === 'to') errors[wrong.field] ??= wrong.text;
  }
  return errors;
}

export function problemWith(places: readonly Place[], acted: string, wrong: Wrong): string {
  const other = wrong.key === acted ? undefined : places.find((place) => place.key === wrong.key);
  return other === undefined ? wrong.text : `${other.name || other.key}: ${wrong.text}`;
}

const REASONS = new Map([
  ['timeout', 'no answer in time'],
  ['network', 'no connection'],
  ['connection_refused', 'connection refused'],
  ['name_not_found', 'name not found'],
  ['certificate_invalid', 'certificate not valid'],
  ['not_json', 'not JSON'],
  ['field_missing', 'field missing'],
  ['too_large', 'answer too long'],
  ['not_a_version', 'no x.y.z version'],
  ['backend_unreachable', 'backend not reached'],
  ['backend_unconfigured', 'backend unknown'],
  ['backend_differs', 'backend runs another version'],
  ['backend_not_a_version', 'backend reports no version'],
]);

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

export function whyNot(code: string, missing: MissingField | null = null): string {
  const status = /^http_(\d{3})$/.exec(code)?.[1];
  if (status !== undefined) return `it answered HTTP ${status}`;
  if (code === 'field_missing' && missing !== null) {
    return missing.present ? `its field ${missing.field} holds no version` : `it has no field ${missing.field}`;
  }
  return REASONS.get(code) ?? 'the desk failed';
}

function fieldsThere(missing: MissingField | null): string {
  if (missing === null || missing.present || missing.found.length === 0) return '';
  const names = missing.more ? `${missing.found.join(', ')} and more` : list(missing.found);
  return ` It has ${names}.`;
}

export function reasonSaid(code: string, missing: MissingField | null): string {
  return `${whyNot(code, missing)}.${fieldsThere(missing)}`;
}

export function notRead(code: string, missing: MissingField | null, span: string): string {
  const why = reasonSaid(code, missing);
  return /^its? /.test(why) ? `Not read${span}. ${capitalized(why)}` : `Not read${span}: ${why}`;
}

type Standing = { tone: 'calm' | 'bad'; text: string };

export function standing(place: Place, app: boolean, now: string): Standing | null {
  const { enabled, versionUrl, lastPollError, lastPollMissing, lastGoodAt, lastVersion } = place;
  if (!enabled) {
    if (versionUrl === null) return { tone: 'calm', text: 'Paused. It has no address yet.' };
    return { tone: 'calm', text: app ? 'Paused. Its tickets wait.' : 'Paused.' };
  }
  if (lastPollError !== null) {
    const since = lastGoodAt === null ? '' : ` for ${lasts(lastGoodAt, now)}`;
    const ran = lastVersion === null ? '' : ` It ran ${lastVersion}.`;
    return { tone: 'bad', text: `${notRead(lastPollError, lastPollMissing, since)}${ran}` };
  }
  if (lastVersion !== null) return { tone: 'calm', text: `Runs ${lastVersion}.` };
  return app ? { tone: 'calm', text: 'Not read yet.' } : null;
}

export function readLine(place: Place, now: string): string | null {
  if (!place.enabled || place.lastPolledAt === null) return null;
  return `${place.lastPollError === null ? 'Read' : 'Asked'} ${ago(place.lastPolledAt, now)}`;
}

export const NO_APP = {
  say: 'This desk reads nothing from GitHub.',
  sub: 'So no release moves a ticket. Whoever runs the desk sets up a GitHub App.',
};

const unread = (place: Place) => place.enabled && place.lastPollError !== null;

const PAUSED: Shares = { one: 'is paused', many: 'are paused', both: 'Both are paused', all: 'All are paused' };

export function askedEvery(minutes: string): string {
  if (minutes.trim() === '') return '';
  const hours = Number(minutes) / 60;
  return hours >= 1 && Number.isInteger(hours) ? `Asked every ${number(hours)} h.` : `Asked every ${minutes} min.`;
}

function listSentence(places: readonly Place[]): string {
  const total = places.length;
  const bad = places.filter(unread).length;
  if (bad > 0) return partOf(bad, total, UNREADABLE);
  const off = places.filter((place) => !place.enabled).length;
  if (off > 0) return partOf(off, total, PAUSED);
  const closing = places.find((place) => place.isClosing);
  return `${total === 1 ? 'It' : (closing?.name ?? 'None')} closes tickets.`;
}

type Warned = { key: string; name: string; rest: string };

type EnvironmentsSaid = { say: string; sub: string | null; warn: Warned | null };

function failedFor(place: Place, now: string): string {
  return place.lastGoodAt === null ? 'was never read.' : `could not be read for ${lasts(place.lastGoodAt, now)}.`;
}

export function environmentsSaid(places: readonly Place[], app: boolean, now: string): EnvironmentsSaid {
  if (!app) return { say: NO_APP.say, sub: NO_APP.sub, warn: null };
  const [worst] = places.filter(unread);
  return {
    say: `${count(places.length, 'environment')}. ${listSentence(places)}`,
    sub: null,
    warn: worst === undefined ? null : { key: worst.key, name: worst.name, rest: ` ${failedFor(worst, now)}` },
  };
}

export function newSaid(project: string, places: readonly Place[]): { say: string; sub: string } {
  const closing = places.find((place) => place.isClosing);
  return {
    say: `${project} gets an environment.`,
    sub: closing === undefined ? 'It comes last.' : `A fix passes it before ${closing.name}.`,
  };
}

export function oneSaid(place: Place, app: boolean, now: string): { say: string; sub: string | null } {
  const { name, enabled, lastPollError, lastPollMissing, lastVersion, lastPolledAt } = place;
  if (!enabled) return { say: `${name} is paused.`, sub: app ? 'Its tickets wait.' : null };
  if (lastPollError !== null) {
    const ran = lastVersion === null ? '' : ` It ran ${lastVersion}.`;
    const why = capitalized(reasonSaid(lastPollError, lastPollMissing));
    return { say: `${name} ${failedFor(place, now)}`, sub: `${why}${ran}` };
  }
  if (lastVersion === null) return { say: `${name} was not read yet.`, sub: app ? 'That takes a minute.' : null };
  const read = lastPolledAt === null ? null : `Read ${ago(lastPolledAt, now)}.`;
  return { say: `${name} runs ${lastVersion}.`, sub: read };
}

export function stoppedToo(stopped: string | null): string {
  return stopped === null ? '' : ` ${stopped} then closes no tickets.`;
}

export function closedSentence(total: number): string {
  return total === 0 ? '' : ` ${count(total, 'ticket')} closed.`;
}

export function goalSaid(before: readonly Place[], after: readonly Place[], key: string, goals: Goals): string {
  const place = after.find((entry) => entry.key === key);
  if (place === undefined) return 'Saved.';
  if (place.isClosing) {
    const stopped = stoppedName(before, after);
    return `${place.name} closes tickets now.${stopped === null ? '' : ` ${stopped} no longer does.`}`;
  }
  if (place.statusKey === null) return `${place.name} moves no tickets.`;
  return `${place.name} moves tickets to ${statusName(goals, place.statusKey)} now.`;
}

export function stepsTo(places: readonly Place[], key: string, before: string | null): number {
  const from = places.findIndex((place) => place.key === key);
  const to = before === null ? places.length : places.findIndex((place) => place.key === before);
  if (from < 0 || to < 0) return 0;
  return (to > from ? to - 1 : to) - from;
}

export function orderSaid(name: string, at: number): string {
  return `${name} is number ${number(at)} now.`;
}

export function switchSaid(name: string, on: boolean, app: boolean): string {
  if (!on) return `${name} is paused.`;
  return `${name} is ${app ? 'asked' : 'on'} again.`;
}

export function addedSaid(name: string, closed: number): string {
  return `${name} is added.${closedSentence(closed)}`;
}

export function savedSaid(name: string, stopped: string | null, closed: number): string {
  const said = stopped === null ? `${name} is saved.` : `${name} closes tickets now. ${stopped} no longer does.`;
  return `${said}${closedSentence(closed)}`;
}

export function removedSaid(name: string): string {
  return `${name} is removed.`;
}

export function heldSaid(name: string, held: ClosingTickets | undefined): string {
  if (held === undefined || held.count === 0) return `${name} has to stay. Tickets have a fix there.`;
  const has = held.count === 1 ? 'has' : 'have';
  return `${name} has to stay. ${count(held.count, 'ticket')} ${has} a fix there: ${namedTickets(held)}.`;
}

export type EnvironmentRefusal = { field: keyof PlaceValues | null; message: string };

const SERVER_REASONS = new Map<string, EnvironmentRefusal>([
  ['invalid_key', { field: 'key', message: WRONG.key }],
  ['duplicate_key', { field: 'key', message: WRONG.twice }],
  ['invalid_url', { field: 'url', message: WRONG.url }],
  ['enabled_without_url', { field: 'url', message: WRONG.unasked }],
  ['invalid_repo', { field: 'repo', message: WRONG.repo }],
  ['invalid_grace', { field: 'grace', message: WRONG.grace }],
  ['invalid_interval', { field: 'ask', message: WRONG.ask }],
  ['closing_has_status', { field: 'to', message: 'A closing environment has no status.' }],
  ['status_not_deployed', { field: 'to', message: 'That status no longer means Deployed.' }],
]);

const OTHER_REFUSALS = new Map([
  ['project_not_found', 'This project is gone.'],
  ['project_changed', 'Somebody else saved this first. Try again.'],
]);

export function environmentRefusal(error: ApiError, closed: string): EnvironmentRefusal {
  if (error.kind !== 'request_failed') return { field: null, message: describeApiError(error) };
  const { code, detail } = error;
  if (code === 'invalid_release_environments') {
    const reason = detail?.reason;
    const closing: EnvironmentRefusal = { field: 'to', message: anotherCloses(closed) };
    const known = reason === 'closing_count' ? closing : SERVER_REASONS.get(reason ?? '');
    return known ?? { field: null, message: 'The desk refused these environments.' };
  }
  if (code === 'repo_not_in_project') {
    const [repo] = detail?.repos ?? [];
    return { field: 'repo', message: notHeld(repo ?? 'A repository') };
  }
  const said = OTHER_REFUSALS.get(code);
  return { field: null, message: said ?? describeApiError(error) };
}

const READ_REFUSALS = new Map([
  ['read_in_progress', 'A read is running already.'],
  ['environment_paused', 'It is paused.'],
  ['version_url_missing', 'It has no address.'],
  ['environment_changed', 'It changed meanwhile. Try again.'],
  ['read_not_configured', 'This desk asks no address.'],
  ['environment_not_found', 'It is gone.'],
]);

export function readRefusal(error: ApiError): string {
  const known = error.kind === 'request_failed' ? READ_REFUSALS.get(error.code) : undefined;
  return known ?? describeApiError(error);
}

export function readSaid(place: Place): { ok: boolean; text: string } {
  if (place.lastPollError !== null) {
    return { ok: false, text: `${place.name}: ${reasonSaid(place.lastPollError, place.lastPollMissing)}` };
  }
  if (place.lastVersion === null) return { ok: false, text: `${place.name} named no version.` };
  return { ok: true, text: `${place.name} runs ${place.lastVersion}.` };
}

export const USUAL = [
  {
    key: 'production',
    name: 'Production',
    label: 'Production',
    host: 'shop.example.com',
    hint: 'Tickets close when their fix runs here.',
  },
  { key: 'staging', name: 'Staging', label: 'Staging, if you have one', host: 'staging.shop.example.com', hint: null },
  { key: 'dev', name: 'Dev', label: 'Dev, if you have one', host: 'dev.shop.example.com', hint: null },
] as const;

export type StartValues = { production: string; staging: string; dev: string; repo: string; field: string };

const FROM_THE_FIRST = [USUAL[2], USUAL[1], USUAL[0]] as const;

export function startPlaces(values: StartValues, goals: Goals): Place[] {
  return FROM_THE_FIRST.filter((entry) => entry.key === 'production' || values[entry.key].trim() !== '').map(
    (entry) => {
      const url = values[entry.key].trim();
      const closes = entry.key === 'production';
      return {
        ...blankPlace(values.repo),
        key: entry.key,
        name: entry.name,
        versionUrl: url === '' ? null : url,
        versionField: values.field.trim(),
        isClosing: closes,
        statusKey: closes ? null : goalFor(entry.key, goals) || null,
      };
    },
  );
}

export function startSaid(places: readonly Place[], app: boolean): string {
  const [first] = places;
  const done = app ? 'asked now' : 'added';
  if (places.length === 1 && first !== undefined) return `${first.name} is ${done}.`;
  return `${count(places.length, 'environment')} are ${done}.`;
}

export function keyFrom(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, ENVIRONMENT_LIMITS.key);
}
