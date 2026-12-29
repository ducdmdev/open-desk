import type { ApiError, ErrorSourceScan, ListedErrorSource, SourceKindView, SourceTokenView } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { epochMs } from '@web/format.ts';
import { ago, count, day, lasts, number } from '@web/say.ts';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { Temporal } from 'temporal-polyfill';

export function sourcePath(project: string, key: string): string {
  return `${projectSettingsPath(project, 'sources')}?source=${encodeURIComponent(key)}`;
}

export function newSourcePath(project: string, kind?: string): string {
  const add = kind === undefined ? 'add' : `add=${encodeURIComponent(kind)}`;
  return `${projectSettingsPath(project, 'sources')}?${add}`;
}

type SourceView = { at: 'list' } | { at: 'offers' } | { at: 'new'; kind: string } | { at: 'source'; key: string };

export function sourceViewOf(params: URLSearchParams): SourceView {
  const key = params.get('source');
  if (key !== null) return { at: 'source', key };
  const add = params.get('add');
  if (add === null) return { at: 'list' };
  return add === '' ? { at: 'offers' } : { at: 'new', kind: add };
}

export type Tone = 'calm' | 'warning' | 'danger';

export type Standing = { text: string; tone: Tone };

type Health = ListedErrorSource['health'];

type Seen = Pick<
  ListedErrorSource,
  'health' | 'lastErrorAt' | 'problem' | 'ignored' | 'tokens' | 'issues' | 'createdAt'
>;

type KindSeen = Pick<SourceKindView, 'pulls' | 'heartbeat'> & { fields?: SourceKindView['fields'] | undefined };

const SILENT_COLLECTOR = 'collector_silent';

export function shownHealth(source: Pick<Seen, 'health' | 'problem'>): Health {
  if (source.health === 'off' || source.health === 'broken' || source.health === 'no_token') return source.health;
  return source.problem == null ? source.health : 'failing';
}

type SourceTone = 'good' | 'waiting' | 'warning' | 'problem' | 'off';

export function sourceTone(health: Health): SourceTone {
  if (health === 'healthy') return 'good';
  if (health === 'off') return 'off';
  if (health === 'waiting' || health === 'unknown') return 'waiting';
  if (health === 'no_token') return 'warning';
  return 'problem';
}

const REASONS = [
  ['connection_refused', 'connection refused', 'Nothing accepts connections at this address.'],
  ['name_not_found', 'name not found', 'Check the host name in the address.'],
  ['certificate_invalid', 'certificate not valid', 'The desk does not trust its certificate.'],
  ['network_error', 'no connection', 'The address could not be reached.'],
  ['scan_timeout', 'it took too long', 'It took longer than the desk allows.'],
  ['timeout', 'no answer in time', 'The address did not answer in time.'],
  ['invalid_response', 'a strange answer', 'The address answers, but not as a store.'],
  ['http_error_401', 'it needs a sign-in', 'The desk sends none. Keep the store private.'],
  ['http_error_403', 'it refuses the desk', 'The address answered HTTP 403.'],
  ['http_error_404', 'nothing is there', 'The address answered HTTP 404.'],
  ['traces_window_saturated', 'too many traces', 'A single read cannot take them all.'],
  ['read_stale', 'the desk fell behind', 'The desk did not get to it.'],
  ['scan_exception', 'the desk failed', 'Its log says more.'],
  ['error_source_not_found', 'the source was deleted', 'It was deleted during the read.'],
] as const;

type ReadWhy = { words: string; sentence: string };

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

export function readWhy(code: string): ReadWhy {
  const found = REASONS.find(([ending]) => code.endsWith(ending));
  if (found !== undefined) return { words: found[1], sentence: found[2] };
  const status = /_http_error_(\d{3})$/.exec(code)?.[1];
  if (status !== undefined) return { words: `HTTP ${status}`, sentence: `The address answered HTTP ${status}.` };
  if (code.startsWith('sink_') || code.startsWith('ingest_failed')) {
    return { words: 'storing failed', sentence: 'The desk could not store what it read.' };
  }
  const words = code.replaceAll('_', ' ');
  return { words, sentence: capitalized(words) };
}

function misfit(source: Seen, kind: KindSeen | undefined): string {
  const [issue] = source.issues ?? [];
  if (issue?.path[0] === 'kind') return 'This desk does not know its kind.';
  const name = issue?.path.slice(1).join('.') ?? '';
  const field = kind?.fields?.find((candidate) => candidate.name === name || candidate.name.startsWith(`${name}.`));
  return name === '' || field === undefined ? 'Its settings do not fit.' : `Its ${field.label} does not fit.`;
}

function waits(kind: KindSeen | undefined): boolean {
  return kind?.pulls === true || kind?.heartbeat === true;
}

function limitSentence(kind: KindSeen | undefined): string {
  return `New kinds of error ${waits(kind) ? 'wait' : 'are refused'}.`;
}

function heard(source: Seen): boolean {
  return source.lastErrorAt != null || source.ignored != null;
}

const DAY_MS = 24 * 3_600_000;

const TOKEN_WARNING_DAYS = 14;

const MAX_TOKENS = 2;

export function tokenEnded(token: Pick<SourceTokenView, 'expiresAt'>, now: string): boolean {
  return token.expiresAt != null && epochMs(token.expiresAt) <= epochMs(now);
}

type Lockout = 'ended' | 'locked' | 'none';

function whyMute(source: Seen, now: string): Lockout {
  const tokens = source.tokens ?? [];
  if (tokens.length === 0) return 'none';
  return tokens.every((token) => tokenEnded(token, now)) ? 'ended' : 'locked';
}

const LOCKED_OUT: Record<Lockout, string> = {
  ended: ' Its token has ended.',
  locked: ' Its collector is locked out.',
  none: '',
};

function muteStanding(source: Seen, now: string): Standing {
  const why = whyMute(source, now);
  const yet = why === 'none' && !heard(source) ? ' yet' : '';
  return { text: `Nothing can send to it${yet}.${LOCKED_OUT[why]}`, tone: heard(source) ? 'danger' : 'warning' };
}

function waitingSentence(kind: KindSeen | undefined): string {
  if (kind?.pulls === true) return 'Not read yet.';
  return kind?.heartbeat === true ? 'The collector has not reported yet.' : 'No error yet.';
}

export function neverRead(source: Pick<Seen, 'health' | 'problem' | 'createdAt'>): boolean {
  return source.health === 'waiting' || source.problem?.since === source.createdAt;
}

function failingSentence(source: Seen, now: string): string {
  const { problem } = source;
  if (problem == null) return 'It does not work.';
  const span = lasts(problem.since, now);
  if (problem.code === SILENT_COLLECTOR) return `Silent for ${span}.`;
  const { words } = readWhy(problem.code);
  return neverRead(source) ? `Never read: ${words}.` : `Not read for ${span}: ${words}.`;
}

export function sourceStanding(source: Seen, kind: KindSeen | undefined, now: string): Standing {
  const health = shownHealth(source);
  switch (health) {
    case 'off':
      return { text: 'Switched off. It takes no errors.', tone: 'calm' };
    case 'broken': {
      const lead = kind?.pulls === true ? 'Nothing is read.' : 'It takes no errors.';
      return { text: `${lead} ${misfit(source, kind)}`, tone: 'danger' };
    }
    case 'failing':
      return { text: failingSentence(source, now), tone: 'danger' };
    case 'limited':
      return { text: `60 new tickets in 1 hour. ${limitSentence(kind)}`, tone: 'warning' };
    case 'unknown':
      return { text: 'Nobody can tell. Whoever runs this desk switched reading off.', tone: 'warning' };
    case 'no_token':
      return muteStanding(source, now);
    case 'waiting':
      return { text: waitingSentence(kind), tone: 'calm' };
    case 'healthy': {
      const { lastErrorAt } = source;
      const text = lastErrorAt == null ? 'It works. No error yet.' : `Last error ${ago(lastErrorAt, now)}.`;
      return { text, tone: 'calm' };
    }
    default:
      return health satisfies never;
  }
}

export function sourceHealthSentence(source: Seen, kind: KindSeen | undefined, now: string): string {
  return sourceStanding(source, kind, now).text;
}

type Ignored = NonNullable<ListedErrorSource['ignored']>;

export function ignoringNow(source: Pick<Seen, 'health' | 'problem' | 'lastErrorAt' | 'ignored'>): Ignored | null {
  const { ignored, lastErrorAt } = source;
  if (shownHealth(source) !== 'healthy' || ignored == null) return null;
  return lastErrorAt == null || epochMs(ignored.lastAt) > epochMs(lastErrorAt) ? ignored : null;
}

export function isPublic(source: Pick<ListedErrorSource, 'settings'>): boolean {
  const { origins } = source.settings;
  return Array.isArray(origins) && origins.length > 0;
}

function daysLeft(token: Pick<SourceTokenView, 'expiresAt'>, now: string): number | null {
  return token.expiresAt == null ? null : Math.ceil((epochMs(token.expiresAt) - epochMs(now)) / DAY_MS);
}

function endsSoon(token: Pick<SourceTokenView, 'expiresAt'>, now: string): boolean {
  const left = daysLeft(token, now);
  return left !== null && left <= TOKEN_WARNING_DAYS;
}

function endsIn({ expiresAt }: Pick<SourceTokenView, 'expiresAt'>, now: string): string {
  if (expiresAt == null || epochMs(expiresAt) <= epochMs(now)) return 'has ended';
  if (epochMs(expiresAt) - epochMs(now) < DAY_MS) return `ends in ${lasts(now, expiresAt)}`;
  const days = daysLeft({ expiresAt }, now) ?? 0;
  return days === 1 ? 'ends in 1 day' : `ends in ${number(days)} days`;
}

function endingToken(tokens: readonly SourceTokenView[], now: string): SourceTokenView | null {
  return tokens.find((token) => endsSoon(token, now)) ?? null;
}

export function endingSentence(tokens: readonly SourceTokenView[], now: string): string | null {
  const token = endingToken(tokens, now);
  if (token === null) return null;
  return `${tokens.length > 1 ? token.prefix : 'Its token'} ${endsIn(token, now)}.`;
}

export function unusedToken(tokens: readonly SourceTokenView[], now: string): SourceTokenView | null {
  return tokens.find((token) => !tokenEnded(token, now) && token.lastUsedAt == null) ?? null;
}

export function hasRoomForToken(tokens: readonly SourceTokenView[], now: string): boolean {
  const working = tokens.filter((token) => !tokenEnded(token, now)).length;
  return working - (unusedToken(tokens, now) === null ? 0 : 1) < MAX_TOKENS;
}

export function replacesSentence(unused: SourceTokenView | null): string {
  return unused === null ? 'It works' : `It replaces ${unused.prefix}, which nobody used, and works`;
}

type TokenTerm = { days: number | null; name: string };

export function expiryIn(days: number | null, now: string): string | null {
  return days === null
    ? null
    : Temporal.Instant.from(now)
        .add({ hours: 24 * days })
        .toString();
}

export function tokenTerms(endless: boolean, now: string): TokenTerm[] {
  const bounded = [30, 90, 365].map((days) => {
    const span = days === 365 ? '1 year' : `${days} days`;
    return { days, name: `${span}, until ${day(expiryIn(days, now) ?? now, now)}` };
  });
  return endless ? [{ days: null, name: 'Until you revoke it' }, ...bounded] : bounded;
}

export function tokenSentence(token: SourceTokenView, now: string): string {
  const used = token.lastUsedAt == null ? 'Never used.' : `Used ${ago(token.lastUsedAt, now)}.`;
  const end = token.expiresAt == null || endsSoon(token, now) ? '' : ` Ends ${day(token.expiresAt, now)}.`;
  return `${used} Made ${day(token.createdAt, now)}.${end}`;
}

export function lateSentences(token: SourceTokenView, now: string): [string, string] | null {
  if (!endsSoon(token, now)) return null;
  const then = tokenEnded(token, now)
    ? 'Errors sent with it are refused.'
    : 'Give your program a new token before then.';
  return [`It ${endsIn(token, now)}.`, then];
}

export type PanelWarning =
  | { about: 'limit'; waits: boolean }
  | { about: 'source'; before: string; key: string; name: string; after: string }
  | { about: 'reading' };

type SourcesPanel = { say: string; warn: PanelWarning | null };

type Group = { sources: readonly ListedErrorSource[]; total: number };

function howMany({ sources, total }: Group, one: string, several: string): string {
  if (total === 1) return `It ${one}.`;
  return `${number(sources.length)} ${sources.length === 1 ? one : several}.`;
}

function failingSay(sad: Group): string {
  const { sources, total } = sad;
  if (total === 1) return 'It does not work.';
  if (sources.length === total) return total === 2 ? 'Neither works.' : 'None works.';
  return `${number(sources.length)} ${sources.length === 1 ? 'does' : 'do'} not work.`;
}

function working(total: number): string {
  if (total === 1) return 'It works.';
  return total === 2 ? 'Both work.' : 'All work.';
}

function stateSay(sources: readonly ListedErrorSource[]): string {
  const total = sources.length;
  const of = (...healths: Health[]): Group => ({
    sources: sources.filter((source) => healths.includes(shownHealth(source))),
    total,
  });
  const sad = of('failing', 'broken');
  if (sad.sources.length > 0) return failingSay(sad);
  const unread = of('unknown');
  if (unread.sources.length > 0) return howMany(unread, 'is not read now', 'are not read now');
  const mute = of('no_token');
  if (mute.sources.length > 0) {
    const none = mute.sources.some((source) => (source.tokens ?? []).length > 0) ? 'no working token' : 'no token';
    return howMany(mute, `has ${none}`, `have ${none}`);
  }
  const waiting = of('waiting');
  if (waiting.sources.length > 0) return howMany(waiting, 'waits for the first error', 'wait for the first error');
  const off = of('off');
  if (off.sources.length > 0) return howMany(off, 'is off', 'are off');
  return working(total);
}

function sadWarning(source: ListedErrorSource, now: string): PanelWarning {
  const lead = { about: 'source' as const, before: '', key: source.key, name: source.displayName };
  if (shownHealth(source) === 'broken') return { ...lead, after: ' has a setting that does not fit.' };
  const { problem } = source;
  if (problem?.code === SILENT_COLLECTOR) {
    return { ...lead, after: ` has been silent for ${lasts(problem.since, now)}.` };
  }
  if (problem != null && neverRead(source)) return { ...lead, after: ' was never read.' };
  const span = problem == null ? '' : ` for ${lasts(problem.since, now)}`;
  return { ...lead, after: ` could not be read${span}.` };
}

function tokenWarning(source: ListedErrorSource, now: string): PanelWarning[] {
  const health = shownHealth(source);
  const tokens = source.tokens ?? [];
  const token = health === 'off' || health === 'no_token' ? null : endingToken(tokens, now);
  if (token === null) return [];
  const before = tokens.length > 1 ? 'A token of ' : 'The token of ';
  const after = ` ${endsIn(token, now)}.`;
  return [{ about: 'source', before, key: source.key, name: source.displayName, after }];
}

function panelWarning(sources: readonly ListedErrorSource[], now: string): PanelWarning | null {
  const sad = sources.find((source) => ['failing', 'broken'].includes(shownHealth(source)));
  if (sad !== undefined) return sadWarning(sad, now);
  if (sources.some((source) => shownHealth(source) === 'unknown')) return { about: 'reading' };
  return sources.flatMap((source) => tokenWarning(source, now))[0] ?? null;
}

export function sourcesPanel(
  sources: readonly ListedErrorSource[],
  kinds: readonly SourceKindView[],
  now: string,
): SourcesPanel {
  const loud = sources.find((source) => shownHealth(source) === 'limited');
  if (loud !== undefined) {
    const kind = kinds.find((candidate) => candidate.kind === loud.kind);
    return { say: `${loud.displayName} opened 60 tickets in 1 hour.`, warn: { about: 'limit', waits: waits(kind) } };
  }
  return {
    say: `${count(sources.length, 'error source')}. ${stateSay(sources)}`,
    warn: panelWarning(sources, now),
  };
}

export type SourceStory = {
  say: string;
  sub: string | null;
  dropped: Ignored | null;
  limit: boolean;
  ending: string | null;
};

type Named = ListedErrorSource;

const BARE = { dropped: null, limit: false, ending: null };

function failingStory(source: Named, now: string): SourceStory {
  const name = source.displayName;
  const { problem } = source;
  if (problem?.code === SILENT_COLLECTOR) {
    const say = `${name} has been silent for ${lasts(problem.since, now)}.`;
    return { ...BARE, say, sub: 'The log of the collector says why.' };
  }
  const span = problem == null ? '' : ` for ${lasts(problem.since, now)}`;
  const say = problem != null && neverRead(source) ? `${name} was never read.` : `${name} could not be read${span}.`;
  return { ...BARE, say, sub: problem == null ? null : capitalized(readWhy(problem.code).words) };
}

const MUTE_WORDS: Record<Lockout, string> = {
  ended: 'Its token has ended.',
  locked: 'Its collector is locked out.',
  none: 'It has no token.',
};

function waitingStory(kind: KindSeen | undefined, reading: boolean, ending: string | null): SourceStory {
  if (kind?.pulls === true) {
    return { ...BARE, say: reading ? 'The desk reads it now.' : 'It was not read yet.', sub: null };
  }
  if (kind?.heartbeat === true) {
    return { ...BARE, say: 'Waiting for the collector.', sub: 'It reports as soon as it runs.', ending };
  }
  return { ...BARE, say: 'Waiting for the first error.', sub: 'Its ticket appears here.', ending };
}

export function sourceStory(source: Named, kind: KindSeen | undefined, now: string, reading: boolean): SourceStory {
  const name = source.displayName;
  const health = shownHealth(source);
  const ending = endingSentence(source.tokens ?? [], now);
  switch (health) {
    case 'off':
      return { ...BARE, say: `${name} is off.`, sub: 'It takes no errors.' };
    case 'broken': {
      const say = kind?.pulls === true ? `Nothing is read from ${name}.` : `${name} takes no errors.`;
      return { ...BARE, say, sub: misfit(source, kind) };
    }
    case 'failing':
      return failingStory(source, now);
    case 'limited':
      return { ...BARE, say: `${name} opened 60 tickets in 1 hour.`, sub: limitSentence(kind), limit: true };
    case 'unknown':
      return { ...BARE, say: `Nobody can tell whether ${name} works.`, sub: 'This desk reads no stores now.' };
    case 'no_token': {
      const why = whyMute(source, now);
      const yet = why === 'none' && !heard(source) ? ' yet' : '';
      return { ...BARE, say: `Nothing can send to ${name}${yet}.`, sub: MUTE_WORDS[why] };
    }
    case 'waiting':
      return waitingStory(kind, reading, ending);
    case 'healthy': {
      const { lastErrorAt } = source;
      const sub = lastErrorAt == null ? 'No error yet.' : `Last error ${ago(lastErrorAt, now)}.`;
      return { say: `${name} works.`, sub, dropped: ignoringNow(source), limit: false, ending };
    }
    default:
      return health satisfies never;
  }
}

type StreamReport = ErrorSourceScan['sources'][number];

export type ScanView = { failed: boolean; lines: string[] };

function readWords(report: StreamReport): string {
  if (report.status === 'error') {
    return report.error == null ? 'the read failed.' : `${readWhy(report.error).words}.`;
  }
  if (report.read === 0) return 'nothing new.';
  return [
    `${count(report.read, 'error')} read.`,
    report.ignored > 0 ? `${number(report.ignored)} dropped by a rule.` : null,
    report.rejected > 0 ? `${number(report.rejected)} refused.` : null,
    report.failed > 0 ? `${number(report.failed)} not stored.` : null,
    report.truncated ? 'There is more to read.' : null,
    report.limited === true ? 'New kinds of error wait.' : null,
  ]
    .filter((part) => part !== null)
    .join(' ');
}

function streamName(report: StreamReport): string {
  return `${report.source.charAt(0).toUpperCase()}${report.source.slice(1)}`;
}

export function describeScan(scan: ErrorSourceScan): ScanView {
  if (scan.sources.length === 0) return { failed: true, lines: ['Nothing was read. It has no store.'] };
  return {
    failed: scan.sources.some((report) => report.status === 'error' || report.failed > 0),
    lines: scan.sources.map((report) => `${streamName(report)}: ${readWords(report)}`),
  };
}

const SOURCE_MESSAGES = new Map<string, string>(
  Object.entries({
    error_source_key_taken: 'This key is already used by an error source. A key is unique in the whole desk.',
    error_source_not_found: 'This error source is gone.',
    project_not_found: 'This project is gone.',
    error_source_disabled: 'It is switched off. Switch it on first.',
    error_source_broken: 'Its settings do not fit. Save them first.',
    not_supported: 'The desk does not read this kind.',
    scan_in_progress: 'A read is running already.',
    scan_not_configured: 'This desk reads no stores.',
    too_many_source_tokens: 'It has 2 tokens. Revoke a token to make another.',
    token_not_found: 'This token is gone.',
    error_source_changed: 'Somebody else saved this first.',
    collector_unavailable: 'The collector is locked out. Let it in under People.',
  }),
);

export function describeSourceError(error: ApiError): string {
  if (
    error.kind === 'request_failed' &&
    error.code === 'error_source_key_taken' &&
    error.detail?.reason === 'retired'
  ) {
    return 'This key was used before. It is never free again.';
  }
  if (error.kind !== 'request_failed') return describeApiError(error);
  return SOURCE_MESSAGES.get(error.code) ?? describeApiError(error);
}
