import {
  type PullCiVerdict,
  type PullRequestState,
  type PullReviewDecision,
  pullEvidence,
} from '@desk/database/schemas/pull-evidence.ts';
import type { TicketEvidence } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  actorLabel,
  createTicketEvents,
  GITHUB_MIRROR_ACTOR,
  SYSTEM_JOB_ACTOR,
  type TicketDeps,
  type TicketPorts,
} from '@desk/domain/ticket-context.ts';
import {
  addComment,
  addLink,
  createTicket,
  listTickets,
  moveTicket,
  type TicketFieldsPatch,
} from '@desk/domain/tickets.ts';
import { loadWorkflow, type WorkflowView } from '@desk/domain/workflow.ts';
import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { z } from 'zod';

export const DEMO_LABEL = 'demo';

type DemoIssue = { repo: string; number: number; labels: string[]; author: string };

type DemoPull = {
  repo: string;
  number: number;
  title: string;
  author: string;
  failing?: string[];
  state: PullRequestState;
  checks: { verdict: PullCiVerdict; passed: number; failed: number; pending: number; ageMinutes: number } | null;
  review: { decision: PullReviewDecision; approvals: number; changesRequested: number; ageMinutes: number } | null;
  error?: string;
};

type DemoTicket = {
  status: string;
  fields: TicketFieldsPatch & { title: string };
  comments: string[];
  issue?: DemoIssue;
  pulls?: DemoPull[];
};

const RICH_EVIDENCE: TicketEvidence = {
  excerpt: [
    '2026-11-12T21:04:11.392Z ERROR auth-refresh-session failed',
    '  code=AUTH_REFRESH_EXPIRED tenant=<redacted> session=<redacted>',
    '  TypeError: Cannot read properties of undefined (reading "expiresAt")',
    '    at refreshSession (src/auth/refresh-session.ts:88:31)',
    '    at runOperation (src/runtime/run-operation.ts:142:12)',
  ].join('\n'),
  errorCode: 'AUTH_REFRESH_EXPIRED',
  exceptionType: 'TypeError',
  traceIds: ['4bf92f3577b34da6a3ce929d0e0e4736', '00f067aa0ba902b7a3ce929d0e0e4736'],
};

const DEMO_TICKETS: readonly DemoTicket[] = [
  {
    status: 'backlog',
    fields: {
      title: 'calendar-sync: provider timeout on weekly import',
      summary: 'The weekly calendar import times out for large shops and retries until the job window closes.',
      severity: 'S3',
      environments: ['production'],
      labels: [DEMO_LABEL],
    },
    comments: [],
  },
  {
    status: 'ready',
    fields: {
      title: 'invoice-export: PDF render fails for long line items',
      summary: 'Invoice export returns 500 when a line item description exceeds the template width.',
      severity: 'S2',
      priority: 'P2',
      environments: ['production', 'staging'],
      labels: [DEMO_LABEL],
    },
    comments: ['Reproduced on staging with a 400-character description.'],
    pulls: [
      {
        repo: 'acme/shop',
        number: 1730,
        title: 'fix: wrap long line items on the invoice',
        author: 'bob',
        failing: ['ci / unit', 'ci / lint'],
        state: 'open',
        checks: { verdict: 'failure', passed: 28, failed: 2, pending: 0, ageMinutes: 3 },
        review: { decision: 'changes_requested', approvals: 1, changesRequested: 1, ageMinutes: 3 },
      },
    ],
  },
  {
    status: 'backlog',
    fields: {
      title: 'auth-refresh-session: undefined session after token expiry',
      summary: 'Users whose refresh token expired overnight get a blank screen instead of the login page.',
      severity: 'S1',
      priority: 'P1',
      environments: ['production', 'staging', 'development'],
      labels: [DEMO_LABEL, 'auth'],
      evidence: RICH_EVIDENCE,
      suspectedRootCause:
        'Probably the session of a user whose refresh token expired was already removed by the nightly cleanup, and the refresh step does not handle a missing session.',
      reproduction: '1. Sign in.\n2. Expire the refresh token and run the session cleanup.\n3. Reload the app.',
      expectedResult: 'A user whose refresh token expired is sent to the login page instead of seeing a blank screen.',
      confidence: 'medium',
      triageModel: 'claude-opus-5-5',
    },
    comments: ['Seen three times since the last deploy.', 'Cleanup job runs at 02:00, matches the first-seen times.'],
  },
  {
    status: 'in-progress',
    fields: {
      title: 'GET /customers: slow query over 5 s on fuzzy match',
      summary: 'Fuzzy search on the customer list exceeds the 5 s span budget for shops with many records.',
      severity: 'S2',
      environments: ['production'],
      labels: [DEMO_LABEL, 'performance'],
    },
    comments: [],
    pulls: [
      {
        repo: 'acme/shop',
        number: 1731,
        title: 'fix: index the customer search',
        author: 'alice',
        state: 'draft',
        checks: { verdict: 'pending', passed: 12, failed: 0, pending: 9, ageMinutes: 1 },
        review: { decision: 'none', approvals: 0, changesRequested: 0, ageMinutes: 1 },
      },
    ],
  },
  {
    status: 'ready-on-dev',
    fields: {
      title: 'frontend: tooltip overlaps the save button in settings',
      summary: 'A tooltip stays visible after the pointer leaves and covers the save button.',
      severity: 'S4',
      environments: ['staging'],
      labels: [DEMO_LABEL, 'ui'],
    },
    comments: [],
  },
  {
    status: 'closed',
    fields: {
      title: 'mail-send: SMTP 421 retried without backoff',
      summary: 'Mail sending retried immediately on SMTP 421 and hit the provider rate limit.',
      severity: 'S3',
      environments: ['production'],
      labels: [DEMO_LABEL],
    },
    comments: ['Fixed by exponential backoff.'],
  },
  {
    status: 'backlog',
    fields: { title: 'Order export drops the last order of the day', labels: [DEMO_LABEL] },
    comments: [],
    issue: { repo: 'acme/shop', number: 1701, labels: ['bug', 'frontend'], author: 'alice' },
  },
  {
    status: 'in-progress',
    fields: { title: 'Document the list filters of the MCP server', labels: [DEMO_LABEL] },
    comments: [],
    issue: { repo: 'acme/shop', number: 1709, labels: ['documentation'], author: 'bob' },
    pulls: [
      {
        repo: 'acme/shop',
        number: 1688,
        title: 'docs: list the filters of the search',
        author: 'bob',
        state: 'merged',
        checks: null,
        review: null,
      },
      {
        repo: 'acme/shop',
        number: 1720,
        title: 'docs: document the list filters',
        author: 'bob',
        state: 'open',
        checks: { verdict: 'success', passed: 30, failed: 0, pending: 0, ageMinutes: 2 },
        review: { decision: 'approved', approvals: 2, changesRequested: 0, ageMinutes: 2 },
      },
    ],
  },
  {
    status: 'backlog',
    fields: { title: 'Kiosk idle screen stays on after checkout', labels: [DEMO_LABEL] },
    comments: [],
    issue: { repo: 'acme/kiosk', number: 88, labels: ['bug'], author: 'carol' },
    pulls: [
      {
        repo: 'acme/kiosk',
        number: 12,
        title: 'fix: stop the idle screen after checkout',
        author: 'carol',
        state: 'open',
        checks: { verdict: 'success', passed: 6, failed: 0, pending: 0, ageMinutes: 125 },
        review: null,
        error: 'reviews_http_403',
      },
    ],
  },
];

export function pathTo(workflow: WorkflowView, from: string, to: string): string[] | null {
  const previous = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    if (current === to) break;
    for (const transition of workflow.transitions) {
      if (transition.from !== current || previous.has(transition.to)) continue;
      previous.set(transition.to, current);
      queue.push(transition.to);
    }
  }
  if (!previous.has(to)) return null;
  const path: string[] = [];
  for (let step: string | null | undefined = to; step !== null && step !== undefined && step !== from; ) {
    path.unshift(step);
    step = previous.get(step);
  }
  return path;
}

function minutesAgo(deps: TicketDeps, minutes: number): Date {
  return deps.clock.toDate(deps.clock.now().subtract({ minutes }));
}

async function seedDemoPull(
  deps: TicketDeps,
  key: string,
  pull: DemoPull,
  issue: DemoIssue | undefined,
): Promise<void> {
  const url = `https://github.com/${pull.repo}/pull/${pull.number}`;
  const linked = await addLink(deps, {
    key,
    kind: 'pr',
    url,
    number: pull.number,
    state: pull.state,
    actor: GITHUB_MIRROR_ACTOR,
  });
  if (linked.status === 'not_found') throw new Error(`demo ticket ${key} vanished`);
  await deps.db.insert(pullEvidence).values({
    id: deps.ids.generate(),
    repo: pull.repo,
    number: pull.number,
    url,
    state: pull.state,
    headSha: pull.number.toString(16).padStart(40, 'd'),
    title: pull.title,
    authorLogin: pull.author,
    pullFetchedAt: deps.clock.nowDate(),
    failingChecks: pull.failing ?? [],
    closingIssues: issue === undefined ? [] : [{ repo: issue.repo, number: issue.number }],
    closingFetchedAt: pull.checks === null ? null : minutesAgo(deps, pull.checks.ageMinutes),
    ciVerdict: pull.checks?.verdict ?? null,
    ciPassed: pull.checks?.passed ?? null,
    ciFailed: pull.checks?.failed ?? null,
    ciPending: pull.checks?.pending ?? null,
    ciFetchedAt: pull.checks === null ? null : minutesAgo(deps, pull.checks.ageMinutes),
    reviewDecision: pull.review?.decision ?? null,
    reviewApprovals: pull.review?.approvals ?? null,
    reviewChangesRequested: pull.review?.changesRequested ?? null,
    reviewFetchedAt: pull.review === null ? null : minutesAgo(deps, pull.review.ageMinutes),
    refreshedAt: pull.checks === null ? null : minutesAgo(deps, pull.checks.ageMinutes),
    lastError: pull.error ?? null,
    createdAt: deps.clock.nowDate(),
    createdBy: actorLabel(GITHUB_MIRROR_ACTOR),
  });
}

export type SeedDemoResult = { status: 'skipped' } | { status: 'created'; keys: string[] };

export async function seedDemoTickets(ports: TicketPorts): Promise<SeedDemoResult> {
  const deps: TicketDeps = { ...ports, access: SYSTEM_ACCESS };
  const existing = await listTickets(deps, { label: DEMO_LABEL, sort: 'key', direction: 'asc', limit: 1, offset: 0 });
  if (existing.total > 0) return { status: 'skipped' };
  const workflow = await loadWorkflow(deps.db);
  const keys: string[] = [];
  for (const demo of DEMO_TICKETS) {
    const created = await createTicket(
      deps,
      demo.issue === undefined
        ? { source: 'desk', fields: demo.fields, actor: SYSTEM_JOB_ACTOR }
        : {
            source: 'github',
            fields: demo.fields,
            actor: GITHUB_MIRROR_ACTOR,
            github: {
              repo: demo.issue.repo,
              issueNumber: demo.issue.number,
              issueUrl: `https://github.com/${demo.issue.repo}/issues/${demo.issue.number}`,
              labels: demo.issue.labels,
              updatedAt: deps.clock.nowDate(),
              authorLogin: demo.issue.author,
            },
          },
    );
    if (created.status !== 'created') throw new Error(`demo ticket not created: ${created.status}`);
    const { key } = created.ticket;
    const steps = pathTo(workflow, created.ticket.status.key, demo.status) ?? [demo.status];
    for (const step of steps) {
      const moved = await moveTicket(deps, { key, to: step, force: false, comment: null, actor: SYSTEM_JOB_ACTOR });
      if (moved.status !== 'moved' && moved.status !== 'unchanged') {
        throw new Error(`demo ticket ${key} could not move to ${step}: ${moved.status}`);
      }
    }
    for (const body of demo.comments) {
      await addComment(deps, { key, body, kind: 'comment', actor: SYSTEM_JOB_ACTOR });
    }
    for (const demoPull of demo.pulls ?? []) {
      await seedDemoPull(deps, key, demoPull, demo.issue);
    }
    keys.push(key);
  }
  return { status: 'created', keys };
}

if (import.meta.main) {
  const env = z.object({ DESK_DATABASE_URL: z.string().nonempty(), NODE_ENV: z.string().nullish() }).parse(process.env);
  if (env.NODE_ENV === 'production') throw new Error('seed-demo refuses NODE_ENV=production');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, env.DESK_DATABASE_URL)] });
  try {
    const deps: TicketPorts = {
      db: await scope.resolve(deskDb),
      clock: await scope.resolve(dateUtility),
      ids: await scope.resolve(idUtility),
      events: createTicketEvents({ onListenerError: () => undefined }),
    };
    const result = await seedDemoTickets(deps);
    console.log(
      result.status === 'skipped'
        ? 'demo tickets already exist; nothing to do'
        : `demo tickets created: ${result.keys.join(', ')}`,
    );
  } finally {
    await scope.dispose();
  }
}
