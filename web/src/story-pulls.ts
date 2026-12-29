import type { HistoryEntry, LifecycleFix, PullEvidence, TicketLink } from '@web/api.ts';
import { repoLabel, reposOf, safeExternalUrl } from '@web/board-model.ts';
import { epochMs } from '@web/format.ts';
import { ago, count, day, list } from '@web/say.ts';

export type PullAuthor = NonNullable<TicketLink['author']>;

export type PullState = 'draft' | 'open' | 'merged' | 'closed' | 'unlinked';

export type PullNote = { text: string; tone: 'good' | 'warn' | 'bad' | 'calm' };

export type PullLine = {
  id: string;
  number: number;
  reference: string;
  url: string | null;
  title: string | null;
  author: PullAuthor | null;
  state: PullState | null;
  openedAt: string;
  mergedAt: string | null;
  out: string | null;
  found: string | null;
  checks: PullNote | null;
  review: PullNote | null;
  stale: string | null;
  closes: string | null;
  linkedBy: HistoryEntry | null;
  sources: string[];
};

export type PullInput = {
  history: readonly HistoryEntry[];
  links: readonly TicketLink[];
  fixes: readonly LifecycleFix[];
  own?: readonly string[] | null | undefined;
  now: string;
};

type Seen = {
  url: string;
  openedAt: string | null;
  mergedAt: string | null;
  state: string | null;
  title: string | null;
  author: PullAuthor | null;
  linkedBy: HistoryEntry | null;
  sources: string[];
};

const STATES: readonly PullState[] = ['draft', 'open', 'merged', 'closed', 'unlinked'];

const EXCLUDED_BY_DESK: Readonly<Record<string, string>> = {
  not_merged: 'It is not merged',
  not_on_main: 'It did not reach main',
  backport: 'It is a backport',
  unreadable: 'It could not be read',
};

const FOUND: Readonly<Record<LifecycleFix['source'], string | null>> = {
  close_commit: 'It closed the issue.',
  cross_reference: 'Linked from the issue.',
  manual: 'Linked by hand.',
  backport: null,
  pr_link: null,
};

function recordOf(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

export function textIn(value: unknown, name: string): string | null {
  const held = recordOf(value)?.[name];
  return typeof held === 'string' ? held : null;
}

export function numberIn(value: unknown, name: string): number | null {
  const held = recordOf(value)?.[name];
  return typeof held === 'number' ? held : null;
}

const keyOf = (url: string): string => url.toLowerCase();

function stateOf(value: string | null): PullState | null {
  return STATES.find((state) => state === value) ?? null;
}

function seenPulls(history: readonly HistoryEntry[]): Map<string, Seen> {
  const found = new Map<string, Seen>();
  for (const entry of history) {
    const linked = entry.field === 'link' && textIn(entry.to, 'kind') === 'pr';
    const url = linked || entry.field === 'link_state' ? textIn(entry.to, 'url') : null;
    if (url === null) continue;
    const seen = found.get(keyOf(url)) ?? {
      url,
      openedAt: null,
      mergedAt: null,
      state: null,
      title: null,
      author: null,
      linkedBy: null,
      sources: [],
    };
    const byDesk = entry.actor.kind !== 'user';
    const state = textIn(entry.to, 'state');
    found.set(keyOf(url), {
      url,
      openedAt: seen.openedAt ?? (linked && byDesk ? entry.createdAt : null),
      mergedAt: state === 'merged' ? entry.createdAt : seen.mergedAt,
      state: state ?? seen.state,
      title: entry.pull?.title ?? seen.title,
      author: entry.pull?.author ?? seen.author,
      linkedBy: seen.linkedBy ?? (linked && !byDesk ? entry : null),
      sources: byDesk ? [...seen.sources, entry.id] : seen.sources,
    });
  }
  return found;
}

type Named = { repo: string; number: number };

function namedByUrl(url: string): Named | null {
  const found = /\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  return found === null ? null : { repo: found[1] ?? '', number: Number(found[2]) };
}

function capitalised(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function sentence(text: string): string {
  return /[.?]$/.test(text) ? text : `${text}.`;
}

function excludedWords(excluded: NonNullable<LifecycleFix['excluded']>): string {
  const why = excluded.bySystem ? (EXCLUDED_BY_DESK[excluded.reason] ?? excluded.reason) : excluded.reason;
  return why === '' ? 'Does not count.' : `Does not count. ${sentence(capitalised(why))}`;
}

function outOf(fix: LifecycleFix | undefined, state: PullState | null, now: string): string | null {
  if (fix?.excluded != null) return excludedWords(fix.excluded);
  if (fix?.supersededAt != null) return `Does not count since ${day(fix.supersededAt, now)}.`;
  if (fix !== undefined) return null;
  if (state === 'closed') return 'Does not count. Closed without a merge.';
  return state === 'unlinked' ? 'Does not count. No longer linked.' : null;
}

function coveredBy(fix: LifecycleFix): number[] {
  if (fix.covers != null && fix.covers.length > 0) return fix.covers;
  return fix.backportOfPrNumber == null ? [] : [fix.backportOfPrNumber];
}

function foundWords(fix: LifecycleFix | undefined): string | null {
  if (fix === undefined) return null;
  const covered = coveredBy(fix).map((number) => `#${number}`);
  if (fix.source === 'backport') return covered.length === 0 ? 'A backport.' : `Backport of ${list(covered)}.`;
  const found = FOUND[fix.source];
  const covers = covered.length > 1 ? `Covers ${list(covered)}.` : null;
  return [found, covers].filter((part) => part !== null).join(' ') || null;
}

function checksNote(checks: PullEvidence['checks'], failing: readonly string[]): PullNote | null {
  switch (checks.verdict) {
    case 'success':
      return { text: 'Checks passed', tone: 'good' };
    case 'failure': {
      const failed = checks.failed > 0 ? `${count(checks.failed, 'check')} failed` : 'Checks failed';
      const names = failing.length === 0 ? '' : `: ${list(failing)}`;
      return { text: `${failed}${names}`, tone: 'bad' };
    }
    case 'pending':
      return { text: `${count(checks.pending, 'check')} running`, tone: 'calm' };
    case 'none':
      return { text: 'No checks', tone: 'calm' };
    case 'unknown':
      return { text: 'Checks unknown', tone: 'calm' };
    default:
      return checks.verdict satisfies never;
  }
}

function reviewNote(review: PullEvidence['reviews']): PullNote | null {
  switch (review.decision) {
    case 'approved':
      return { text: 'Approved', tone: 'good' };
    case 'changes_requested':
      return { text: 'Changes requested', tone: 'warn' };
    case 'none':
      return { text: 'No review yet', tone: 'calm' };
    case 'unknown':
      return { text: 'Review unknown', tone: 'calm' };
    default:
      return review.decision satisfies never;
  }
}

function whyUnread(reason: string | null | undefined): string {
  if (reason == null) return '';
  if (reason.endsWith('rate_limited')) return ', GitHub limits how often';
  if (reason === 'checks_denied' || /_http_(401|403)$/.test(reason)) return ', the desk may not read';
  return /_http_(network|5\d\d)$/.test(reason) ? ', GitHub did not answer' : ', the read failed';
}

type Read = Pick<PullLine, 'checks' | 'review' | 'stale' | 'closes'>;

const UNREAD: Read = { checks: null, review: null, stale: null, closes: null };

function closingWords(evidence: PullEvidence, among: readonly string[]): string | null {
  if (evidence.closingIssues.length === 0) return null;
  const named = evidence.closingIssues.map((issue) =>
    issue.repo.toLowerCase() === evidence.repo.toLowerCase()
      ? `#${issue.number}`
      : `${repoLabel(issue.repo, [evidence.repo, ...among])} #${issue.number}`,
  );
  return `Closes ${list(named)}`;
}

function readOf(evidence: PullEvidence | null | undefined, now: string, among: readonly string[]): Read {
  if (evidence == null) return UNREAD;
  const closes = closingWords(evidence, among);
  if (evidence.staleSince != null) {
    const stale = `Last read ${ago(evidence.staleSince, now)}${whyUnread(evidence.staleReason)}`;
    return { ...UNREAD, stale, closes };
  }
  const failed = evidence.error != null;
  const noChecks = failed && evidence.checks.verdict === 'unknown';
  const noReview = failed && evidence.reviews.decision === 'unknown';
  const missing = [...(noChecks ? ['checks'] : []), ...(noReview ? ['review'] : [])];
  const stale = missing.length === 0 ? null : `${capitalised(list(missing))} not read${whyUnread(evidence.error)}`;
  return {
    checks: noChecks ? null : checksNote(evidence.checks, evidence.failing ?? []),
    review: noReview ? null : reviewNote(evidence.reviews),
    stale,
    closes,
  };
}

type Source = {
  key: string;
  link: TicketLink | undefined;
  fix: LifecycleFix | undefined;
  seen: Seen | undefined;
};

type Repos = { several: boolean; own: readonly string[] | null; among: readonly string[] };

function elsewhere(repo: string, { several, own }: Repos): boolean {
  if (several) return true;
  return own !== null && own.length > 0 && !(own.length === 1 && own[0]?.toLowerCase() === repo.toLowerCase());
}

function lineOf({ key, link, fix, seen }: Source, repos: Repos, now: string): PullLine | null {
  const url = link?.url ?? fix?.url ?? seen?.url ?? key;
  const named = fix === undefined ? namedByUrl(url) : { repo: fix.repo, number: fix.prNumber };
  const number = link?.number ?? named?.number;
  if (number == null) return null;
  const evidence = link?.evidence ?? null;
  const state = fix === undefined ? stateOf(link?.state ?? seen?.state ?? null) : 'merged';
  const openedAt = seen?.openedAt ?? link?.createdAt ?? fix?.mergedAt ?? now;
  const reference =
    named !== null && elsewhere(named.repo, repos) ? `${repoLabel(named.repo, repos.among)} #${number}` : `#${number}`;
  const read = state === 'open' || state === 'draft' ? readOf(evidence, now, repos.among) : UNREAD;
  return {
    id: key,
    number,
    reference,
    url: safeExternalUrl(link?.url ?? fix?.url),
    title: link?.title ?? evidence?.title ?? seen?.title ?? null,
    author: link?.author ?? evidence?.author ?? seen?.author ?? null,
    state,
    openedAt,
    mergedAt: state === 'merged' ? (fix?.mergedAt ?? seen?.mergedAt ?? openedAt) : null,
    out: outOf(fix, state, now),
    found: foundWords(fix),
    ...read,
    linkedBy: seen !== undefined && seen.openedAt === null ? seen.linkedBy : null,
    sources: seen?.sources ?? [],
  };
}

export function pullLines({ history, links, fixes, own = null, now }: PullInput): PullLine[] {
  const seen = seenPulls(history);
  const linked = new Map(links.flatMap((link) => (link.kind === 'pr' ? [[keyOf(link.url), link] as const] : [])));
  const fixed = new Map(fixes.map((fix) => [keyOf(fix.url), fix] as const));
  const keys = [...new Set([...linked.keys(), ...fixed.keys()])];
  const pulled = new Set(keys.map((key) => namedByUrl(key)?.repo));
  const repos = {
    several: pulled.size > 1,
    own,
    among: [...(own ?? []), ...reposOf([...links.map((link) => link.url), ...fixes.map((fix) => fix.url)])],
  };
  return keys
    .flatMap((key) => {
      const source = { key, link: linked.get(key), fix: fixed.get(key), seen: seen.get(key) };
      const line = lineOf(source, repos, now);
      return line === null ? [] : [line];
    })
    .sort((left, right) => epochMs(left.openedAt) - epochMs(right.openedAt));
}
