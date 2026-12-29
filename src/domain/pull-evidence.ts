import { projects } from '@desk/database/schemas/projects.ts';
import {
  type PullCiVerdict,
  type PullIssueRef,
  type PullRequestState,
  type PullReviewDecision,
  type PullTicketRef,
  pullEvidence,
} from '@desk/database/schemas/pull-evidence.ts';
import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { privacyOfRepo } from '@desk/domain/privacy.ts';
import { canSee, type ProjectAccess, seesEveryProject, visibleTickets } from '@desk/domain/project-access.ts';
import { repoVisibility } from '@desk/domain/projects.ts';
import { keptCheckNames, keptPullTitle, sentText } from '@desk/domain/pull-text.ts';
import { parseGithubPullUrl } from '@desk/domain/pull-url.ts';
import { inRepos, turnPerRepo } from '@desk/domain/repo-queries.ts';
import { namedHuman } from '@desk/domain/ticket-assignees.ts';
import { actorLabel, type DbExecutor, GITHUB_MIRROR_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { formatTicketKey, TICKET_KEY_IN_TEXT } from '@desk/domain/ticket-key.ts';
import { githubActorLogin } from '@desk/utilities/github-login.ts';
import { type PrivacyProfile, type ProfileRules, redactRules } from '@desk/utilities/redact.ts';
import { and, desc, eq, exists, inArray, isNotNull, isNull, lte, ne, notInArray, or, type SQL, sql } from 'drizzle-orm';

export const PULL_EVIDENCE_STALE_MS = 30 * 60_000;

const EVIDENCE_AUTHOR = actorLabel(GITHUB_MIRROR_ACTOR);
const OPEN_STATES: readonly PullRequestState[] = ['draft', 'open'];
const KEY_IN_TEXT = new RegExp(String.raw`(?<!\w)${TICKET_KEY_IN_TEXT}`, 'gi');
const UNTITLED_SHARE = 5;

export type OpenPullState = 'draft' | 'open';

export type PullChecks = {
  verdict: PullCiVerdict;
  passed: number;
  failed: number;
  pending: number;
  failing: string[];
};

export type PullReviews = { decision: PullReviewDecision; approvals: number; changesRequested: number };

export type PullChecksView = {
  verdict: PullCiVerdict | 'unknown';
  passed: number;
  failed: number;
  pending: number;
  fetchedAt: string | null;
};

export type PullReviewsView = {
  decision: PullReviewDecision | 'unknown';
  approvals: number;
  changesRequested: number;
  fetchedAt: string | null;
};

export type PullAuthorView = { login: string; person: { id: string; name: string } | null };

export type PullFactsView = { title: string | null; author: PullAuthorView | null };

export type PullEvidenceView = PullFactsView & {
  url: string;
  repo: string;
  number: number;
  state: OpenPullState;
  headSha: string;
  failing: string[];
  checks: PullChecksView;
  reviews: PullReviewsView;
  closingIssues: PullIssueRef[];
  error: string | null;
  staleSince: string | null;
  staleReason: string | null;
};

export type LinkedPullView = PullFactsView & { state: PullRequestState; evidence: PullEvidenceView | null };

export type RecordPullInput = {
  repo: string;
  number: number;
  url: string;
  state: PullRequestState;
  headSha: string;
  referenced: readonly PullIssueRef[];
  referencedTickets: readonly PullTicketRef[];
  title?: string | undefined;
  authorLogin?: string | null | undefined;
};

export type StoredPull = {
  id: string;
  url: string;
  state: PullRequestState;
  headSha: string;
  referencedIssues: PullIssueRef[];
  referencedTickets: PullTicketRef[];
  closingIssues: PullIssueRef[];
};

export type PullRefreshTarget = {
  id: string;
  repo: string;
  number: number;
  headSha: string;
  linked: boolean;
  open: boolean;
  unread: boolean;
  closingIssues: PullIssueRef[];
  lastError: string | null;
};

export type PullTextRead = { title: string | null; authorLogin: string | null };

export type PullRefreshResult = {
  pull: PullTextRead | null;
  checks: PullChecks | null;
  reviews: PullReviews | null;
  closingIssues: PullIssueRef[] | null;
  error: string | null;
  complete: boolean;
};

type EvidenceRow = typeof pullEvidence.$inferSelect;

function isOpenState(state: PullRequestState): state is OpenPullState {
  return OPEN_STATES.includes(state);
}

function lowered(value: string): string {
  return value.toLowerCase();
}

export function issueRefKey(ref: PullIssueRef): string {
  return `${ref.repo.toLowerCase()}#${ref.number}`;
}

export function sameIssueRefs(left: readonly PullIssueRef[], right: readonly PullIssueRef[]): boolean {
  const keys = (refs: readonly PullIssueRef[]): string => [...new Set(refs.map(issueRefKey))].sort().join(',');
  return keys(left) === keys(right);
}

export function sameTicketRefs(left: readonly PullTicketRef[], right: readonly PullTicketRef[]): boolean {
  const keys = (refs: readonly PullTicketRef[]): string =>
    [...new Set(refs.map((ref) => `${ref.key}:${ref.fixing}`))].sort().join(',');
  return keys(left) === keys(right);
}

export function unionIssueRefs(...lists: readonly (readonly PullIssueRef[])[]): PullIssueRef[] {
  const found = new Map<string, PullIssueRef>();
  for (const ref of lists.flat()) {
    if (!found.has(issueRefKey(ref))) found.set(issueRefKey(ref), ref);
  }
  return [...found.values()];
}

const LIVE_PULL_LINK = and(
  eq(ticketLinks.kind, 'pr'),
  isNull(ticketLinks.deletedAt),
  or(isNull(ticketLinks.state), ne(ticketLinks.state, 'unlinked')),
);

export const PR_LINK_STATE_FIELD = 'link_state';

export type PullsTold = (url: string) => boolean;

export async function pullsTold({ db, access }: Pick<TicketDeps, 'db' | 'access'>): Promise<PullsTold> {
  const shows = await repoVisibility(db, access);
  return (url) => {
    const pull = parseGithubPullUrl(url);
    return pull === null || shows(`${pull.owner}/${pull.repo}`);
  };
}

export function linkStateTold(link: typeof ticketLinks.$inferSelect, told: PullsTold): string | null {
  const readFromGithub = link.createdBy === EVIDENCE_AUTHOR || link.updatedBy === EVIDENCE_AUTHOR;
  const untold = link.kind === 'pr' && readFromGithub && link.state !== 'unlinked' && !told(link.url);
  return untold ? null : link.state;
}

function stateTold(value: JsonValue, told: PullsTold): JsonValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const { state, ...rest } = value;
  return typeof value.url !== 'string' || state === 'unlinked' || told(value.url) ? value : rest;
}

export function historyTold<E extends { field: string; from: JsonValue; to: JsonValue }>(entry: E, told: PullsTold): E {
  if (entry.field !== 'link' && entry.field !== PR_LINK_STATE_FIELD) return entry;
  return { ...entry, from: stateTold(entry.from, told), to: stateTold(entry.to, told) };
}

async function rulesOfRepo(db: DbExecutor, repo: string): Promise<ProfileRules> {
  return redactRules.forProfile(await privacyOfRepo(db, repo));
}

function keptText(rules: ProfileRules, read: PullTextRead): PullTextRead {
  return {
    title: read.title === null ? null : keptPullTitle(rules, read.title),
    authorLogin: githubActorLogin(read.authorLogin),
  };
}

async function textRead(db: DbExecutor, input: RecordPullInput): Promise<PullTextRead | null> {
  if (input.title === undefined) return null;
  const read = { title: input.title, authorLogin: input.authorLogin ?? null };
  return keptText(await rulesOfRepo(db, input.repo), read);
}

async function insertPull(
  tx: DbExecutor,
  deps: Pick<TicketDeps, 'clock' | 'ids'>,
  input: RecordPullInput,
  text: PullTextRead | null,
): Promise<void> {
  const now = deps.clock.nowDate();
  await tx.insert(pullEvidence).values({
    id: deps.ids.generate(),
    repo: input.repo,
    number: input.number,
    url: input.url,
    state: input.state,
    headSha: input.headSha,
    referencedIssues: [...input.referenced],
    referencedTickets: [...input.referencedTickets],
    ...(text === null ? {} : { ...text, pullFetchedAt: now }),
    createdAt: now,
    createdBy: EVIDENCE_AUTHOR,
  });
}

export async function recordPull(
  tx: DbExecutor,
  deps: Pick<TicketDeps, 'clock' | 'ids'>,
  input: RecordPullInput,
): Promise<PullIssueRef[]> {
  const now = deps.clock.nowDate();
  const [existing] = await tx
    .select()
    .from(pullEvidence)
    .where(
      and(eq(pullEvidence.repo, input.repo), eq(pullEvidence.number, input.number), isNull(pullEvidence.deletedAt)),
    )
    .limit(1);
  const referenced = [...input.referenced];
  if (existing === undefined) {
    if (isOpenState(input.state)) await insertPull(tx, deps, input, await textRead(tx, input));
    return [];
  }
  const text = await textRead(tx, input);
  const rewritten =
    text !== null &&
    (existing.pullFetchedAt === null || existing.title !== text.title || existing.authorLogin !== text.authorLogin);
  const shaMoved = existing.headSha !== input.headSha;
  const reopened = isOpenState(input.state) && !isOpenState(existing.state);
  const unchanged =
    !rewritten &&
    !shaMoved &&
    !reopened &&
    existing.state === input.state &&
    existing.url === input.url &&
    sameIssueRefs(existing.referencedIssues, referenced) &&
    sameTicketRefs(existing.referencedTickets, input.referencedTickets);
  if (unchanged) return existing.closingIssues;
  await tx
    .update(pullEvidence)
    .set({
      state: input.state,
      url: input.url,
      headSha: input.headSha,
      referencedIssues: referenced,
      referencedTickets: [...input.referencedTickets],
      ...(rewritten ? { ...text, pullFetchedAt: now } : {}),
      ...(shaMoved
        ? { ciVerdict: null, ciPassed: null, ciFailed: null, ciPending: null, ciFetchedAt: null, failingChecks: [] }
        : {}),
      ...(shaMoved || reopened ? { refreshedAt: null } : {}),
      updatedAt: now,
      updatedBy: EVIDENCE_AUTHOR,
    })
    .where(eq(pullEvidence.id, existing.id));
  return existing.closingIssues;
}

export async function keepLinkedPull(
  tx: DbExecutor,
  deps: Pick<TicketDeps, 'clock' | 'ids'>,
  input: RecordPullInput,
): Promise<void> {
  if (isOpenState(input.state) || input.title === undefined) return;
  if ((await findStoredPull(tx, input.repo, input.number)) !== null) return;
  const [linked] = await tx
    .select({ id: ticketLinks.id })
    .from(ticketLinks)
    .where(and(LIVE_PULL_LINK, eq(sql`lower(${ticketLinks.url})`, lowered(input.url))))
    .limit(1);
  if (linked !== undefined) await insertPull(tx, deps, input, await textRead(tx, input));
}

export async function findStoredPull(tx: DbExecutor, repo: string, number: number): Promise<StoredPull | null> {
  const [row] = await tx
    .select({
      id: pullEvidence.id,
      url: pullEvidence.url,
      state: pullEvidence.state,
      headSha: pullEvidence.headSha,
      referencedIssues: pullEvidence.referencedIssues,
      referencedTickets: pullEvidence.referencedTickets,
      closingIssues: pullEvidence.closingIssues,
    })
    .from(pullEvidence)
    .where(and(eq(pullEvidence.repo, repo), eq(pullEvidence.number, number), isNull(pullEvidence.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function listOpenPullsNaming(
  db: DbExecutor,
  issue: PullIssueRef,
): Promise<{ repo: string; number: number }[]> {
  const named = JSON.stringify([issue]);
  return db
    .select({ repo: pullEvidence.repo, number: pullEvidence.number })
    .from(pullEvidence)
    .where(
      and(
        isNull(pullEvidence.deletedAt),
        inArray(pullEvidence.state, [...OPEN_STATES]),
        or(
          sql`${pullEvidence.referencedIssues} @> ${named}::jsonb`,
          sql`${pullEvidence.closingIssues} @> ${named}::jsonb`,
        ),
      ),
    )
    .orderBy(pullEvidence.repo, pullEvidence.number);
}

export async function listRefreshTargets(
  db: DbExecutor,
  access: ProjectAccess,
  input: { dueBefore: Date; limit: number; repos: readonly string[] },
): Promise<PullRefreshTarget[]> {
  if (input.repos.length === 0) return [];
  const order = sql`${pullEvidence.refreshedAt} asc nulls first, ${pullEvidence.id}`;
  const linkedByTicket = db
    .select({ id: ticketLinks.id })
    .from(ticketLinks)
    .where(and(LIVE_PULL_LINK, sql`lower(${ticketLinks.url}) = lower(${pullEvidence.url})`));
  const dueAmong = (wanted: SQL | undefined) =>
    db
      .select({
        id: pullEvidence.id,
        repo: pullEvidence.repo,
        number: pullEvidence.number,
        url: pullEvidence.url,
        headSha: pullEvidence.headSha,
        state: pullEvidence.state,
        pullFetchedAt: pullEvidence.pullFetchedAt,
        closingIssues: pullEvidence.closingIssues,
        lastError: pullEvidence.lastError,
      })
      .from(pullEvidence)
      .where(
        and(
          isNull(pullEvidence.deletedAt),
          wanted,
          inRepos(pullEvidence.repo, input.repos),
          or(isNull(pullEvidence.refreshedAt), lte(pullEvidence.refreshedAt, input.dueBefore)),
        ),
      )
      .orderBy(turnPerRepo(pullEvidence.repo, order), order)
      .limit(input.limit);
  const [open, untitled] = await Promise.all([
    dueAmong(inArray(pullEvidence.state, [...OPEN_STATES])),
    dueAmong(
      and(notInArray(pullEvidence.state, [...OPEN_STATES]), isNull(pullEvidence.pullFetchedAt), exists(linkedByTicket)),
    ),
  ]);
  const kept = Math.min(untitled.length, Math.floor(input.limit / UNTITLED_SHARE));
  const first = open.slice(0, input.limit - kept);
  const due = [...first, ...untitled.slice(0, input.limit - first.length)];
  if (due.length === 0) return [];
  const named = await db
    .selectDistinct({ url: ticketLinks.url })
    .from(ticketLinks)
    .innerJoin(tickets, eq(tickets.id, ticketLinks.ticketId))
    .where(
      and(
        eq(ticketLinks.kind, 'pr'),
        inArray(ticketLinks.state, [...OPEN_STATES]),
        inArray(
          sql<string>`lower(${ticketLinks.url})`,
          due.map((row) => lowered(row.url)),
        ),
        isNull(ticketLinks.deletedAt),
        isNull(tickets.deletedAt),
        visibleTickets(access),
      ),
    );
  const linkedUrls = new Set(named.map((row) => lowered(row.url)));
  const targets = due.map(({ url, state, pullFetchedAt, ...row }) => ({
    ...row,
    linked: linkedUrls.has(lowered(url)),
    open: isOpenState(state),
    unread: pullFetchedAt === null,
  }));
  return seesEveryProject(access) ? targets : targets.filter((target) => target.linked);
}

export async function saveRefresh(
  deps: Pick<TicketDeps, 'db' | 'clock'>,
  target: Pick<PullRefreshTarget, 'id' | 'headSha' | 'repo'>,
  result: PullRefreshResult,
): Promise<boolean> {
  const now = deps.clock.nowDate();
  const rules = await rulesOfRepo(deps.db, target.repo);
  const updated = await deps.db
    .update(pullEvidence)
    .set({
      ...(result.pull === null ? {} : { ...keptText(rules, result.pull), pullFetchedAt: now }),
      ...(result.checks === null
        ? {}
        : {
            ciVerdict: result.checks.verdict,
            ciPassed: result.checks.passed,
            ciFailed: result.checks.failed,
            ciPending: result.checks.pending,
            ciFetchedAt: now,
            failingChecks: keptCheckNames(rules, result.checks.failing),
          }),
      ...(result.reviews === null
        ? {}
        : {
            reviewDecision: result.reviews.decision,
            reviewApprovals: result.reviews.approvals,
            reviewChangesRequested: result.reviews.changesRequested,
            reviewFetchedAt: now,
          }),
      ...(result.closingIssues === null ? {} : { closingIssues: result.closingIssues, closingFetchedAt: now }),
      ...(result.complete ? { refreshedAt: now } : {}),
      lastError: result.error,
      updatedAt: now,
      updatedBy: EVIDENCE_AUTHOR,
    })
    .where(
      and(eq(pullEvidence.id, target.id), eq(pullEvidence.headSha, target.headSha), isNull(pullEvidence.deletedAt)),
    )
    .returning({ id: pullEvidence.id });
  return updated.length > 0;
}

export async function markPullDue(deps: Pick<TicketDeps, 'db' | 'clock'>, id: string): Promise<void> {
  await deps.db
    .update(pullEvidence)
    .set({ refreshedAt: null, updatedAt: deps.clock.nowDate(), updatedBy: EVIDENCE_AUTHOR })
    .where(eq(pullEvidence.id, id));
}

function ageOf(deps: Pick<TicketDeps, 'clock'>, fetchedAt: Date | null): string | null {
  return fetchedAt === null ? null : deps.clock.fromDate(fetchedAt).toString();
}

function isFresh(deps: Pick<TicketDeps, 'clock'>, fetchedAt: Date | null): boolean {
  return fetchedAt !== null && deps.clock.nowMs() - fetchedAt.getTime() <= PULL_EVIDENCE_STALE_MS;
}

function toChecksView(deps: Pick<TicketDeps, 'clock'>, row: EvidenceRow): PullChecksView {
  const fetchedAt = ageOf(deps, row.ciFetchedAt);
  if (row.ciVerdict === null || !isFresh(deps, row.ciFetchedAt)) {
    return { verdict: 'unknown', passed: 0, failed: 0, pending: 0, fetchedAt };
  }
  return {
    verdict: row.ciVerdict,
    passed: row.ciPassed ?? 0,
    failed: row.ciFailed ?? 0,
    pending: row.ciPending ?? 0,
    fetchedAt,
  };
}

function toReviewsView(deps: Pick<TicketDeps, 'clock'>, row: EvidenceRow): PullReviewsView {
  const fetchedAt = ageOf(deps, row.reviewFetchedAt);
  if (row.reviewDecision === null || !isFresh(deps, row.reviewFetchedAt)) {
    return { decision: 'unknown', approvals: 0, changesRequested: 0, fetchedAt };
  }
  return {
    decision: row.reviewDecision,
    approvals: row.reviewApprovals ?? 0,
    changesRequested: row.reviewChangesRequested ?? 0,
    fetchedAt,
  };
}

function staleOf(
  deps: Pick<TicketDeps, 'clock'>,
  row: EvidenceRow,
): { staleSince: string | null; staleReason: string | null } {
  const [newest] = [row.ciFetchedAt, row.reviewFetchedAt]
    .filter((readAt) => readAt !== null && !isFresh(deps, readAt))
    .sort((left, right) => (right?.getTime() ?? 0) - (left?.getTime() ?? 0));
  if (newest === undefined || newest === null) return { staleSince: null, staleReason: null };
  return { staleSince: ageOf(deps, newest), staleReason: row.lastError };
}

type Person = { id: string; name: string };

async function peopleByLogin(
  db: DbExecutor,
  rows: readonly Pick<EvidenceRow, 'authorLogin'>[],
): Promise<Map<string, Person>> {
  const logins = [...new Set(rows.flatMap((row) => (row.authorLogin === null ? [] : [lowered(row.authorLogin)])))];
  if (logins.length === 0) return new Map();
  const found = await db
    .select({ id: users.id, handle: users.handle, displayName: users.displayName, login: users.githubLogin })
    .from(users)
    .where(and(namedHuman, isNotNull(users.githubId), inArray(sql`lower(${users.githubLogin})`, logins)));
  return new Map(
    found.flatMap((user) =>
      user.login === null
        ? []
        : [[lowered(user.login), { id: user.id, name: user.displayName?.trim() || user.handle }] as const],
    ),
  );
}

type Shown = (rules: ProfileRules, text: string) => string;

function keyOf(match: RegExpMatchArray): string {
  return formatTicketKey(match.groups?.prefix?.toUpperCase() ?? '', Number(match.groups?.number));
}

async function shownTo(db: DbExecutor, access: ProjectAccess, texts: readonly string[]): Promise<Shown> {
  if (seesEveryProject(access)) return sentText;
  const named = [...new Set(texts.flatMap((text) => Array.from(text.matchAll(KEY_IN_TEXT), keyOf)))];
  if (named.length === 0) return sentText;
  const found = await db
    .select({ key: tickets.key, projectId: tickets.projectId })
    .from(tickets)
    .where(inArray(tickets.key, named));
  const held = new Map(found.map((ticket) => [ticket.key, ticket.projectId]));
  const keys = await db.select({ key: projects.key, id: projects.id }).from(projects);
  const hiddenPrefixes = new Set(keys.filter((project) => !canSee(access, project.id)).map((project) => project.key));
  const hidden = new Set(
    named.filter((key) => {
      const projectId = held.get(key);
      return projectId === undefined ? hiddenPrefixes.has(key.split('-')[0] ?? '') : !canSee(access, projectId);
    }),
  );
  return (rules, text) =>
    sentText(rules, text).replace(KEY_IN_TEXT, (match, prefix: string, number: string) =>
      hidden.has(formatTicketKey(prefix.toUpperCase(), Number(number))) ? '(hidden)' : match,
    );
}

function textsOf(rows: readonly Pick<EvidenceRow, 'title' | 'failingChecks'>[]): string[] {
  return rows.flatMap((row) => [...(row.title === null ? [] : [row.title]), ...row.failingChecks]);
}

type Reading = { people: ReadonlyMap<string, Person>; shown: Shown };

async function readingOf(
  db: DbExecutor,
  access: ProjectAccess,
  rows: readonly Pick<EvidenceRow, 'title' | 'authorLogin' | 'failingChecks'>[],
): Promise<Reading> {
  const [people, shown] = await Promise.all([peopleByLogin(db, rows), shownTo(db, access, textsOf(rows))]);
  return { people, shown };
}

function factsOf(
  row: Pick<EvidenceRow, 'title' | 'authorLogin'>,
  rules: ProfileRules,
  { people, shown }: Reading,
): PullFactsView {
  return {
    title: row.title === null ? null : shown(rules, row.title),
    author:
      row.authorLogin === null
        ? null
        : { login: row.authorLogin, person: people.get(lowered(row.authorLogin)) ?? null },
  };
}

function toEvidenceView(
  deps: Pick<TicketDeps, 'clock'>,
  row: EvidenceRow,
  rules: ProfileRules,
  reading: Reading,
): PullEvidenceView | null {
  if (!isOpenState(row.state)) return null;
  const checks = toChecksView(deps, row);
  return {
    url: row.url,
    repo: row.repo,
    number: row.number,
    state: row.state,
    headSha: row.headSha,
    ...factsOf(row, rules, reading),
    failing: checks.verdict === 'unknown' ? [] : row.failingChecks.map((name) => reading.shown(rules, name)),
    checks,
    reviews: toReviewsView(deps, row),
    closingIssues: row.closingIssues,
    error: row.lastError,
    ...staleOf(deps, row),
  };
}

export async function loadLinkedPulls(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  urls: readonly string[],
  privacy: PrivacyProfile | null,
): Promise<Map<string, LinkedPullView>> {
  const pulls = new Map<string, LinkedPullView>();
  if (urls.length === 0) return pulls;
  const rows = await deps.db
    .select()
    .from(pullEvidence)
    .where(
      and(
        inArray(
          sql<string>`lower(${pullEvidence.url})`,
          urls.map((url) => lowered(url)),
        ),
        isNull(pullEvidence.deletedAt),
      ),
    );
  const rules = redactRules.forProfile(privacy);
  const told = await pullsTold(deps);
  const known = rows.filter((row) => told(row.url));
  const reading = await readingOf(deps.db, deps.access, known);
  const byLoweredUrl = new Map(
    known.map((row) => [
      lowered(row.url),
      { state: row.state, ...factsOf(row, rules, reading), evidence: toEvidenceView(deps, row, rules, reading) },
    ]),
  );
  for (const url of urls) {
    const pull = byLoweredUrl.get(lowered(url));
    if (pull !== undefined) pulls.set(url, pull);
  }
  return pulls;
}

export async function newestOpenPulls(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  ticketIds: readonly string[],
): Promise<Map<string, PullEvidenceView>> {
  const newest = new Map<string, PullEvidenceView>();
  if (ticketIds.length === 0) return newest;
  const rows = await deps.db
    .select({ ticketId: ticketLinks.ticketId, privacy: projects.privacy, evidence: pullEvidence })
    .from(ticketLinks)
    .innerJoin(tickets, eq(tickets.id, ticketLinks.ticketId))
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .innerJoin(
      pullEvidence,
      and(sql`lower(${pullEvidence.url}) = lower(${ticketLinks.url})`, isNull(pullEvidence.deletedAt)),
    )
    .where(
      and(
        inArray(ticketLinks.ticketId, [...ticketIds]),
        eq(ticketLinks.kind, 'pr'),
        inArray(ticketLinks.state, [...OPEN_STATES]),
        isNull(ticketLinks.deletedAt),
      ),
    )
    .orderBy(desc(ticketLinks.createdAt), desc(ticketLinks.number), desc(ticketLinks.id));
  const told = await pullsTold(deps);
  const known = rows.filter((row) => told(row.evidence.url));
  const reading = await readingOf(
    deps.db,
    deps.access,
    known.map((row) => row.evidence),
  );
  for (const { ticketId, privacy, evidence } of known) {
    if (newest.has(ticketId)) continue;
    const view = toEvidenceView(deps, evidence, redactRules.forProfile(privacy), reading);
    if (view !== null) newest.set(ticketId, view);
  }
  return newest;
}

export type RowPull = { pullRequest: PullEvidenceView | null; untoldPull?: true };

async function ticketsWithUntoldPulls(
  deps: Pick<TicketDeps, 'db' | 'access'>,
  ticketIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (ticketIds.length === 0 || seesEveryProject(deps.access)) return new Set();
  const links = await deps.db
    .select({ ticketId: ticketLinks.ticketId, url: ticketLinks.url })
    .from(ticketLinks)
    .where(and(inArray(ticketLinks.ticketId, [...ticketIds]), LIVE_PULL_LINK));
  const told = await pullsTold(deps);
  return new Set(links.flatMap((link) => (told(link.url) ? [] : [link.ticketId])));
}

export async function loadRowPulls(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  ticketIds: readonly string[],
): Promise<(ticketId: string) => RowPull> {
  const [open, untold] = await Promise.all([newestOpenPulls(deps, ticketIds), ticketsWithUntoldPulls(deps, ticketIds)]);
  return (ticketId) => {
    const pullRequest = open.get(ticketId) ?? null;
    return pullRequest === null && untold.has(ticketId) ? { pullRequest, untoldPull: true } : { pullRequest };
  };
}

export async function loadPullFacts(
  { db, access }: Pick<TicketDeps, 'db' | 'access'>,
  refs: readonly PullIssueRef[],
): Promise<(ref: PullIssueRef, privacy: PrivacyProfile | null) => PullFactsView> {
  const wanted = unionIssueRefs(refs);
  const rows =
    wanted.length === 0
      ? []
      : await db
          .select({
            repo: pullEvidence.repo,
            number: pullEvidence.number,
            title: pullEvidence.title,
            authorLogin: pullEvidence.authorLogin,
          })
          .from(pullEvidence)
          .where(
            and(
              isNull(pullEvidence.deletedAt),
              or(
                ...wanted.map((ref) =>
                  and(eq(sql`lower(${pullEvidence.repo})`, lowered(ref.repo)), eq(pullEvidence.number, ref.number)),
                ),
              ),
            ),
          );
  const shows = await repoVisibility(db, access);
  const known = rows.filter((row) => shows(row.repo));
  const reading = await readingOf(
    db,
    access,
    known.map((row) => ({ ...row, failingChecks: [] })),
  );
  const byRef = new Map(known.map((row) => [issueRefKey(row), row]));
  return (ref, privacy) => {
    const row = byRef.get(issueRefKey(ref));
    return row === undefined ? { title: null, author: null } : factsOf(row, redactRules.forProfile(privacy), reading);
  };
}
