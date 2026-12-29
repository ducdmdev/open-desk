import type {
  LifecycleEnvironment,
  TicketActivity,
  TicketDetail,
  TicketLifecycle,
  TicketLink,
  Workflow,
} from '@web/api.ts';
import { linkLabel, reposOf, safeExternalUrl } from '@web/board-model.ts';
import { epochMs } from '@web/format.ts';
import { ago, COMMIT_SHOWN, count, number, versionSaid } from '@web/say.ts';

export type StandingRow = {
  key: string;
  name: string;
  version: string;
  fix: string;
  good: boolean;
  errors: string | null;
  lastAt: string | null;
};

export type OtherVersion = {
  id: string;
  version: string;
  environment: string;
  count: string;
  last: string;
  lastAt: string;
};

export type Standing =
  | { kind: 'empty'; say: string; canAdd: boolean; paused?: true; others: OtherVersion[] }
  | { kind: 'quiet'; say: 'Closed' | 'Last changed'; at: string | null }
  | { kind: 'table'; rows: StandingRow[]; others: OtherVersion[] };

type StandingInput = {
  ticket: TicketDetail;
  lifecycle: TicketLifecycle;
  workflow: Workflow;
  now: string;
  admin: boolean;
};

type Version = TicketActivity['versions'][number];

const comparable = (version: string): string => version.replace(/^[vV](?=\d)/, '');

function mergedFix(ticket: TicketDetail, lifecycle: TicketLifecycle): boolean {
  return (
    lifecycle.fixMergedAt != null ||
    lifecycle.fixes.some((fix) => fix.excluded == null && fix.supersededAt == null) ||
    ticket.links.some((link) => link.kind === 'pr' && link.state === 'merged')
  );
}

function onTheWay(input: StandingInput): boolean {
  const role = input.workflow.statuses.find((status) => status.key === input.ticket.status.key)?.lifecycleRole;
  return role === 'fix_merged' || role === 'deployed' || mergedFix(input.ticket, input.lifecycle);
}

function cameBackTo(input: StandingInput, seen: readonly Version[]): boolean {
  const back = input.ticket.regressedAt;
  return back != null && seen.some((entry) => epochMs(entry.lastSeenAt) >= epochMs(back));
}

function fixOf(input: StandingInput, environment: LifecycleEnvironment, seen: readonly Version[]) {
  const covered = environment.coverage?.covered ?? 0;
  const total = environment.coverage?.total ?? 0;
  const { fixed } = environment;
  if (fixed != null) {
    const running = seen.filter((entry) => runsThere(environment, entry));
    const since = running.filter((entry) => epochMs(entry.lastSeenAt) > epochMs(fixed.deployedAt));
    if (cameBackTo(input, since)) return { fix: 'Came back', good: false };
    return { fix: `Fixed since ${versionSaid(fixed.version)}`, good: true };
  }
  if (covered > 0 && covered < total) return { fix: `${covered} of ${total} fixes`, good: false };
  if (onTheWay(input)) return { fix: 'No fix yet', good: false };
  return { fix: cameBackTo(input, seen) ? 'Came back' : 'No fix', good: false };
}

type Errors = Pick<StandingRow, 'errors' | 'lastAt'>;

function errorsOf(input: StandingInput, seen: readonly Version[]): Errors {
  if ((input.ticket.occurrences?.count ?? 0) === 0) return { errors: null, lastAt: null };
  const total = seen.reduce((sum, entry) => sum + entry.count, 0);
  if (total === 0) return { errors: 'No error', lastAt: null };
  const last = seen.reduce(
    (latest, entry) => (epochMs(entry.lastSeenAt) > epochMs(latest) ? entry.lastSeenAt : latest),
    seen[0]?.lastSeenAt ?? input.now,
  );
  return { errors: `${count(total, 'error')}, last ${ago(last, input.now)}`, lastAt: last };
}

function runsThere(environment: LifecycleEnvironment, entry: Version): boolean {
  if (entry.environment !== environment.key) return false;
  const running = environment.runningVersion ?? '';
  return running === '' || (entry.serviceVersion != null && comparable(entry.serviceVersion) === comparable(running));
}

function withWhich(total: number, others: readonly Version[]): string {
  const [only, ...more] = [...new Set(others.map((entry) => entry.serviceVersion ?? null))];
  const named = others.reduce((sum, entry) => sum + entry.count, 0) === total && more.length === 0;
  if (!named || only === undefined) return `${number(total)} with other versions`;
  return only === null ? `${number(total)} without a version` : `${number(total)} with ${versionSaid(only)}`;
}

function errorsThere(
  input: StandingInput,
  environment: LifecycleEnvironment,
  running: readonly Version[],
  all: readonly Version[],
): Errors {
  const there = errorsOf(input, running);
  if (there.errors !== 'No error') return there;
  const counted = input.ticket.activity?.environmentTotals?.find((entry) => entry.environment === environment.key);
  const total = counted?.count ?? all.reduce((sum, entry) => sum + entry.count, 0);
  if (total === 0) return there;
  const version = environment.runningVersion || null;
  const said = version === null ? count(total, 'error') : `None with ${versionSaid(version)}, ${withWhich(total, all)}`;
  return { errors: said, lastAt: null };
}

function rowOf(input: StandingInput, environment: LifecycleEnvironment): StandingRow {
  const versions = input.ticket.activity?.versions ?? [];
  const seen = versions.filter((entry) => runsThere(environment, entry));
  const all = versions.filter((entry) => entry.environment === environment.key);
  return {
    key: environment.key,
    name: environment.name,
    version: environment.runningVersion || 'Version unknown',
    ...fixOf(input, environment, all),
    ...errorsThere(input, environment, seen, all),
  };
}

function seenIn(input: StandingInput, environment: string): Version[] {
  return (input.ticket.activity?.versions ?? []).filter((entry) => entry.environment === environment);
}

function unlistedRows(input: StandingInput): StandingRow[] {
  const known = new Set(input.lifecycle.environments.map((environment) => environment.key));
  const seen = (input.ticket.activity?.versions ?? []).map((entry) => entry.environment);
  return [...new Set(seen)]
    .filter((name) => !known.has(name))
    .sort((left, right) => left.localeCompare(right))
    .map((name) => ({
      key: name,
      name,
      version: '',
      fix: 'Not followed',
      good: false,
      ...errorsOf(input, seenIn(input, name)),
    }));
}

function errorsAlone(input: StandingInput, environments: readonly LifecycleEnvironment[]): Standing {
  const listed = environments.map((environment) => ({
    key: environment.key,
    name: environment.name,
    ...errorsOf(input, seenIn(input, environment.key)),
  }));
  const rows = [...listed, ...unlistedRows(input)]
    .filter((row) => row.lastAt !== null)
    .map((row) => ({ ...row, version: '', fix: '', good: false }));
  return rows.length === 0 ? { kind: 'quiet', say: 'Closed', at: null } : { kind: 'table', rows, others: [] };
}

function closingFirst(left: LifecycleEnvironment, right: LifecycleEnvironment): number {
  return (
    Number(right.isClosing) - Number(left.isClosing) ||
    right.position - left.position ||
    left.key.localeCompare(right.key)
  );
}

function otherVersions(input: StandingInput, environments: readonly LifecycleEnvironment[]): OtherVersion[] {
  const names = new Map(input.lifecycle.environments.map((environment) => [environment.key, environment.name]));
  return (input.ticket.activity?.versions ?? [])
    .filter((entry) => !environments.some((environment) => runsThere(environment, entry)))
    .map((entry) => ({
      id: `${entry.environment} ${entry.serviceVersion ?? ''}`,
      version: entry.serviceVersion ?? 'Version unknown',
      environment: names.get(entry.environment) ?? entry.environment,
      count: count(entry.count, 'error'),
      last: `last ${ago(entry.lastSeenAt, input.now)}`,
      lastAt: entry.lastSeenAt,
    }));
}

function isQuiet(input: StandingInput): boolean {
  const { ticket, lifecycle } = input;
  const moved = lifecycle.environments.some((environment) => environment.fixed != null || environment.lapsed != null);
  return (ticket.occurrences?.count ?? 0) === 0 && !moved && !mergedFix(ticket, lifecycle);
}

export function standingOf(input: StandingInput): Standing {
  const { ticket, lifecycle, admin } = input;
  const environments = lifecycle.environments.filter((environment) => environment.enabled);
  if (!lifecycle.configured && environments.length > 0) {
    const say = 'The workflow follows no release. A merged fix closes it.';
    return { kind: 'empty', say, canAdd: false, others: otherVersions(input, []) };
  }
  if (lifecycle.environments.length === 0) {
    const say = 'No environments here. A merged fix closes the ticket.';
    return { kind: 'empty', say, canAdd: admin, others: otherVersions(input, []) };
  }
  if (environments.length === 0) {
    const say = 'Release tracking is paused.';
    return { kind: 'empty', say, canAdd: admin, paused: true, others: otherVersions(input, []) };
  }
  if (isQuiet(input)) {
    const done = ticket.status.category === 'done';
    return {
      kind: 'quiet',
      say: done ? 'Closed' : 'Last changed',
      at: done ? null : (ticket.updatedAt ?? ticket.createdAt),
    };
  }
  const ordered = [...environments].sort(closingFirst);
  if (ticket.status.category === 'done' && ticket.releaseTracked?.tracked === false) return errorsAlone(input, ordered);
  return {
    kind: 'table',
    rows: [...ordered.map((environment) => rowOf(input, environment)), ...unlistedRows(input)],
    others: otherVersions(input, ordered),
  };
}

export type MoreLink = { id: string; label: string; url: string | null; trace: string | null };

const TRACE_SHOWN = 8;

function lastPart(url: string): string {
  return url.replace(/\/+$/, '').split('/').at(-1) ?? url;
}

function commitLabel(url: string): string {
  const found = /github\.com\/([^/]+\/[^/]+)\/commit\/([0-9a-f]+)/i.exec(url);
  return found === null
    ? `Commit ${lastPart(url).slice(0, COMMIT_SHOWN)}`
    : `${found[1]}@${found[2]?.slice(0, COMMIT_SHOWN)}`;
}

function moreLinkOf(link: TicketLink, among: readonly string[]): MoreLink {
  const url = safeExternalUrl(link.url);
  if (link.kind === 'commit') return { id: link.id, label: commitLabel(link.url), url, trace: null };
  if (link.kind === 'trace') {
    return { id: link.id, label: `Trace ${lastPart(link.url).slice(0, TRACE_SHOWN)}`, url, trace: null };
  }
  return { id: link.id, label: linkLabel(link, among), url, trace: null };
}

export function moreLinks(ticket: TicketDetail): MoreLink[] {
  const filed = ticket.source === 'github' ? ticket.githubIssueUrl : null;
  const links = ticket.links.filter((link) => link.kind !== 'pr' && !(link.kind === 'issue' && link.url === filed));
  const traces = (ticket.evidence?.traceIds ?? []).slice(1).map((trace) => ({
    id: trace,
    label: `Trace ${trace.slice(0, TRACE_SHOWN)}`,
    url: null,
    trace,
  }));
  const among = reposOf([filed, ...ticket.links.map((link) => link.url)]);
  return [...links.map((link) => moreLinkOf(link, among)), ...traces];
}

export function hiddenLinksLine(hidden: number): string {
  const said = hidden === 1 ? '1 GitHub link is hidden from you.' : `${hidden} GitHub links are hidden from you.`;
  return `${said} An admin can change that.`;
}
