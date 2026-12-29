import { projects } from '@desk/database/schemas/projects.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { type TicketSource, tickets } from '@desk/database/schemas/tickets.ts';
import { environmentOfLabel } from '@desk/domain/github-labels.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { repoVisibility } from '@desk/domain/projects.ts';
import {
  linkStateTold,
  loadLinkedPulls,
  type PullChecksView,
  type PullReviewsView,
  pullsTold,
} from '@desk/domain/pull-evidence.ts';
import { listReleaseEnvironments, type ReleaseEnvironmentView } from '@desk/domain/release-environments.ts';
import { loadTrackingRules, type ReleaseTrackedView, releaseTrackedViewFor } from '@desk/domain/release-tracking.ts';
import { parseRepoSlug, sameRepo } from '@desk/domain/repo-routing.ts';
import type { DbExecutor, TicketDeps } from '@desk/domain/ticket-context.ts';
import { TICKET_KEY_BODY, TICKET_KEY_PATTERN, ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import {
  type LifecycleEnvironmentView,
  type LifecycleFixView,
  ticketLifecycle,
} from '@desk/domain/ticket-lifecycle.ts';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';

export const WORK_KEY_PATTERN = new RegExp(`^(?:${TICKET_KEY_BODY}|[^\\s/#]{1,100}/[^\\s/#]{1,100}#[1-9]\\d{0,8})$`);

const ISSUE_REFERENCE = /^(.+)#([1-9]\d{0,8})$/;

export const WORK_RULES = {
  source: 'General work rules of the desk',
  baseBranch: 'Start from the default branch of the repository. Use another branch only when somebody says so.',
  reproduce:
    'Reproduce locally or on a test environment. Use test data only. Never reproduce on production. Use the desk’s evidence instead.',
  verify: 'Verify after merge where the change runs first.',
  pullRequest:
    'Name the ticket in the pull request. Put its key into the title. Or write Fixes <key> in the description. A GitHub issue keeps Closes #n.',
  afterMerge:
    'After merge, the desk follows the fix to release. A person releases it. AI clients never start a release.',
} as const;

export type WorkPullRequest = {
  url: string;
  number: number | null;
  state: string | null;
  ci: PullChecksView['verdict'] | null;
  review: PullReviewsView['decision'] | null;
};

export type WorkFix = {
  url: string;
  repo: string;
  prNumber: number;
  source: LifecycleFixView['source'];
  mergedAt: string | null;
  required: boolean;
  excluded: boolean;
};

export type WorkFixState = 'fixed' | 'partial' | 'not_fixed' | 'no_fix' | 'not_tracked';

export type WorkEnvironment = {
  key: string;
  name: string;
  position: number;
  isClosing: boolean;
  repo: string;
  running: {
    status: 'ok' | 'poll_failed' | 'not_polled';
    version: string | null;
    polledAt: string | null;
    error: string | null;
  };
  fix: {
    state: WorkFixState;
    covered: number;
    total: number;
    completedBy: LifecycleEnvironmentView['fixed'];
  };
};

export type WorkRelease = {
  repository: string | null;
  releaseTracked: ReleaseTrackedView;
  tracked: boolean;
  note: string | null;
  environments: WorkEnvironment[];
};

export type WorkRules = { source: string; text: string };

export type WorkProject = { key: string; name: string; description: string | null };

export type WorkContext = {
  key: string;
  source: TicketSource;
  title: string;
  repository: string | null;
  issue: { number: number; url: string | null; reference: string | null } | null;
  canonicalKey: string | null;
  project: WorkProject;
  seenIn: string[];
  baseBranch: 'main';
  pullRequests: WorkPullRequest[];
  fixes: WorkFix[];
  release: WorkRelease;
  rules: WorkRules;
};

export type WorkContextResult = { status: 'ok'; context: WorkContext } | { status: 'not_found' };

type WorkContextDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

type WorkReference = { kind: 'key'; key: string } | { kind: 'issue'; repo: string; number: number };

const TICKET_COLUMNS = {
  id: tickets.id,
  projectId: tickets.projectId,
  key: tickets.key,
  title: tickets.title,
  source: tickets.source,
  type: tickets.type,
  releaseTracking: tickets.releaseTracking,
  labels: tickets.labels,
  environments: tickets.environments,
  canonicalTicketId: tickets.canonicalTicketId,
  githubRepo: tickets.githubRepo,
  githubLabels: tickets.githubLabels,
  githubIssueNumber: tickets.githubIssueNumber,
  githubIssueUrl: tickets.githubIssueUrl,
  project: { key: projects.key, name: projects.name, description: projects.description },
  projectWorkRules: projects.workRules,
};

function parseReference(input: string): WorkReference | null {
  if (TICKET_KEY_PATTERN.test(input)) return { kind: 'key', key: input };
  const match = ISSUE_REFERENCE.exec(input);
  const slug = match?.[1];
  const digits = match?.[2];
  if (slug === undefined || digits === undefined) return null;
  const repo = parseRepoSlug(slug);
  return repo === null ? null : { kind: 'issue', repo: `${repo.owner}/${repo.name}`, number: Number(digits) };
}

async function findTicket(db: DbExecutor, reference: WorkReference, access: ProjectAccess) {
  const match =
    reference.kind === 'key'
      ? ticketKeyCondition(reference.key)
      : and(
          sql`lower(${tickets.githubRepo}) = ${reference.repo.toLowerCase()}`,
          eq(tickets.githubIssueNumber, reference.number),
          isNull(tickets.canonicalTicketId),
        );
  const [row] = await db
    .select(TICKET_COLUMNS)
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(match, isNull(tickets.deletedAt), visibleTickets(access)))
    .limit(1);
  return row ?? null;
}

async function issueHolder(db: DbExecutor, row: { canonicalTicketId: string | null }, access: ProjectAccess) {
  if (row.canonicalTicketId === null) return null;
  const [canonical] = await db
    .select({
      key: tickets.key,
      repo: tickets.githubRepo,
      labels: tickets.labels,
      githubLabels: tickets.githubLabels,
    })
    .from(tickets)
    .where(and(eq(tickets.id, row.canonicalTicketId), isNull(tickets.deletedAt), visibleTickets(access)))
    .limit(1);
  return canonical ?? null;
}

function seenInOf(environments: readonly string[], labels: readonly string[]): string[] {
  const seen = new Set(environments);
  for (const label of labels) {
    const environment = environmentOfLabel(label);
    if (environment !== null) seen.add(environment);
  }
  return [...seen].sort();
}

export function generalWorkRules(): { source: string; rules: string[] } {
  const { source, ...general } = WORK_RULES;
  return { source, rules: Object.values(general) };
}

function rulesOf(projectKey: string, ownRules: string | null): WorkRules {
  if (ownRules !== null) return { source: `Work rules of the project ${projectKey}`, text: ownRules };
  const { source, rules } = generalWorkRules();
  return { source, text: rules.join('\n') };
}

function fixStateOf(configured: boolean, lifecycle: LifecycleEnvironmentView | undefined): WorkFixState {
  if (!configured) return 'not_tracked';
  const coverage = lifecycle?.coverage;
  if (coverage === undefined || coverage.total === 0) return 'no_fix';
  if (coverage.covered >= coverage.total) return 'fixed';
  return coverage.covered === 0 ? 'not_fixed' : 'partial';
}

function runningOf(environment: ReleaseEnvironmentView): WorkEnvironment['running'] {
  if (environment.lastPollError !== null) {
    return {
      status: 'poll_failed',
      version: null,
      polledAt: environment.lastPolledAt,
      error: environment.lastPollError,
    };
  }
  if (environment.lastPolledAt === null) return { status: 'not_polled', version: null, polledAt: null, error: null };
  return { status: 'ok', version: environment.lastVersion, polledAt: environment.lastPolledAt, error: null };
}

function releaseOf(input: {
  repository: string | null;
  releaseTracked: ReleaseTrackedView;
  configured: boolean;
  environments: readonly ReleaseEnvironmentView[];
  lifecycle: ReadonlyMap<string, LifecycleEnvironmentView>;
}): WorkRelease {
  const { repository, configured, releaseTracked } = input;
  const listed = input.environments.filter(
    (environment) => environment.enabled && (repository === null || sameRepo(environment.repo, repository)),
  );
  const environments = listed.map((environment): WorkEnvironment => {
    const lifecycle = input.lifecycle.get(environment.key);
    return {
      key: environment.key,
      name: environment.name,
      position: environment.position,
      isClosing: environment.isClosing,
      repo: environment.repo,
      running: runningOf(environment),
      fix: {
        state: fixStateOf(configured, lifecycle),
        covered: lifecycle?.coverage.covered ?? 0,
        total: lifecycle?.coverage.total ?? 0,
        completedBy: lifecycle?.fixed ?? null,
      },
    };
  });
  if (environments.length > 0) return { repository, releaseTracked, tracked: true, note: null, environments };
  const note =
    repository === null
      ? 'No release environment is enabled, so the desk does not track which version runs where or whether it runs the fix.'
      : `No enabled release environment names ${repository}, so the desk does not track which version runs there or whether it runs the fix.`;
  return { repository, releaseTracked, tracked: false, note, environments };
}

export async function loadWorkContext(deps: WorkContextDeps, input: { key: string }): Promise<WorkContextResult> {
  const reference = parseReference(input.key);
  if (reference === null) return { status: 'not_found' };
  const row = await findTicket(deps.db, reference, deps.access);
  if (row === null) return { status: 'not_found' };
  const holder = await issueHolder(deps.db, row, deps.access);
  const repository = holder === null ? row.githubRepo : holder.repo;
  const labelled = holder === null ? row : holder;
  const labels = [...labelled.labels, ...labelled.githubLabels];
  const linkRows = await deps.db
    .select()
    .from(ticketLinks)
    .where(and(eq(ticketLinks.ticketId, row.id), eq(ticketLinks.kind, 'pr'), isNull(ticketLinks.deletedAt)))
    .orderBy(asc(ticketLinks.createdAt), asc(ticketLinks.id));
  const links = linkRows.filter((link) => link.state !== 'unlinked');
  const pulls = await loadLinkedPulls(
    deps,
    links.map((link) => link.url),
    await privacyOfTicket(deps.db, deps.access, { id: row.id }),
  );
  const told = await pullsTold(deps);
  const lifecycle = await ticketLifecycle(deps, row.id);
  const environments = await listReleaseEnvironments(deps, row.projectId);
  const rules = await loadTrackingRules(deps.db);
  return {
    status: 'ok',
    context: {
      key: row.key,
      source: row.source,
      title: row.title,
      repository,
      issue:
        row.githubIssueNumber === null
          ? null
          : {
              number: row.githubIssueNumber,
              url: row.githubIssueUrl,
              reference: repository === null ? null : `${repository}#${row.githubIssueNumber}`,
            },
      canonicalKey: holder === null ? null : holder.key,
      project: row.project,
      seenIn: seenInOf(row.environments, labels),
      baseBranch: 'main',
      pullRequests: links.map((link) => {
        const pull = pulls.get(link.url)?.evidence;
        return {
          url: link.url,
          number: link.number,
          state: linkStateTold(link, told),
          ci: pull?.checks.verdict ?? null,
          review: pull?.reviews.decision ?? null,
        };
      }),
      fixes: lifecycle.fixes
        .filter((fix) => fix.supersededAt === null)
        .map((fix) => ({
          url: fix.url,
          repo: fix.repo,
          prNumber: fix.prNumber,
          source: fix.source,
          mergedAt: fix.mergedAt,
          required: fix.required,
          excluded: fix.excluded !== null,
        })),
      release: releaseOf({
        repository,
        releaseTracked: releaseTrackedViewFor(row, rules, await repoVisibility(deps.db, deps.access)),
        configured: lifecycle.configured,
        environments,
        lifecycle: new Map(lifecycle.environments.map((environment) => [environment.key, environment])),
      }),
      rules: rulesOf(row.project.key, row.projectWorkRules),
    },
  };
}
