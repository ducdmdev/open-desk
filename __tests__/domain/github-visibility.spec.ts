import { readdirSync, readFileSync } from 'node:fs';
import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import {
  OPEN_HISTORY_FIELDS,
  presentDetail,
  presentFixAnswer,
  presentHistory,
  presentImplementationBrief,
  presentLifecycle,
  presentLinkAnswer,
  presentQueue,
  presentTicket,
  presentWorkContext,
  REDACTED_HISTORY_FIELDS,
} from '@desk/domain/github-visibility.ts';
import type { ImplementationBrief } from '@desk/domain/implementation-brief.ts';
import type { MyQueue, QueueTicket } from '@desk/domain/my-queue.ts';
import type { TicketLifecycleView } from '@desk/domain/ticket-lifecycle.ts';
import {
  type HistoryView,
  type LinkView,
  PATCHABLE_FIELDS,
  type TicketDetail,
  type TicketLinkView,
  type TicketListItem,
  type TicketView,
} from '@desk/domain/tickets.ts';
import type { WorkContext } from '@desk/domain/work-context.ts';
import { describe, expect, test } from 'vitest';

const REPO = 'acme/shop';
const ISSUE_URL = `https://github.com/${REPO}/issues/86421`;
const PULL_URL = `https://github.com/${REPO}/pull/74321`;
const AT = '2026-11-25T08:00:00Z';
const GITHUB_DETAIL = /86421|74321|github\.com\/acme\/shop\/(issues|pull)/;

function entry(id: string, field: string, from: JsonValue, to: JsonValue): HistoryView {
  return {
    id,
    field,
    from,
    to,
    via: 'job',
    forced: false,
    actor: { kind: 'system', userId: null, handle: null },
    createdAt: AT,
  };
}

const TICKET: TicketView = {
  id: 't1',
  key: 'DESK-1',
  number: 1,
  title: 'Export fails',
  status: { key: 'new', name: 'New', category: 'open', color: '#000000' },
  severity: null,
  priority: null,
  assignee: null,
  assignees: [],
  summary: null,
  environments: [],
  muted: false,
  evidence: null,
  suspectedRootCause: null,
  component: null,
  reproduction: null,
  suggestedFix: null,
  expectedResult: null,
  acceptanceCriteria: null,
  type: null,
  confidence: null,
  triageModel: null,
  fingerprintId: null,
  fingerprintRef: null,
  canonicalTicketId: null,
  canonicalKey: null,
  labels: [],
  project: { key: 'shop', name: 'shop' },
  regressedAt: null,
  githubIssueNumber: 86421,
  githubIssueUrl: ISSUE_URL,
  source: 'github',
  githubRepo: REPO,
  githubLabels: ['bug'],
  closedAt: null,
  createdAt: AT,
  createdBy: 'system',
  updatedAt: AT,
  updatedBy: 'system',
  occurrences: null,
  releaseTracking: 'auto',
  releaseTracked: { tracked: true, by: 'default', rulePosition: null, ruleSummary: null, note: null },
  releaseTrackingBy: null,
  author: { kind: 'github', userId: null, handle: null, githubLogin: 'alice-gh', via: 'github' },
};

function link(id: string, kind: LinkView['kind'], url: string): LinkView {
  return { id, kind, url, number: null, state: null, createdAt: AT };
}

function held(id: string, kind: LinkView['kind'], url: string): TicketLinkView {
  return { ...link(id, kind, url), title: null, author: null, evidence: null };
}

const HISTORY: HistoryView[] = [
  entry('h1', 'created', null, { status: 'new', title: 'Export fails' }),
  entry('h2', 'link', null, { kind: 'pr', url: PULL_URL, state: 'open' }),
  entry('h3', 'link', null, { kind: 'trace', url: 'https://traces.example/abc' }),
  entry('h4', 'link_state', { url: PULL_URL, state: 'open' }, { url: PULL_URL, state: 'merged' }),
  entry('h5', 'fixes', { live: [] }, { live: [`${REPO}#74321`], reason: 'regression' }),
  entry('h6', 'fix_coverage', null, { fix: `${REPO}#74321`, covers: `${REPO}#74321` }),
  entry(
    'h7',
    'fix_required',
    { fix: `${REPO}#74321`, required: true },
    { fix: `${REPO}#74321`, required: false, reason: 'duplicate' },
  ),
  entry('h8', 'release_regression', null, {
    environment: 'dev',
    serviceVersion: null,
    fixVersion: '1.116.0',
    prNumber: 74321,
  }),
  entry('h9', 'environment_state', null, { environment: 'dev', version: '1.116.0', fix: `${REPO}#74321` }),
  entry('h10', 'a_field_nobody_classified', { pull: PULL_URL }, { pull: 74321 }),
  entry('h11', 'link', null, { kind: 'trace', url: ISSUE_URL }),
  entry('h12', 'comment_edited', { commentId: 'c1', body: `Same stack as ${PULL_URL}` }, { commentId: 'c1' }),
];

const DETAIL: TicketDetail = {
  ...TICKET,
  comments: [],
  history: HISTORY,
  links: [
    held('l1', 'pr', PULL_URL),
    held('l2', 'issue', ISSUE_URL),
    held('l3', 'commit', `https://github.com/${REPO}/commit/abc1234`),
    held('l4', 'trace', 'https://traces.example/abc'),
    held('l5', 'trace', PULL_URL),
    held('l6', 'trace', `https://api.GitHub.com./repos/${REPO}/issues/86421`),
  ],
  relations: {
    parent: { key: 'DESK-7', title: 'GitHub issue #86421', status: TICKET.status },
    subTickets: [{ key: 'DESK-8', title: 'Issue #86421', status: TICKET.status }],
    openSubTicketCount: 1,
    blockedBy: [{ key: 'DESK-9', title: 'Export fails', status: TICKET.status }],
    blocks: [],
  },
  activity: null,
  analysis: null,
  questions: { open: [], answered: [] },
};

const LIST_ITEM: TicketListItem = {
  ...TICKET,
  pullRequest: {
    url: PULL_URL,
    repo: REPO,
    number: 74321,
    state: 'open',
    headSha: 'a'.repeat(40),
    title: 'fix: export',
    author: { login: 'alice-gh', person: null },
    failing: [],
    checks: { verdict: 'unknown', passed: 0, failed: 0, pending: 0, fetchedAt: null },
    reviews: { decision: 'unknown', approvals: 0, changesRequested: 0, fetchedAt: null },
    closingIssues: [{ repo: REPO, number: 86421 }],
    error: null,
    staleSince: null,
    staleReason: null,
  },
};

const ENVIRONMENT = {
  key: 'dev',
  name: 'Dev',
  position: 0,
  isClosing: false,
  enabled: true,
  runningVersion: '1.116.0',
  runningSince: AT,
  coverage: { covered: 1, total: 1 },
  lastSeenAt: AT,
};

const LIFECYCLE: TicketLifecycleView = {
  configured: true,
  fixesHidden: false,
  fixMergedAt: AT,
  fixes: [
    {
      repo: REPO,
      prNumber: 74321,
      url: PULL_URL,
      source: 'close_commit',
      mergedAt: AT,
      backportOfPrNumber: null,
      covers: [],
      required: true,
      excluded: null,
      supersededAt: null,
    },
  ],
  environments: [
    { ...ENVIRONMENT, fixed: { version: '1.116.0', deployedAt: AT, prNumber: 74321 }, lapsed: null },
    { ...ENVIRONMENT, key: 'staging', fixed: null, lapsed: { version: '1.115.0', deployedAt: AT, prNumber: 74321 } },
  ],
};

const QUEUED: QueueTicket = {
  key: 'DESK-1',
  project: TICKET.project,
  title: 'GitHub issue #86421',
  type: null,
  source: 'github',
  status: TICKET.status,
  severity: null,
  priority: null,
  assignee: null,
  assignees: [],
  githubIssueUrl: ISSUE_URL,
  createdAt: AT,
  updatedAt: AT,
};

const ASKER = { userId: 'u1', handle: 'alice', name: 'alice' };
const QUEUED_QUESTION = {
  key: 'DESK-1',
  project: TICKET.project,
  title: 'GitHub issue #86421',
  id: 'q1',
  text: 'Ship it?',
  by: ASKER,
  for: ASKER,
  at: AT,
};

const QUEUE: MyQueue = {
  limit: 25,
  assigned: { total: 1, tickets: [QUEUED] },
  filedByMe: { total: 2, tickets: [{ ...QUEUED, key: 'DESK-2', title: 'Export fails', githubIssueUrl: null }, QUEUED] },
  questions: {
    forYou: { total: 1, questions: [QUEUED_QUESTION] },
    answered: { total: 1, questions: [{ ...QUEUED_QUESTION, answers: [] }] },
  },
};

const CONTEXT: WorkContext = {
  key: 'DESK-1',
  source: 'github',
  title: 'Export fails',
  repository: REPO,
  issue: { number: 86421, url: ISSUE_URL, reference: `${REPO}#86421` },
  canonicalKey: null,
  project: { key: 'shop', name: 'shop', description: null },
  seenIn: [],
  baseBranch: 'main',
  pullRequests: [{ url: PULL_URL, number: 74321, state: 'open', ci: null, review: null }],
  fixes: [
    {
      url: PULL_URL,
      repo: REPO,
      prNumber: 74321,
      source: 'close_commit',
      mergedAt: AT,
      required: true,
      excluded: false,
    },
  ],
  release: { repository: REPO, releaseTracked: TICKET.releaseTracked, tracked: false, note: null, environments: [] },
  rules: { source: 'default', text: '' },
};

const BRIEF_LINKS: ImplementationBrief['links'] = {
  pr: [held('l1', 'pr', PULL_URL)],
  issue: [held('l2', 'issue', ISSUE_URL)],
  commit: [],
  trace: [held('l4', 'trace', 'https://traces.example/abc'), held('l5', 'trace', PULL_URL)],
};

const BRIEF: ImplementationBrief = {
  ticket: TICKET,
  sections: [],
  links: BRIEF_LINKS,
  workContext: CONTEXT,
  repositories: [REPO],
  comments: [],
  omittedComments: 0,
  questions: { open: [], answered: [] },
};

const LINK_ANSWER = { link: link('l1', 'pr', PULL_URL), created: false };
const FIX_ANSWER = {
  changed: true,
  fix: { repo: REPO, prNumber: 74321, required: false, excludedReason: 'duplicate' },
  requiredFixes: 1,
};

describe('GitHub details for a viewer who sees them', () => {
  test.concurrent('every answer is passed through as it was', () => {
    expect(presentTicket(LIST_ITEM, true)).toEqual(LIST_ITEM);
    expect(presentDetail(DETAIL, true)).toEqual(DETAIL);
    expect(presentHistory(HISTORY, true)).toEqual(HISTORY);
    expect(presentLifecycle(LIFECYCLE, true)).toEqual(LIFECYCLE);
    expect(presentLinkAnswer(LINK_ANSWER, true)).toEqual(LINK_ANSWER);
    expect(presentFixAnswer(FIX_ANSWER, true)).toEqual(FIX_ANSWER);
    expect(presentQueue(QUEUE, true)).toEqual(QUEUE);
  });
});

describe('GitHub details for a viewer who does not see them', () => {
  test.concurrent('a ticket loses its issue number, issue address and pull request, and nothing else', () => {
    expect(presentTicket(TICKET, false)).toStrictEqual({
      ...TICKET,
      githubIssueNumber: null,
      githubIssueUrl: null,
    });
    expect(presentTicket(LIST_ITEM, false)).toStrictEqual({
      ...LIST_ITEM,
      githubIssueNumber: null,
      githubIssueUrl: null,
      pullRequest: null,
    });
  });

  test.concurrent('loses the issue number in the headline too, and when the issue was opened', () => {
    const row = { ...LIST_ITEM, headline: 'GitHub issue #86421', titleBy: 'github' as const, githubCreatedAt: AT };

    expect(presentTicket(row, false)).toMatchObject({ headline: 'GitHub issue', githubCreatedAt: null });
    expect(presentTicket(row, true)).toEqual(row);
  });

  test.concurrent('the author of a ticket is a desk fact: every viewer sees it as stored', () => {
    const authors = [
      { kind: 'github', userId: null, handle: 'alice', githubLogin: 'alice-gh', via: 'github' },
      { kind: 'user', userId: 'u-1', handle: 'bob', githubLogin: 'bob', via: 'mcp' },
      { kind: 'system', userId: null, handle: null, githubLogin: null, via: 'job' },
    ] as const;

    for (const author of authors) {
      expect(presentTicket({ ...TICKET, author }, false).author).toStrictEqual(author);
      expect(presentTicket({ ...LIST_ITEM, author }, false).author).toStrictEqual(author);
      expect(presentDetail({ ...DETAIL, author }, false).author).toStrictEqual(author);
    }
  });

  test.concurrent(
    'the project of a ticket is a desk fact: every viewer sees it as stored, in an item or a detail',
    () => {
      const project = { key: 'kiosk', name: 'Kiosk' };

      expect(presentTicket({ ...TICKET, project }, false).project).toStrictEqual(project);
      expect(presentTicket({ ...LIST_ITEM, project }, false).project).toStrictEqual(project);
      expect(presentDetail({ ...DETAIL, project }, false).project).toStrictEqual(project);
    },
  );

  test.concurrent('a project change in the history reads the same for every viewer', () => {
    const changes = [entry('p1', 'project', 'shop', 'kiosk'), entry('p2', 'project', null, 'shop')];

    expect(presentHistory(changes, false)).toEqual(changes);
  });

  test.concurrent('the ticket page keeps only trace links that lead elsewhere than GitHub', () => {
    const detail = presentDetail(DETAIL, false);

    expect(detail.links.map((row) => row.id)).toEqual(['l4']);
    expect(JSON.stringify(detail)).not.toMatch(GITHUB_DETAIL);
  });

  test.concurrent('an answer says how many links it holds back and who can change that, never just none', () => {
    const why = expect.stringMatching(/does not see GitHub links.*admin.*People/);
    const brief = presentImplementationBrief(BRIEF, false);

    expect(presentDetail(DETAIL, false).hiddenLinks).toEqual({ count: 5, why });
    expect(brief.hiddenLinks).toEqual({ count: 3, why });
    expect(brief.workContext.hiddenLinks).toEqual({ count: 2, why });
    expect(presentWorkContext(CONTEXT, false).hiddenLinks).toEqual({ count: 2, why });
  });

  test.concurrent('the issue a ticket was made from counts beside its links, once', () => {
    const pulls = DETAIL.links.filter((row) => row.id === 'l1');

    expect(presentDetail({ ...DETAIL, links: pulls }, false).hiddenLinks).toMatchObject({ count: 2 });
    expect(presentDetail({ ...DETAIL, links: [] }, false).hiddenLinks).toMatchObject({ count: 1 });
  });

  test.concurrent('nothing is said to be hidden where nothing is', () => {
    const traces = DETAIL.links.filter((row) => row.id === 'l4');
    const bare = { ...CONTEXT, issue: null, pullRequests: [], fixes: [] };
    const unfiled = { ...DETAIL, githubIssueUrl: null };

    expect(presentDetail({ ...unfiled, links: traces }, false)).not.toHaveProperty('hiddenLinks');
    expect(presentDetail({ ...unfiled, links: [] }, false)).not.toHaveProperty('hiddenLinks');
    expect(presentWorkContext(bare, false)).not.toHaveProperty('hiddenLinks');
    expect(presentDetail(DETAIL, true)).not.toHaveProperty('hiddenLinks');
    expect(presentImplementationBrief(BRIEF, true)).toEqual(BRIEF);
  });

  test.concurrent('a comment the desk wrote loses its GitHub numbers and links; typed comments stay', () => {
    const comments = (
      [
        ['system', `Pull request ${REPO}#74321 is open for review.`],
        ['system', 'Fix merged on GitHub: #74321, backport #74322 (issue #86421 closed).'],
        ['system', 'Deployed to Dev in v1.116.0 (fix #74321).'],
        ['github', `See ${PULL_URL}`],
        ['user', `I think ${REPO}#74321 broke this.`],
        ['agent', `Same stack as ${PULL_URL}`],
      ] as const
    ).map(([kind, body], index) => ({
      id: `c${index}`,
      body,
      kind: 'comment' as const,
      author: { kind, userId: null, handle: null },
      via: null,
      createdAt: AT,
      editedAt: null,
    }));

    expect(presentDetail({ ...DETAIL, comments }, false).comments.map((comment) => comment.body)).toEqual([
      'Pull request (hidden) is open for review.',
      'Fix merged on GitHub: (hidden), backport (hidden) (issue (hidden) closed).',
      'Deployed to Dev in v1.116.0 (fix (hidden)).',
      'See (hidden)',
      `I think ${REPO}#74321 broke this.`,
      `Same stack as ${PULL_URL}`,
    ]);
  });

  test.concurrent('a comment in the project wording still loses its GitHub numbers; typed comments stay', () => {
    const comments = (
      [
        ['system', 'Fix merged in shop: #74321, backport #74322 (issue #86421 closed).'],
        ['system', 'Fix merged: shop #74321.'],
        ['system', 'Pull request shop #74321 is open for review.'],
        ['system', 'Closed as a duplicate (shop issue #86421): not shipped.'],
        ['system', 'Closed (shop issue #86421).'],
        ['system', 'Fix merged in shop: #74321. Issue #86421 is closed.'],
        ['system', 'The error came back in Dev, from Shop web. Version 1.116.0 has fix #74321.'],
        ['github', 'Reopened (shop issue #86421).'],
        ['user', 'I think shop #74321 broke this.'],
        ['agent', 'Same stack as shop #74321'],
      ] as const
    ).map(([kind, body], index) => ({
      id: `c${index}`,
      body,
      kind: 'comment' as const,
      author: { kind, userId: null, handle: null },
      via: null,
      createdAt: AT,
      editedAt: null,
    }));

    expect(presentDetail({ ...DETAIL, comments }, false).comments.map((comment) => comment.body)).toEqual([
      'Fix merged in shop: (hidden), backport (hidden) (issue (hidden) closed).',
      'Fix merged: shop (hidden).',
      'Pull request shop (hidden) is open for review.',
      'Closed as a duplicate (shop issue (hidden)): not shipped.',
      'Closed (shop issue (hidden)).',
      'Fix merged in shop: (hidden). Issue (hidden) is closed.',
      'The error came back in Dev, from Shop web. Version 1.116.0 has fix (hidden).',
      'Reopened (shop issue (hidden)).',
      'I think shop #74321 broke this.',
      'Same stack as shop #74321',
    ]);
  });

  test.concurrent('the stand-in title of a mirrored issue loses its number in both forms; a typed title stays', () => {
    const titleOf = (title: string) => presentTicket({ ...TICKET, title }, false).title;

    expect(titleOf('GitHub issue #86421')).toBe('GitHub issue');
    expect(titleOf('Issue #86421')).toBe('Issue');
    expect(titleOf('Export fails since GitHub issue #86421')).toBe('Export fails since GitHub issue #86421');
    expect(titleOf('Export fails since Issue #86421')).toBe('Export fails since Issue #86421');
    expect(titleOf('Issue #86421 breaks export')).toBe('Issue #86421 breaks export');
    const history = [
      entry('c1', 'created', null, { status: 'new', title: 'GitHub issue #86421' }),
      entry('t1', 'title', 'GitHub issue #86421', 'Export fails'),
    ];
    expect(presentHistory(history, false).map((row) => [row.from, row.to])).toEqual([
      [null, { status: 'new', title: 'GitHub issue' }],
      ['GitHub issue', 'Export fails'],
    ]);
    const renamed = [
      entry('c2', 'created', null, { status: 'new', title: 'Issue #86421' }),
      entry('t2', 'title', 'Issue #86421', 'Export fails'),
    ];
    expect(presentHistory(renamed, false).map((row) => [row.from, row.to])).toEqual([
      [null, { status: 'new', title: 'Issue' }],
      ['Issue', 'Export fails'],
    ]);
  });

  test.concurrent('history keeps every entry in place and drops only the GitHub parts of each', () => {
    const shown = presentHistory(HISTORY, false);

    expect(shown.map((row) => row.id)).toEqual(HISTORY.map((row) => row.id));
    expect(shown.map((row) => [row.field, row.from, row.to])).toEqual([
      ['created', null, { status: 'new', title: 'Export fails' }],
      ['link', null, { kind: 'pr', state: 'open' }],
      ['link', null, { kind: 'trace', url: 'https://traces.example/abc' }],
      ['link_state', { state: 'open' }, { state: 'merged' }],
      ['fixes', { live: 0 }, { live: 1, reason: 'regression' }],
      ['fix_coverage', null, null],
      ['fix_required', { required: true }, { required: false, reason: 'duplicate' }],
      ['release_regression', null, { environment: 'dev', serviceVersion: null, fixVersion: '1.116.0' }],
      ['environment_state', null, { environment: 'dev', version: '1.116.0' }],
      ['a_field_nobody_classified', null, null],
      ['link', null, { kind: 'trace' }],
      ['comment_edited', { commentId: 'c1' }, { commentId: 'c1' }],
    ]);
  });

  test.concurrent('attachment history keeps the attachment id, type and size and nothing else', () => {
    const detail = { id: 'a1', contentType: 'image/png', sizeBytes: 2_048 };
    const shown = presentHistory(
      [
        entry('h1', 'attachment_added', null, { ...detail, fileName: 'checkout.png', uploader: 'carol' }),
        entry('h2', 'attachment_removed', { ...detail, fileName: 'checkout.png' }, null),
      ],
      false,
    );

    expect(shown.map((row) => [row.field, row.from, row.to])).toEqual([
      ['attachment_added', null, detail],
      ['attachment_removed', detail, null],
    ]);
  });

  test.concurrent('a related ticket loses the issue number of its stand-in title and keeps everything else', () => {
    const shown = presentDetail(DETAIL, false).relations;

    expect(shown.parent).toEqual({ key: 'DESK-7', title: 'GitHub issue', status: TICKET.status });
    expect(shown.subTickets).toEqual([{ key: 'DESK-8', title: 'Issue', status: TICKET.status }]);
    expect(shown.blockedBy).toEqual([{ key: 'DESK-9', title: 'Export fails', status: TICKET.status }]);
    expect(shown.openSubTicketCount).toBe(1);
    expect(shown.blocks).toEqual([]);
  });

  test.concurrent('a relation in the history keeps its kind, direction and key and nothing else', () => {
    const outgoing = { kind: 'parent', direction: 'outgoing', key: 'DESK-7' };
    const shown = presentHistory(
      [
        entry('r1', 'relation', null, { ...outgoing, title: 'GitHub issue #86421', url: ISSUE_URL }),
        entry('r2', 'relation', { ...outgoing, title: 'GitHub issue #86421' }, null),
      ],
      false,
    );

    expect(shown.map((row) => [row.field, row.from, row.to])).toEqual([
      ['relation', null, outgoing],
      ['relation', outgoing, null],
    ]);
  });

  test.concurrent('a question and an answer in the history keep the question and whom it is for', () => {
    const shown = presentHistory(
      [
        entry('q1', 'question', null, { commentId: 'c2', kind: 'question', for: 'u1', body: PULL_URL }),
        entry('q2', 'comment', null, { commentId: 'c3', kind: 'comment', answers: 'c2' }),
      ],
      false,
    );

    expect(shown.map((row) => [row.field, row.to])).toEqual([
      ['question', { commentId: 'c2', kind: 'question', for: 'u1' }],
      ['comment', { commentId: 'c3', kind: 'comment', answers: 'c2' }],
    ]);
  });

  test.concurrent('a question in the queue loses the number of its stand-in title, and nothing else', () => {
    const { questions } = presentQueue(QUEUE, false);

    expect(questions.forYou.questions).toStrictEqual([{ ...QUEUED_QUESTION, title: 'GitHub issue' }]);
    expect(questions.answered.questions.map((question) => [question.title, question.text])).toEqual([
      ['GitHub issue', 'Ship it?'],
    ]);
  });

  test.concurrent('every history field the domain writes is classified as open or redacted, never both', () => {
    const writers = ['domain/', 'github/'].map((folder) => new URL(`../../src/${folder}`, import.meta.url));
    const written = writers.flatMap((folder) =>
      readdirSync(folder).flatMap((file) =>
        [
          ...readFileSync(new URL(file, folder), 'utf8').matchAll(
            /(?:const [A-Z_]*FIELD =\s*|\bfield:\s*)'(?<name>[A-Za-z_]+)'(?:;|,\s*from:)/g,
          ),
        ].map((match) => match.groups?.name ?? ''),
      ),
    );
    const unclassified = [...written, ...PATCHABLE_FIELDS].filter(
      (field) => OPEN_HISTORY_FIELDS.has(field) === REDACTED_HISTORY_FIELDS.has(field),
    );

    expect(written).toEqual(
      expect.arrayContaining(['link', 'status', 'environment_state', 'assignees', 'comment_edited', 'release_close']),
    );
    expect(unclassified).toEqual([]);
  });

  test.concurrent('the release card keeps each environment state and hides the fix list and numbers', () => {
    expect(presentLifecycle(LIFECYCLE, false)).toEqual({
      configured: true,
      fixesHidden: true,
      fixMergedAt: AT,
      fixes: [],
      environments: [
        { ...ENVIRONMENT, fixed: { version: '1.116.0', deployedAt: AT, prNumber: null }, lapsed: null },
        {
          ...ENVIRONMENT,
          key: 'staging',
          fixed: null,
          lapsed: { version: '1.115.0', deployedAt: AT, prNumber: null },
        },
      ],
    });
  });

  test.concurrent('the queue keeps its totals and loses the stand-in title number and the issue address', () => {
    const shown = presentQueue(QUEUE, false);

    expect(shown.assigned.total).toBe(1);
    expect(shown.filedByMe.total).toBe(2);
    expect(shown.assigned.tickets).toStrictEqual([{ ...QUEUED, title: 'GitHub issue', githubIssueUrl: null }]);
    expect(shown.filedByMe.tickets.map((ticket) => [ticket.key, ticket.title, ticket.githubIssueUrl])).toEqual([
      ['DESK-2', 'Export fails', null],
      ['DESK-1', 'GitHub issue', null],
    ]);
    expect(JSON.stringify(shown)).not.toMatch(GITHUB_DETAIL);
  });

  test.concurrent('a queue ticket keeps every assignee, primary first, and loses only the issue address', () => {
    const people = [
      { id: 'u-2', handle: 'bob', githubLogin: 'bob' },
      { id: 'u-1', handle: 'alice', githubLogin: null },
    ];
    const queue: MyQueue = {
      ...QUEUE,
      assigned: { total: 1, tickets: [{ ...QUEUED, assignee: { id: 'u-2', handle: 'bob' }, assignees: people }] },
    };

    const shown = presentQueue(queue, false);

    expect(shown.assigned.tickets[0]?.assignee).toStrictEqual({ id: 'u-2', handle: 'bob' });
    expect(shown.assigned.tickets[0]?.assignees).toStrictEqual(people);
    expect(shown.assigned.tickets[0]?.githubIssueUrl).toBeNull();
  });

  test.concurrent('adding a link or ruling a fix answers without echoing the pull request', () => {
    expect(presentLinkAnswer(LINK_ANSWER, false)).toStrictEqual({ created: false });
    expect(presentFixAnswer(FIX_ANSWER, false)).toStrictEqual({ changed: true, requiredFixes: 1 });
  });
});
