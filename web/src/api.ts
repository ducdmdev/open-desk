import { epochMs, nowIso } from '@web/format.ts';
import { z } from 'zod';

const isoTimestamp = z.iso.datetime({ offset: true });

const UserRoleSchema = z.enum(['admin', 'member', 'collector']);
const CategorySchema = z.enum(['open', 'active', 'done']);
const SeveritySchema = z.enum(['S1', 'S2', 'S3', 'S4']);
const PrioritySchema = z.enum(['P1', 'P2', 'P3', 'P4']);
const ConfidenceSchema = z.enum(['high', 'medium', 'low']);
const TicketSourceSchema = z.enum(['error', 'github', 'desk']);
const TicketTypeSchema = z.enum(['bug', 'feature', 'task']);
const LIFECYCLE_ROLES = ['fix_merged', 'deployed', 'in_review', 'released'] as const;
const LifecycleRoleSchema = z.enum(LIFECYCLE_ROLES);
const BoardVisibilitySchema = z.enum(['column', 'archive']);
const ReleaseTrackingSchema = z.enum(['auto', 'tracked', 'untracked']);
const TrackingOutcomeSchema = z.enum(['tracked', 'untracked']);
const TrackingVerdictSourceSchema = z.enum(['override', 'rule', 'default']);
const InstallationSchema = z.object({
  name: z.string().nonempty(),
  accent: z.string().nonempty(),
  signIn: z.enum(['invitation', 'organization-or-invitation']).nullish(),
});
export type Installation = z.infer<typeof InstallationSchema>;
export type InstallationSettings = Pick<Installation, 'name' | 'accent'>;

const MeSchema = z.object({
  id: z.string().nonempty(),
  handle: z.string().nonempty(),
  displayName: z.string().nullish(),
  email: z.string().nullish(),
  role: UserRoleSchema,
  githubLogin: z.string().nullish(),
  avatarUrl: z.string().nullish(),
  disabled: z.boolean(),
  deskVersion: z.string().nullish(),
  createdAt: isoTimestamp,
  via: z.enum(['session', 'token']),
  expiresAt: isoTimestamp,
  errorSourceId: z.string().nullish(),
  githubVisible: z.boolean().nullish(),
  lastVisitAt: isoTimestamp.nullish(),
  aiClientUsed: z.boolean().nullish(),
});

const StatusRefSchema = z.object({
  key: z.string().nonempty(),
  name: z.string().nonempty(),
  category: CategorySchema,
  color: z.string(),
});

const EvidenceSchema = z.object({
  excerpt: z.string(),
  errorCode: z.string().nullish(),
  exceptionType: z.string().nullish(),
  traceIds: z.array(z.string()),
});

const PullCiVerdictSchema = z.enum(['success', 'failure', 'pending', 'none', 'unknown']);
const PullReviewDecisionSchema = z.enum(['approved', 'changes_requested', 'none', 'unknown']);

const PullAuthorSchema = z.object({
  login: z.string().nonempty(),
  person: z.object({ id: z.string().nonempty(), name: z.string() }).nullable(),
});

const PullEvidenceSchema = z.object({
  url: z.string().nonempty(),
  repo: z.string().nonempty(),
  number: z.number().int(),
  state: z.enum(['draft', 'open']),
  headSha: z.string().nonempty(),
  title: z.string().nullish(),
  author: PullAuthorSchema.nullish(),
  failing: z.array(z.string()).nullish(),
  staleSince: isoTimestamp.nullish(),
  staleReason: z.string().nullish(),
  checks: z.object({
    verdict: PullCiVerdictSchema,
    passed: z.number().int(),
    failed: z.number().int(),
    pending: z.number().int(),
    fetchedAt: isoTimestamp.nullish(),
  }),
  reviews: z.object({
    decision: PullReviewDecisionSchema,
    approvals: z.number().int(),
    changesRequested: z.number().int(),
    fetchedAt: isoTimestamp.nullish(),
  }),
  closingIssues: z.array(z.object({ repo: z.string().nonempty(), number: z.number().int() })),
  error: z.string().nullish(),
});

const LifecycleSummarySchema = z.object({
  fixMergedAt: isoTimestamp.nullish(),
  environments: z.array(
    z.object({
      key: z.string().nonempty(),
      name: z.string(),
      statusKey: z.string().nullish(),
      isClosing: z.boolean().nullish(),
      runningVersion: z.string().nullish(),
      runningSince: isoTimestamp.nullish(),
      fixed: z.boolean(),
      lapsed: z.boolean().nullish(),
      covered: z.number().int().nullish(),
      total: z.number().int().nullish(),
      fixedAt: isoTimestamp.nullish(),
      fixedVersion: z.string().nullish(),
    }),
  ),
});

const ReleaseTrackedSchema = z.object({
  tracked: z.boolean(),
  by: TrackingVerdictSourceSchema,
  rulePosition: z.number().int().nullish(),
  ruleSummary: z.string().nullish(),
  note: z.string().nullish(),
});

const ReleaseTrackingAuthorSchema = z.object({ handle: z.string(), at: isoTimestamp });
export function idSelector(userId: string): string {
  return `id:${userId}`;
}

const AssigneeSchema = z.object({
  id: z.string().nonempty(),
  handle: z.string(),
  githubLogin: z.string().nullish(),
});

const HistoryViaSchema = z.enum(['ui', 'mcp', 'api', 'job', 'github']);

const TicketAuthorSchema = z.object({
  kind: z.enum(['user', 'github', 'system', 'agent']),
  userId: z.string().nullish(),
  handle: z.string().nullish(),
  githubLogin: z.string().nullish(),
  via: HistoryViaSchema.nullish(),
});

const TicketProjectSchema = z.object({ key: z.string().nonempty(), name: z.string().nonempty() });

const OccurrencesSchema = z.object({
  count: z.number().int(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});

const ActivitySchema = z.object({
  days: z.array(z.object({ day: z.string(), count: z.number().int() })),
  versions: z.array(
    z.object({
      environment: z.string(),
      serviceVersion: z.string().nullish(),
      count: z.number().int(),
      lastSeenAt: z.string(),
    }),
  ),
  environmentTotals: z.array(z.object({ environment: z.string(), count: z.number().int() })).nullish(),
  hours: z.object({ from: isoTimestamp, counts: z.array(z.number().int()) }).nullish(),
  releases: z.array(z.object({ environment: z.string(), version: z.string(), at: isoTimestamp })).nullish(),
});

const AnalysisSchema = z.object({
  model: z.string(),
  finishedAt: z.string(),
  confidenceReason: z.string().nullish(),
});

const QuestionPersonSchema = z.object({
  userId: z.string().nonempty(),
  handle: z.string(),
  name: z.string().nonempty(),
});

const QuestionSchema = z.object({
  id: z.string().nonempty(),
  text: z.string(),
  by: QuestionPersonSchema,
  for: QuestionPersonSchema.nullable(),
  at: isoTimestamp,
});

const RowQuestionSchema = QuestionSchema.extend({ textCut: z.boolean() });

const AnswerSchema = z.object({
  id: z.string().nonempty(),
  text: z.string(),
  by: QuestionPersonSchema,
  via: HistoryViaSchema.nullish(),
  at: isoTimestamp,
});

const TicketQuestionsSchema = z.object({
  open: z.array(QuestionSchema),
  answered: z.array(QuestionSchema.extend({ answers: z.array(AnswerSchema) })),
});

const TicketSchema = z.object({
  id: z.string().nonempty(),
  occurrences: OccurrencesSchema.nullish(),
  key: z.string().nonempty(),
  number: z.number().int(),
  title: z.string(),
  headline: z.string().nullish(),
  titleBy: z.enum(['desk', 'person', 'agent', 'github']).nullish(),
  githubCreatedAt: isoTimestamp.nullish(),
  status: StatusRefSchema,
  severity: SeveritySchema.nullish(),
  priority: PrioritySchema.nullish(),
  assignee: z.object({ id: z.string().nonempty(), handle: z.string() }).nullish(),
  assignees: z.array(AssigneeSchema).default([]),
  summary: z.string().nullish(),
  environments: z.array(z.string()),
  evidence: EvidenceSchema.nullish(),
  suspectedRootCause: z.string().nullish(),
  component: z.string().nullish(),
  reproduction: z.string().nullish(),
  suggestedFix: z.string().nullish(),
  expectedResult: z.string().nullish(),
  acceptanceCriteria: z.string().nullish(),
  type: TicketTypeSchema.nullish(),
  confidence: ConfidenceSchema.nullish(),
  triageModel: z.string().nullish(),
  fingerprintId: z.string().nullish(),
  fingerprintRef: z.string().nullish(),
  canonicalTicketId: z.string().nullish(),
  canonicalKey: z.string().nullish(),
  muted: z.boolean().nullish(),
  labels: z.array(z.string()),
  regressedAt: isoTimestamp.nullish(),
  githubIssueNumber: z.number().int().nullish(),
  githubIssueUrl: z.string().nullish(),
  source: TicketSourceSchema,
  githubRepo: z.string().nullish(),
  githubLabels: z.array(z.string()),
  project: TicketProjectSchema,
  closedAt: isoTimestamp.nullish(),
  releaseTracking: ReleaseTrackingSchema.nullish(),
  releaseTracked: ReleaseTrackedSchema.nullish(),
  releaseTrackingBy: ReleaseTrackingAuthorSchema.nullish(),
  lifecycle: LifecycleSummarySchema.nullish(),
  pullRequest: PullEvidenceSchema.nullish(),
  untoldPull: z.boolean().nullish(),
  createdAt: isoTimestamp,
  createdBy: z.string(),
  author: TicketAuthorSchema.nullish(),
  updatedAt: isoTimestamp.nullish(),
  updatedBy: z.string().nullish(),
  closedBy: z
    .object({
      kind: z.enum(['user', 'system', 'agent', 'github']),
      handle: z.string().nullish(),
      via: HistoryViaSchema.nullish(),
      withoutComment: z.boolean().nullish(),
    })
    .nullish(),
  errorsDay: z.object({ now: z.number().int().nonnegative(), before: z.number().int().nonnegative() }).nullish(),
  statusSince: isoTimestamp.nullish(),
  blockedBy: z.array(z.string().nonempty()).nullish(),
  regressedIn: z.string().nonempty().nullish(),
  question: RowQuestionSchema.nullish(),
  openQuestions: z.number().int().nonnegative().nullish(),
});

const ActorSchema = z.object({
  kind: z.enum(['user', 'system', 'agent', 'github']),
  userId: z.string().nullish(),
  handle: z.string().nullish(),
});

const CommentSchema = z.object({
  id: z.string().nonempty(),
  body: z.string(),
  kind: z.enum(['comment', 'feedback', 'question']),
  answers: z.string().nullish(),
  author: ActorSchema,
  via: HistoryViaSchema.nullish(),
  createdAt: isoTimestamp,
  editedAt: isoTimestamp.nullish(),
});

const HistoryEntrySchema = z.object({
  id: z.string().nonempty(),
  field: z.string(),
  from: z.unknown(),
  to: z.unknown(),
  via: HistoryViaSchema,
  forced: z.boolean(),
  actor: ActorSchema,
  createdAt: isoTimestamp,
  pull: z
    .object({
      repo: z.string().nonempty(),
      number: z.number().int(),
      title: z.string().nullish(),
      author: PullAuthorSchema.nullish(),
    })
    .nullish(),
  place: z.object({ name: z.string().nonempty(), project: z.string().nullable(), closing: z.boolean() }).nullish(),
});

const LinkSchema = z.object({
  id: z.string().nonempty(),
  kind: z.enum(['pr', 'issue', 'commit', 'trace']),
  url: z.string(),
  number: z.number().int().nullish(),
  state: z.string().nullish(),
  title: z.string().nullish(),
  author: PullAuthorSchema.nullish(),
  evidence: PullEvidenceSchema.nullish(),
  createdAt: isoTimestamp,
});

const RelationPeerSchema = z.object({
  key: z.string().nonempty(),
  title: z.string(),
  status: StatusRefSchema,
});

const TicketRelationsSchema = z.object({
  parent: RelationPeerSchema.nullable(),
  subTickets: z.array(RelationPeerSchema),
  openSubTicketCount: z.number().int().nonnegative(),
  blockedBy: z.array(RelationPeerSchema),
  blocks: z.array(RelationPeerSchema),
});

const RelationKindSchema = z.enum(['parent', 'blocked_by']);

const LinkCandidateSchema = z.object({
  key: z.string().nonempty(),
  title: z.string(),
  headline: z.string(),
  severity: SeveritySchema.nullable(),
  project: TicketProjectSchema,
  status: StatusRefSchema,
  errors: z.object({ count: z.number().int(), lastSeenAt: isoTimestamp }).nullable(),
  refusal: z.enum(['self', 'listed', 'closed', 'grouped', 'part', 'waits', 'other_project', 'no_error']).nullish(),
});

const LinkCandidatesBody = z.object({ candidates: z.array(LinkCandidateSchema) }).transform((body) => body.candidates);

const RelationChangedSchema = z.object({ changed: z.boolean() });

const BoardViewAssigneeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }),
  z.object({ kind: z.literal('me') }),
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('nobody') }),
  z.object({ kind: z.literal('user'), id: z.string().nonempty(), handle: z.string().nonempty() }),
]);

const BoardViewCreatorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }),
  z.object({ kind: z.literal('me') }),
  z.object({ kind: z.literal('user'), id: z.string().nonempty(), handle: z.string().nonempty() }),
]);

const BoardViewFiltersSchema = z.object({
  text: z.string(),
  submitted: z.boolean().default(false),
  origin: z.object({ source: TicketSourceSchema.nullable(), project: z.string().nullable() }),
  assignee: BoardViewAssigneeSchema,
  createdBy: BoardViewCreatorSchema.nullish(),
  label: z.string().nullable(),
  severity: SeveritySchema.nullable(),
  priority: PrioritySchema.nullable(),
  environment: z.string().nullable(),
  muted: z.boolean().nullish(),
  kind: z.enum(['error', 'bug', 'issue', 'filed']).nullish(),
  is: z.enum(['new', 'failing', 'blocked']).nullish(),
  order: z.enum(['urgent', 'changed', 'often', 'seen']).nullish(),
});

const SavedBoardViewSchema = z.object({
  id: z.string().nonempty(),
  name: z.string().nonempty(),
  filters: BoardViewFiltersSchema,
});

const SavedBoardViewListBody = z.object({ views: z.array(SavedBoardViewSchema) }).transform((body) => body.views);
const SavedBoardViewBody = z.object({ view: SavedBoardViewSchema }).transform((body) => body.view);
const BoardViewDeletedSchema = z.object({ deleted: z.string().nonempty() });

const NotificationSchema = z.object({
  id: z.string().nonempty(),
  kind: z.enum(['assigned', 'commented', 'moved', 'asked', 'answered', 'attached', 'reopened', 'released']),
  ticketKey: z.string().nonempty(),
  ticketTitle: z.string(),
  headline: z.string().nullish(),
  actorName: z.string().nonempty().nullable(),
  byYou: z.boolean().nullish(),
  statusName: z.string().nullable(),
  environmentName: z.string().nullish(),
  via: HistoryViaSchema.nullish(),
  createdAt: z.string().nonempty(),
});

const NotificationFeedSchema = z.object({
  notifications: z.array(NotificationSchema),
  unreadCount: z.number().int().nonnegative(),
  nextCursor: z.string().nonempty().nullable(),
});

const GroupedTicketSchema = z.object({
  key: z.string().nonempty(),
  title: z.string(),
  status: z.object({ key: z.string(), name: z.string(), color: z.string() }),
  count: z.number().int().nullish(),
  lastSeenAt: z.string().nullish(),
  muted: z.boolean(),
});

const AnalysisControlSchema = z.object({
  running: z.boolean(),
  cannotStart: z.object({ reason: z.string(), message: z.string() }).nullable(),
  lastProblem: z.string().nullable(),
  lastRun: z.object({ end: z.string().nonempty(), code: z.string().nullable(), at: isoTimestamp }).nullish(),
});

const MutedBody = z.object({ muted: z.boolean(), changed: z.boolean(), ticket: TicketSchema.nullish() });
const GroupedBody = z.object({
  under: z.string(),
  movedKeys: z.array(z.string()),
  changed: z.boolean(),
  ticket: TicketSchema.nullish(),
});
const UngroupedBody = z.object({ ungrouped: z.literal(true), ticket: TicketSchema.nullish() });
const RetriagedBody = z.object({ queued: z.boolean() });

const PersonFieldSchema = z.object({
  field: z.string().nonempty(),
  by: z.string().nullable(),
  via: HistoryViaSchema.nullish(),
});

const ErrorPlaceSchema = z.object({ service: z.string(), operation: z.string().nullable() });

const PeerErrorsSchema = z.object({
  key: z.string().nonempty(),
  count: z.number().int(),
  lastSeenAt: isoTimestamp,
  muted: z.boolean(),
});

const LockedOutSchema = z.object({ id: z.string().nonempty(), name: z.string() });

const PeerHeadlineSchema = z.object({ key: z.string().nonempty(), headline: z.string() });

const TicketDetailSchema = TicketSchema.extend({
  comments: z.array(CommentSchema),
  history: z.array(HistoryEntrySchema),
  links: z.array(LinkSchema),
  relations: TicketRelationsSchema.nullish(),
  analysisGap: z.string().nullish(),
  activity: ActivitySchema.nullish(),
  analysis: AnalysisSchema.nullish(),
  analysisControl: AnalysisControlSchema.nullish(),
  grouped: z.array(GroupedTicketSchema).nullish(),
  hiddenLinks: z.object({ count: z.number().int().positive(), why: z.string().nonempty() }).nullish(),
  personFields: z.array(PersonFieldSchema).nullish(),
  questions: TicketQuestionsSchema.nullish(),
  errorPlace: ErrorPlaceSchema.nullish(),
  historyTotal: z.number().int().nullish(),
  peerErrors: z.array(PeerErrorsSchema).nullish(),
  lockedOut: z.array(LockedOutSchema).nullish(),
  projectLabels: z.array(z.string()).nullish(),
  peerHeadlines: z.array(PeerHeadlineSchema).nullish(),
});

const BodySearchCoverageSchema = z.enum(['complete', 'partial', 'rate_limited', 'unavailable', 'skipped']);

const TicketListSchema = z.object({
  tickets: z.array(TicketSchema),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
  statusTotals: z.record(z.string(), z.number().int()).nullish(),
  githubBodySearch: BodySearchCoverageSchema.nullish(),
});

const Counts = z.record(z.string(), z.number().int());

const TicketChoicesSchema = z.object({
  severity: Counts,
  priority: Counts,
  kind: z.object({
    error: z.number().int(),
    bug: z.number().int(),
    issue: z.number().int(),
    filed: z.number().int(),
  }),
  who: z.object({ nobody: z.number().int(), people: Counts }),
  by: Counts,
  label: z.array(z.object({ name: z.string(), count: z.number().int() })),
  environment: z.array(z.object({ project: z.string(), values: z.array(z.string()), count: z.number().int() })),
  muted: z.number().int(),
});

const ArchivedSchema = z.object({
  to: z.string().nonempty(),
  results: z.array(
    z.object({
      key: z.string().nonempty(),
      outcome: z.enum(['archived', 'already_archived', 'not_closed', 'not_allowed', 'not_found']),
      from: z.string().nullish(),
    }),
  ),
});

const ActivityChangeSchema = z.object({
  id: z.string().nonempty(),
  at: isoTimestamp,
  field: z.string(),
  from: z.unknown(),
  to: z.unknown(),
  via: HistoryViaSchema,
  forced: z.boolean(),
  actor: ActorSchema.omit({ handle: true }).extend({ name: z.string().nullish() }),
  text: z.string().nullish(),
  textCut: z.boolean().nullish(),
  fileName: z.string().nullish(),
  pull: z
    .object({
      repo: z.string().nonempty(),
      number: z.number().int(),
      title: z.string().nullish(),
      author: PullAuthorSchema.nullish(),
    })
    .nullish(),
  correctsGuess: z.boolean().nullish(),
});

const ActivityTicketSchema = z.object({
  key: z.string().nonempty(),
  title: z.string(),
  headline: z.string().nullish(),
  project: TicketProjectSchema,
  severity: SeveritySchema.nullish(),
  status: StatusRefSchema,
  source: TicketSourceSchema,
  type: TicketTypeSchema.nullish(),
  muted: z.boolean(),
  lastAt: isoTimestamp,
  changes: z.array(ActivityChangeSchema),
  omitted: z.number().int().nonnegative(),
});

const ActivityFeedSchema = z.object({
  since: isoTimestamp,
  until: isoTimestamp,
  totals: z.object({
    changes: z.number().int().nonnegative(),
    throughClients: z.number().int().nonnegative(),
    tickets: z.number().int().nonnegative(),
  }),
  tickets: z.array(ActivityTicketSchema),
  nextCursor: z.string().nonempty().nullable(),
});

const PersonSchema = z.object({
  id: z.string().nonempty(),
  handle: z.string(),
  displayName: z.string().nullish(),
  lockedOut: z.boolean().nullish(),
});

const PeopleBody = z.object({ people: z.array(PersonSchema) }).transform((body) => body.people);

const PEOPLE_AT_ONCE = 200;

const TemplateFieldSchema = z.enum([
  'summary',
  'reproduction',
  'expectedResult',
  'acceptanceCriteria',
  'environments',
  'component',
  'severity',
]);

const TemplateSectionSchema = z.object({
  id: z.string().nonempty(),
  field: TemplateFieldSchema,
  label: z.string().nonempty(),
  required: z.boolean(),
  input: z.enum(['text', 'line', 'list', 'severity']),
  help: z.string(),
  placeholder: z.string(),
});

const TicketTemplateSchema = z.object({
  type: TicketTypeSchema,
  label: z.string().nonempty(),
  description: z.string(),
  sections: z.array(TemplateSectionSchema),
});

const AttachmentLimitsSchema = z.object({
  maxBytes: z.number().int().positive(),
  perTicket: z.number().int().positive(),
});

const TicketTemplatesSchema = z.object({
  templates: z.array(TicketTemplateSchema),
  title: z.object({ help: z.string().nonempty() }),
  attachments: AttachmentLimitsSchema.nullable(),
});

const CreatedTicketSchema = z.object({ ticket: TicketSchema });

const AssigneesSetSchema = z.object({ ticket: TicketSchema, changed: z.boolean() });

const WorkflowTransitionSchema = z.object({
  id: z.string().nonempty(),
  from: z.string(),
  to: z.string(),
  name: z.string(),
});

function createWorkflowSchema(warn: (message: string) => void) {
  const role = LifecycleRoleSchema.nullish().catch((context) => {
    warn(
      `The desk sent the lifecycle role ${JSON.stringify(context.input)}, which this page does not know; it is read as no role.`,
    );
    return null;
  });
  return z.object({
    statuses: z.array(
      z.object({
        id: z.string().nonempty(),
        key: z.string().nonempty(),
        name: z.string().nonempty(),
        position: z.number(),
        category: CategorySchema,
        color: z.string(),
        isInitial: z.boolean(),
        isTerminal: z.boolean(),
        lifecycleRole: role,
        boardVisibility: BoardVisibilitySchema.nullish(),
      }),
    ),
    transitions: z.array(WorkflowTransitionSchema),
    revision: z.string().nonempty(),
    statusProjects: z.record(z.string(), z.array(z.string())).nullish(),
    deleted: z.array(z.object({ key: z.string().nonempty(), name: z.string() })).nullish(),
  });
}

const TrackingRuleSchema = z.object({
  position: z.number().int(),
  outcome: TrackingOutcomeSchema,
  labels: z.array(z.string()),
  sources: z.array(TicketSourceSchema),
  types: z.array(TicketTypeSchema),
  repos: z.array(z.string()),
  note: z.string().nullish(),
  summary: z.string(),
});

const TrackingRulesSchema = z.object({ rules: z.array(TrackingRuleSchema), revision: z.string().nonempty() });

const TrackingRulesSavedSchema = TrackingRulesSchema.extend({
  closed: z.array(z.object({ key: z.string().nonempty(), from: z.string() })),
  failed: z.array(z.string().nonempty()),
});

const PRIVACY_PROFILES = ['standard', 'healthcare-de', 'off'] as const;
export type PrivacyProfile = (typeof PRIVACY_PROFILES)[number];

const REPO_ISSUES = ['all', 'labelled', 'off'] as const;
export type RepoIssues = (typeof REPO_ISSUES)[number];

const RepoSettingSchema = z.object({ repo: z.string(), issues: z.enum(REPO_ISSUES) });

const ProjectViewSchema = z.object({
  key: z.string().nonempty(),
  name: z.string().nonempty(),
  description: z.string().nullish(),
  isDefault: z.boolean(),
  repos: z.array(RepoSettingSchema),
  areaLabels: z.array(z.string()),
  issueLabels: z.array(z.string()),
  workRules: z.string().nullish(),
  privacy: z.enum(PRIVACY_PROFILES),
  agentEnabled: z.boolean(),
  agentDailyUsdCap: z.number().nullable(),
  revision: z.number().int(),
});

const TokenRatesSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
});

const AgentModelSchema = z.object({
  model: z.string().nonempty(),
  price: TokenRatesSchema.extend({
    long: TokenRatesSchema.extend({ promptTokensOver: z.number().int() }).nullish(),
  }),
  effort: z.boolean(),
  taskBudget: z.boolean(),
});

const CustomAgentModelSchema = z.object({ price: TokenRatesSchema, effort: z.boolean(), taskBudget: z.boolean() });

const AgentSchema = z.object({
  hasApiKey: z.boolean(),
  settings: z.object({
    model: z.string().nonempty(),
    dailyUsdCap: z.number(),
    custom: CustomAgentModelSchema.nullable(),
  }),
  settingsReadable: z.boolean(),
  priceKnown: z.boolean(),
  models: z.array(AgentModelSchema),
  spentUsd: z.number(),
  projects: z.array(
    z.object({
      key: z.string().nonempty(),
      name: z.string(),
      agentEnabled: z.boolean(),
      dailyUsdCap: z.number().nullable(),
      spentUsd: z.number(),
      skipped: z.object({
        agent_off: z.number().int(),
        daily_cap: z.number().int(),
        project_cap: z.number().int(),
        daily_cap_too_low: z.number().int(),
        project_cap_too_low: z.number().int(),
        unknown_price: z.number().int(),
        settings_unreadable: z.number().int(),
      }),
    }),
  ),
});

const LessonStatsSchema = z.object({
  months: z.array(
    z.object({
      month: z.string().nonempty(),
      project: z.string().nonempty(),
      total: z.number().int(),
      confirmed: z.number().int(),
      partial: z.number().int(),
      missed: z.number().int(),
      noFixPr: z.number().int(),
      noPrediction: z.number().int(),
    }),
  ),
});

const repoStatusFields = {
  repo: z.string().nonempty(),
  lastReadAt: z.string().nonempty().nullable(),
  installUrl: z.url({ protocol: /^https?$/ }).nullable(),
};

const RepoStatusSchema = z.discriminatedUnion('state', [
  z.object({ ...repoStatusFields, state: z.enum(['not_read_yet', 'connected', 'app_not_installed', 'not_found']) }),
  z.object({ ...repoStatusFields, state: z.literal('permission_missing'), permissions: z.array(z.string()) }),
  z.object({ ...repoStatusFields, state: z.literal('rate_limited'), until: z.string().nonempty() }),
]);

const ProjectsSchema = z.object({ projects: z.array(ProjectViewSchema) });
const ProjectBody = z.object({ project: ProjectViewSchema }).transform((body) => body.project);
const ProjectDetailBody = z
  .object({ project: ProjectViewSchema.extend({ repoStates: z.array(RepoStatusSchema).nullable() }) })
  .transform((body) => body.project);
const ProjectRemovedSchema = z.object({ removed: z.string().nonempty() });

function counted<T extends z.ZodType>(item: T) {
  return z.object({ count: z.number().int(), tickets: z.array(item) });
}

const MoveStatusSchema = z.object({ key: z.string().nonempty(), name: z.string().nonempty() });

const MovePreviewSchema = z.object({
  project: z.object({ key: z.string().nonempty(), name: z.string().nonempty() }),
  includeFinished: z.boolean(),
  count: z.number().int(),
  from: z.array(z.object({ key: z.string().nonempty(), name: z.string().nonempty(), count: z.number().int() })),
  tickets: z.array(z.object({ key: z.string().nonempty(), title: z.string(), from: z.string().nonempty() })),
  statusChanges: counted(z.object({ key: z.string().nonempty(), from: z.string(), to: z.string() })),
  closes: counted(z.string().nonempty()),
  finished: counted(z.string().nonempty()),
  skipped: counted(
    z.object({
      key: z.string().nonempty(),
      title: z.string(),
      by: z.string().nullable(),
      via: HistoryViaSchema,
    }),
  ),
  stricter: z.boolean(),
  digest: z.string().nonempty(),
  rows: z.object({
    offset: z.number().int(),
    limit: z.number().int(),
    total: z.number().int(),
    tickets: z.array(
      z.object({
        key: z.string().nonempty(),
        title: z.string(),
        from: z.string(),
        status: MoveStatusSchema,
        assignees: z.array(AssigneeSchema),
        outcome: z.enum(['moves', 'closes', 'finished', 'chosen']),
        to: MoveStatusSchema.nullable(),
        cleaned: z.boolean(),
        chosenBy: z.object({ by: z.string().nullable(), via: HistoryViaSchema }).nullable(),
      }),
    ),
  }),
});
const MovePreviewBody = z.object({ preview: MovePreviewSchema }).transform((body) => body.preview);
const MovedSchema = z.object({
  moved: z.object({
    moved: z.number().int(),
    statusChanged: z.number().int(),
    closed: z.number().int(),
    left: counted(z.string().nonempty()),
  }),
});
const MovedBody = MovedSchema.transform((body) => body.moved);

const ProjectProblemSchema = z.object({
  field: z.string().nonempty(),
  code: z.string().nonempty(),
});

const ProjectConflictSchema = z.object({ value: z.string().nonempty(), key: z.string().nonempty() });

const TrackedEnvironmentSchema = z.object({
  id: z.string().nonempty(),
  project: z.string().nonempty(),
  key: z.string().nonempty(),
  name: z.string(),
  position: z.number(),
  versionUrl: z.string().nullish(),
  versionField: z.string(),
  repo: z.string(),
  isClosing: z.boolean(),
  statusKey: z.string().nullish(),
  graceMs: z.number().int(),
  pollIntervalMs: z.number().int(),
  enabled: z.boolean(),
  lastPolledAt: isoTimestamp.nullish(),
  lastPollError: z.string().nullish(),
  lastPollMissing: z
    .object({ field: z.string(), present: z.boolean(), found: z.array(z.string()), more: z.boolean() })
    .nullish(),
  lastVersion: z.string().nullish(),
  lastGoodAt: isoTimestamp.nullish(),
  runningSince: isoTimestamp.nullish(),
});

const ERROR_SOURCE_HEALTH = [
  'off',
  'waiting',
  'healthy',
  'failing',
  'limited',
  'unknown',
  'broken',
  'no_token',
] as const;

const ErrorSourceSchema = z.object({
  key: z.string().nonempty(),
  project: z.string().nonempty(),
  displayName: z.string(),
  kind: z.string().nonempty(),
  kindLabel: z.string().nullish(),
  environment: z.string(),
  services: z.array(z.string()),
  enabled: z.boolean(),
  settings: z.record(z.string(), z.unknown()),
  issues: z.array(z.object({ path: z.array(z.string()), code: z.string() })).nullish(),
  revision: z.number().int(),
  createdAt: isoTimestamp.nullish(),
});

const SourceTokenSchema = z.object({
  id: z.string().nonempty(),
  prefix: z.string(),
  createdAt: isoTimestamp,
  expiresAt: isoTimestamp.nullish(),
  lastUsedAt: isoTimestamp.nullish(),
});

const IssuedSourceTokenSchema = SourceTokenSchema.extend({
  token: z.string().nonempty(),
  curl: z.string().nonempty().nullish(),
  otlpEnv: z.string().nonempty().nullish(),
});

const ReadProblemSchema = z.object({ code: z.string().nonempty(), stream: z.string().nullable(), since: isoTimestamp });

const IgnoredReportsSchema = z.object({
  count: z.number().int(),
  lastAt: isoTimestamp,
  reason: z.enum(['level', 'ignore_rule']),
});

const ListedErrorSourceSchema = ErrorSourceSchema.extend({
  lastErrorAt: isoTimestamp.nullish(),
  ignored: IgnoredReportsSchema.nullish(),
  health: z.enum(ERROR_SOURCE_HEALTH),
  problem: ReadProblemSchema.nullish(),
  tokens: z.array(SourceTokenSchema).nullish(),
});

const SourceKindSchema = z.object({
  kind: z.string().nonempty(),
  label: z.string(),
  offer: z.string().nullish(),
  offerHint: z.string().nullish(),
  pulls: z.boolean(),
  heartbeat: z.boolean(),
  sourceTokens: z.boolean(),
  protocol: z.enum(['http', 'otlp']).nullish(),
  fields: z.array(
    z.object({
      name: z.string().nonempty(),
      label: z.string(),
      hint: z.string().nullish(),
      placeholder: z.string().nullish(),
      choices: z.array(z.object({ value: z.string(), label: z.string(), hint: z.string().nullish() })).nullish(),
      advanced: z.boolean().nullish(),
    }),
  ),
});

const ErrorSourcesBody = z.object({
  errorSources: z.array(ListedErrorSourceSchema),
  kinds: z.array(SourceKindSchema),
  retiredKeys: z.array(z.string()).nullish(),
});
const ErrorSourceBody = z.object({ errorSource: ErrorSourceSchema }).transform((body) => body.errorSource);
const ErrorSourceCreatedBody = z.object({ errorSource: ErrorSourceSchema, issued: IssuedSourceTokenSchema.nullish() });
const KeySuggestionBody = z.object({ key: z.string().nullable() }).transform((body) => body.key);
const SourceTokenIssuedBody = z.object({ issued: IssuedSourceTokenSchema }).transform((body) => body.issued);
const SourceTokenRevokedBody = z.object({ revoked: z.literal(true) });

const ErrorSourceScanSchema = z.object({
  report: z.object({
    sources: z.array(
      z.object({
        source: z.string().nonempty(),
        status: z.enum(['ok', 'error']),
        read: z.number().int(),
        accepted: z.number().int(),
        ignored: z.number().int(),
        rejected: z.number().int(),
        failed: z.number().int(),
        truncated: z.boolean(),
        limited: z.boolean().nullish(),
        error: z.string().nullish(),
      }),
    ),
  }),
});

const FirstTicketSchema = z.object({ key: z.string().nonempty(), title: z.string(), project: z.string().nonempty() });

const SourceStatusBody = z.object({
  state: z.enum(ERROR_SOURCE_HEALTH),
  ticketCount: z.number().int(),
  firstTicket: FirstTicketSchema.nullable(),
});

const WorkRulesBody = z.object({ source: z.string(), rules: z.array(z.string()) });

const ProjectOverviewBody = z.object({
  githubApp: z.boolean(),
  projects: z.array(
    z.object({
      key: z.string().nonempty(),
      name: z.string(),
      isDefault: z.boolean(),
      agentEnabled: z.boolean(),
      openTickets: z.number().int(),
      sources: z.array(
        z.object({
          key: z.string().nonempty(),
          displayName: z.string(),
          kind: z.string().nonempty(),
          enabled: z.boolean(),
          health: z.enum(ERROR_SOURCE_HEALTH),
          createdAt: isoTimestamp.nullish(),
          lastErrorAt: isoTimestamp.nullish(),
          ignored: IgnoredReportsSchema.nullish(),
          problem: ReadProblemSchema.nullish(),
          pulls: z.boolean(),
          heartbeat: z.boolean(),
        }),
      ),
      environments: z
        .array(
          z.object({
            key: z.string().nonempty(),
            name: z.string(),
            closing: z.boolean(),
            enabled: z.boolean(),
            tags: z.array(z.string()).nullish(),
            version: z.string().nullish(),
            runningSince: isoTimestamp.nullish(),
            pollError: z.string().nullish(),
            pollMissing: z
              .object({ field: z.string(), present: z.boolean(), found: z.array(z.string()), more: z.boolean() })
              .nullish(),
          }),
        )
        .nullish(),
      repositories: z.number().int(),
      repoStates: z.array(RepoStatusSchema),
    }),
  ),
});

const SetupBody = z
  .object({
    setup: z.object({
      project: z.object({ key: z.string().nonempty(), name: z.string() }).nullable(),
      source: z
        .object({ project: z.string().nonempty(), key: z.string().nonempty(), kind: z.string().nonempty() })
        .nullable(),
      firstTicket: FirstTicketSchema.nullable(),
      closed: z.boolean(),
      admins: z.array(z.string()),
      aiClientUsed: z.boolean(),
      have: z.object({
        repositories: z.array(z.string()),
        people: z.boolean(),
        aiClient: z.boolean(),
        tickets: z.boolean(),
      }),
    }),
  })
  .transform((body) => body.setup);

const SetupClosedSchema = z.object({ closed: z.literal(true) });

export const IGNORE_FIELDS = ['service', 'operation', 'message', 'environment'] as const;
export type IgnoreField = (typeof IGNORE_FIELDS)[number];

const IgnoreRuleSchema = z.object({
  id: z.string().nonempty(),
  project: z.string().nonempty(),
  field: z.enum(IGNORE_FIELDS),
  pattern: z.string(),
  reason: z.string(),
  enabled: z.boolean(),
  droppedCount: z.number().int(),
  lastDroppedAt: isoTimestamp.nullable(),
});

const DeskIgnoreRuleSchema = IgnoreRuleSchema.omit({ project: true }).extend({
  droppedCount: z.number().int().nullable(),
});
const IgnoreRulesBody = z.object({ rules: z.array(IgnoreRuleSchema), deskRules: z.array(DeskIgnoreRuleSchema) });
const IgnoreRuleBody = z.object({ rule: IgnoreRuleSchema }).transform((body) => body.rule);
const SwitchedRuleBody = z
  .object({ rule: z.union([IgnoreRuleSchema, DeskIgnoreRuleSchema]) })
  .transform((body) => body.rule);
const IgnoreRuleDeletedSchema = z.object({ deleted: z.string().nonempty() });
const IgnorePreviewSchema = z.object({
  errors: z.number().int(),
  tickets: z.number().int(),
  closed: z.number().int(),
  days: z.number().int(),
  total: z.number().int(),
  examples: z.array(z.object({ key: z.string().nonempty(), headline: z.string(), errors: z.number().int() })),
});
const IgnoreSuggestionSchema = z.object({
  project: z.string().nonempty(),
  values: z.object({
    service: z.string().nullable(),
    operation: z.string().nullable(),
    message: z.string().nullable(),
    environment: z.string().nullable(),
  }),
});

const FixSourceSchema = z.enum(['close_commit', 'cross_reference', 'manual', 'backport', 'pr_link']);

const LifecycleFixSchema = z.object({
  repo: z.string().nonempty(),
  prNumber: z.number().int(),
  url: z.string(),
  source: FixSourceSchema,
  mergedAt: isoTimestamp.nullish(),
  backportOfPrNumber: z.number().int().nullish(),
  covers: z.array(z.number().int()).nullish(),
  required: z.boolean().nullish(),
  excluded: z.object({ at: isoTimestamp, reason: z.string(), bySystem: z.boolean() }).nullish(),
  supersededAt: isoTimestamp.nullish(),
});

const LifecycleEnvironmentSchema = z.object({
  key: z.string().nonempty(),
  name: z.string(),
  position: z.number(),
  isClosing: z.boolean(),
  enabled: z.boolean(),
  runningVersion: z.string().nullish(),
  runningSince: isoTimestamp.nullish(),
  fixed: z
    .object({ version: z.string().nonempty(), deployedAt: isoTimestamp, prNumber: z.number().int().nullish() })
    .nullish(),
  lapsed: z
    .object({ version: z.string().nonempty(), deployedAt: isoTimestamp, prNumber: z.number().int().nullish() })
    .nullish(),
  coverage: z.object({ covered: z.number().int(), total: z.number().int() }).nullish(),
  lastSeenAt: isoTimestamp.nullish(),
});

const TicketLifecycleSchema = z.object({
  configured: z.boolean(),
  fixes: z.array(LifecycleFixSchema),
  fixesHidden: z.boolean().nullish(),
  fixMergedAt: isoTimestamp.nullish(),
  environments: z.array(LifecycleEnvironmentSchema),
});

const ErrorBodySchema = z.object({ error: z.string() });

const stringList = z.array(z.string()).nullish().catch(null);

const ErrorDetailSchema = z.object({
  reason: z.string().nullish().catch(null),
  keys: stringList,
  issues: z
    .array(z.object({ path: z.array(z.string()), code: z.string() }))
    .nullish()
    .catch(null),
  fields: z.unknown().nullish(),
  problems: z
    .array(z.object({ reason: z.string(), index: z.number().int().nullable(), path: z.string().nullish() }))
    .nullish()
    .catch(null),
  sections: stringList,
  ticketCount: z.number().int().nullish().catch(null),
  rules: z.array(TrackingRuleSchema).nullish().catch(null),
  revision: z.string().nullish().catch(null),
  workflow: z.unknown().nullish(),
  repos: stringList,
  uses: z
    .array(
      z.object({
        status: z.string(),
        project: z.string(),
        environment: z.string(),
        projectName: z.string().nullish(),
        environmentName: z.string().nullish(),
      }),
    )
    .nullish()
    .catch(null),
  changedBy: z.string().nullish().catch(null),
});

const TransitionRefusedSchema = z.object({
  error: z.literal('transition_not_allowed'),
  from: z.string(),
  to: z.string(),
  allowed: z.array(z.string()),
});

export type Me = z.infer<typeof MeSchema>;
export type ActivityFeed = z.infer<typeof ActivityFeedSchema>;
export type ActivityTicket = ActivityFeed['tickets'][number];
export type ActivityChange = ActivityTicket['changes'][number];
export type DeskPerson = z.infer<typeof PeopleBody>[number];
type ActivityQuery = {
  project?: string | null;
  since?: string | null;
  by?: string | null;
  cursor?: string | null;
  limit?: number;
};
export type DeskUser = z.infer<typeof DeskUserSchema>;
export type InvitedUser = DeskUser & { here?: true };
export type InviteRole = Exclude<DeskUser['role'], 'collector'>;
export type ApiToken = z.infer<typeof ApiTokenSchema>;
export type IssuedToken = z.infer<typeof IssuedTokenBody>;
export type OAuthAuthorization = z.infer<typeof OAuthAuthorizationSchema>;
type OAuthDecided = z.infer<typeof OAuthDecidedSchema>;
export type OAuthDecision = 'approve' | 'deny';
export type NewTokenRequest = { name: string; ttlDays: number; scopes?: ['member'] };
export type Ticket = z.infer<typeof TicketSchema>;
export type TicketProject = z.infer<typeof TicketProjectSchema>;
export type TicketSource = z.infer<typeof TicketSourceSchema>;
export type TicketType = z.infer<typeof TicketTypeSchema>;
export type TemplateField = z.infer<typeof TemplateFieldSchema>;
export type TemplateSection = z.infer<typeof TemplateSectionSchema>;
export type TicketTemplate = z.infer<typeof TicketTemplateSchema>;
export type TicketTemplates = z.infer<typeof TicketTemplatesSchema>;
type CreatedTicket = z.infer<typeof CreatedTicketSchema>;
export type TicketDetail = z.infer<typeof TicketDetailSchema>;
export type RelationPeer = z.infer<typeof RelationPeerSchema>;
type RelationKind = z.infer<typeof RelationKindSchema>;
export type LinkKind = RelationKind | 'same';
export type LinkCandidate = z.infer<typeof LinkCandidateSchema>;
type RelationChanged = z.infer<typeof RelationChangedSchema>;
export type BoardViewFilters = z.infer<typeof BoardViewFiltersSchema>;
export type SavedBoardView = z.infer<typeof SavedBoardViewSchema>;
type BoardViewDeleted = z.infer<typeof BoardViewDeletedSchema>;
type NewBoardView = { name: string; filters: BoardViewFilters };
export type NotificationItem = z.infer<typeof NotificationSchema>;
export type NotificationFeed = z.infer<typeof NotificationFeedSchema>;
export type TicketAssignee = z.infer<typeof AssigneeSchema>;
type AssigneesSet = z.infer<typeof AssigneesSetSchema>;
export type TicketComment = z.infer<typeof CommentSchema>;
export type AddedComment = TicketComment & { alreadyAnswered?: true };
export type TicketQuestions = z.infer<typeof TicketQuestionsSchema>;
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;
export type TicketActivity = z.infer<typeof ActivitySchema>;
export type Attachment = z.infer<typeof AttachmentSchema>;
export type AttachmentList = z.infer<typeof AttachmentListSchema>;
type RemovedAttachment = z.infer<typeof RemovedAttachmentSchema>;
export type TicketLink = z.infer<typeof LinkSchema>;
export type PullEvidence = z.infer<typeof PullEvidenceSchema>;
export type TicketList = z.infer<typeof TicketListSchema>;
export type Archived = z.infer<typeof ArchivedSchema>;
export type LifecycleSummary = z.infer<typeof LifecycleSummarySchema>;
export type LifecycleFix = z.infer<typeof LifecycleFixSchema>;
export type LifecycleEnvironment = z.infer<typeof LifecycleEnvironmentSchema>;
export type TicketLifecycle = z.infer<typeof TicketLifecycleSchema>;
export type ProjectMovePreview = z.infer<typeof ProjectMoveBody>;
export type MovePreview = z.infer<typeof MovePreviewSchema>;
export type Moved = z.infer<typeof MovedBody>;
type MoveMatchingRequest = { digest: string; includeFinished: boolean; closeTickets: boolean };
export type MoveRow = MovePreview['rows']['tickets'][number];
type MovePageRequest = { offset: number; limit: number };
export type Workflow = z.infer<ReturnType<typeof createWorkflowSchema>>;
export type WorkflowStatus = Workflow['statuses'][number];
export type WorkflowCategory = z.infer<typeof CategorySchema>;
export type LifecycleRole = z.infer<typeof LifecycleRoleSchema>;
export type BoardVisibility = z.infer<typeof BoardVisibilitySchema>;
export type ReleaseTracking = z.infer<typeof ReleaseTrackingSchema>;
export type TrackingOutcome = z.infer<typeof TrackingOutcomeSchema>;
export type TrackingRule = z.infer<typeof TrackingRuleSchema>;
export type TrackingRules = z.infer<typeof TrackingRulesSchema>;
export type TrackingRulesSaved = z.infer<typeof TrackingRulesSavedSchema>;
export type ProjectView = z.infer<typeof ProjectViewSchema>;
export type RepoSetting = z.infer<typeof RepoSettingSchema>;
export type ErrorSource = z.infer<typeof ErrorSourceSchema>;
export type ListedErrorSource = z.infer<typeof ListedErrorSourceSchema>;
export type SourceTokenView = z.infer<typeof SourceTokenSchema>;
export type IssuedSourceToken = z.infer<typeof IssuedSourceTokenSchema>;
type ErrorSourceCreated = z.infer<typeof ErrorSourceCreatedBody>;
export type ErrorSourceList = z.infer<typeof ErrorSourcesBody>;
export type SourceKindView = z.infer<typeof SourceKindSchema>;
export type SourceStatus = z.infer<typeof SourceStatusBody>;
export type ProjectOverview = z.infer<typeof ProjectOverviewBody>;
export type OverviewProject = ProjectOverview['projects'][number];
type WorkRules = z.infer<typeof WorkRulesBody>;
export type SetupState = z.infer<typeof SetupBody>;
export type IgnoreRule = z.infer<typeof IgnoreRuleSchema>;
export type DeskIgnoreRule = z.infer<typeof DeskIgnoreRuleSchema>;
export type IgnoreRules = z.infer<typeof IgnoreRulesBody>;
export type IgnorePreview = z.infer<typeof IgnorePreviewSchema>;
export type IgnoreSuggestion = z.infer<typeof IgnoreSuggestionSchema>;
export type IgnoreRuleRequest = { field: IgnoreField; pattern: string; reason: string };
export type ErrorSourceScan = z.infer<typeof ErrorSourceScanSchema>['report'];
export type Projects = z.infer<typeof ProjectsSchema>;
export type RepoStatus = z.infer<typeof RepoStatusSchema>;
export type ProjectDetail = z.infer<typeof ProjectDetailBody>;
export type ProjectProblem = z.infer<typeof ProjectProblemSchema>;
export type ProjectConflict = z.infer<typeof ProjectConflictSchema>;
export type TrackedEnvironment = z.infer<typeof TrackedEnvironmentSchema>;
export type ProjectEnvironments = z.infer<typeof ProjectEnvironmentsSchema>;
export type Severity = z.infer<typeof SeveritySchema>;
export type Priority = z.infer<typeof PrioritySchema>;

export const TICKET_SOURCES: readonly TicketSource[] = TicketSourceSchema.options;
export const TICKET_TYPES: readonly TicketType[] = TicketTypeSchema.options;
export const TEMPLATE_FIELDS: readonly TemplateField[] = TemplateFieldSchema.options;
export const SEVERITIES: readonly Severity[] = SeveritySchema.options;
export const PRIORITIES: readonly Priority[] = PrioritySchema.options;

export type GateFailure = { field: string; rule: string };

export type ClosingTickets = { count: number; tickets: string[] };

export type ApiErrorDetail = {
  reason?: string;
  keys?: string[];
  fields?: string[];
  codes?: Record<string, string>;
  sections?: string[];
  gate?: GateFailure[];
  ticketCount?: number;
  workflow?: Workflow;
  rules?: TrackingRule[];
  revision?: string;
  repos?: string[];
  uses?: {
    status: string;
    project: string;
    environment: string;
    projectName?: string | null | undefined;
    environmentName?: string | null | undefined;
  }[];
  problems?: { reason: string; index: number | null; path?: string | null | undefined }[];
  projectProblems?: ProjectProblem[];
  projectConflicts?: ProjectConflict[];
  currentProject?: ProjectView;
  projectTickets?: number;
  closing?: ClosingTickets;
  movePreview?: MovePreview;
  lockedOut?: boolean;
  errorSources?: string[];
  under?: string;
  currentSource?: ErrorSource;
  changedBy?: string;
  held?: ClosingTickets;
};

export type ApiError =
  | { kind: 'unauthorized' }
  | { kind: 'transition_not_allowed'; from: string; to: string; allowed: string[] }
  | { kind: 'request_failed'; status: number; code: string; detail?: ApiErrorDetail }
  | { kind: 'invalid_response' }
  | { kind: 'network' };

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

export type FetchLike = (path: string, init: RequestInit) => Promise<Response>;

type ApiClientOptions = {
  fetch: FetchLike;
  onUnauthorized: (request: { write: boolean }) => void;
  onWarning?: (message: string) => void;
  away?: () => boolean;
  patienceMs?: number;
};

export const READ_PATIENCE_MS = 20_000;

const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

function patience(ms: number): { signal: AbortSignal; kept: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, kept: () => clearTimeout(timer) };
}

const AWAY_HEADER = 'x-desk-away';

type TicketPatch = {
  title?: string;
  severity?: Severity | null;
  priority?: Priority | null;
  assigneeUserId?: string | null;
  labels?: readonly string[];
  releaseTracking?: ReleaseTracking;
  project?: string;
};

type MoveRequest = { status: string; force: boolean; comment?: string; takeBack?: true };

export type MovedTicket = { ticket: Ticket; from: string | null; trackingWas: ReleaseTracking | null };

export type ListedOnly = { severity?: Severity; assignee?: 'me'; statuses?: readonly string[] };

export type NewTicketRequest = {
  type: TicketType;
  title: string;
  summary?: string;
  reproduction?: string;
  expectedResult?: string;
  acceptanceCriteria?: string;
  component?: string;
  environments?: string[];
  severity?: Severity;
  priority?: Priority;
  assignees?: string[];
  labels?: string[];
  project?: string;
};

export type TrackedEnvironmentInput = {
  key: string;
  name: string;
  versionUrl: string | null;
  versionField: string;
  repo: string;
  isClosing: boolean;
  statusKey: string | null;
  graceMs: number;
  pollIntervalMs: number;
  enabled: boolean;
};

type WorkflowStatusInput = {
  key: string;
  name: string;
  category: WorkflowCategory;
  color: string;
  isInitial: boolean;
  isTerminal: boolean;
  lifecycleRole: LifecycleRole | null;
  boardVisibility: BoardVisibility;
};

type WorkflowTransitionInput = { from: string; to: string; name?: string | null };

export type WorkflowSaveRequest = {
  revision: string;
  statuses: readonly WorkflowStatusInput[];
  transitions: readonly WorkflowTransitionInput[];
  closeTickets?: boolean;
};

type WorkflowDeleteRequest = { moveTo: string | null; revision: string };

export type WorkflowDeleted = { deleted: string; moved: number; workflow: Workflow };

export type TrackingRuleInput = {
  outcome: TrackingOutcome;
  labels: string[];
  sources: TicketSource[];
  types: TicketType[];
  repos: string[];
  note: string | null;
};

type TrackingRulesRequest = {
  revision: string;
  rules: readonly TrackingRuleInput[];
  closeTickets?: boolean;
};

export type ErrorSourceFields = {
  displayName: string;
  kind: string;
  environment: string;
  services: string[];
  settings: Record<string, unknown>;
  enabled: boolean;
};

export type ErrorSourceCreateRequest = ErrorSourceFields & { key: string };

export type ErrorSourceChangeRequest = Partial<ErrorSourceFields> & { revision: number };

export type ProjectInput = {
  name: string;
  description: string | null;
  isDefault: boolean;
  repos: string[];
  areaLabels: string[];
  workRules: string | null;
  privacy: PrivacyProfile;
  agentEnabled: boolean;
  agentDailyUsdCap: number | null;
};

export type ProjectCreateRequest = ProjectInput & { key: string; replaceStart?: boolean };

export type ProjectPatchRequest = Partial<Omit<ProjectInput, 'repos'>> & {
  repos?: readonly (string | RepoSetting)[];
  issueLabels?: readonly string[];
  revision: number;
  weakenPrivacy?: boolean;
};

export type AgentOverview = z.infer<typeof AgentSchema>;

export type AgentModelView = AgentOverview['models'][number];

export type AgentProjectToday = AgentOverview['projects'][number];

export type LessonStats = z.infer<typeof LessonStatsSchema>;

export type AgentSettingsRequest = {
  model: string;
  dailyUsdCap: number;
  custom: z.infer<typeof CustomAgentModelSchema> | null;
};

type ArchiveQuery = {
  text: string | null;
  source: TicketSource | null;
  project: string | null;
  limit: number;
  offset: number;
  sort?: 'updated' | 'relevance';
  bodies?: boolean;
};

type ClosedQuery = Pick<ArchiveQuery, 'source' | 'project' | 'limit'>;

export type BodySearchCoverage = z.infer<typeof BodySearchCoverageSchema>;

const BOARD_SEARCH_PAGE = 200;

export type TicketChoices = z.infer<typeof TicketChoicesSchema>;

export type BoardSearchQuery = {
  text: string;
  source: TicketSource | null;
  type?: TicketType;
  project: string | null;
  assignee: string | null;
  createdBy: string | null;
  label: string | null;
  severity: Severity | null;
  priority: Priority | null;
  environment: string | null;
  places?: readonly string[];
  muted: boolean;
  offset: number;
  bodies?: boolean;
};

export type ChoicesQuery = Omit<BoardSearchQuery, 'offset'>;

export type ApiClient = {
  onWrite(listener: () => void): () => void;
  activity(query: ActivityQuery): Promise<ApiResult<ActivityFeed>>;
  people(): Promise<ApiResult<DeskPerson[]>>;
  installation(): Promise<ApiResult<Installation>>;
  saveInstallation(installation: InstallationSettings): Promise<ApiResult<Installation>>;
  getAgent(): Promise<ApiResult<AgentOverview>>;
  saveAgent(settings: AgentSettingsRequest): Promise<ApiResult<AgentOverview>>;
  lessonStats(months: number): Promise<ApiResult<LessonStats>>;
  me(): Promise<ApiResult<Me>>;
  logout(): Promise<ApiResult<null>>;
  workflow(): Promise<ApiResult<Workflow>>;
  listTickets(offset: number, project?: string | null, only?: ListedOnly): Promise<ApiResult<TicketList>>;
  getTicket(key: string): Promise<ApiResult<TicketDetail>>;
  getTicketLifecycle(key: string): Promise<ApiResult<TicketLifecycle>>;
  projectMove(key: string, project: string): Promise<ApiResult<ProjectMovePreview>>;
  movePreview(project: string, includeFinished: boolean, page?: MovePageRequest): Promise<ApiResult<MovePreview>>;
  moveMatching(project: string, request: MoveMatchingRequest): Promise<ApiResult<Moved>>;
  history(key: string): Promise<ApiResult<HistoryEntry[]>>;
  listAttachments(key: string): Promise<ApiResult<AttachmentList>>;
  uploadAttachment(key: string, file: File, confirmed: boolean, signal?: AbortSignal): Promise<ApiResult<Attachment>>;
  removeAttachment(key: string, attachmentId: string): Promise<ApiResult<RemovedAttachment>>;
  readAttachment(key: string, attachmentId: string): Promise<ApiResult<Uint8Array>>;
  moveTicket(key: string, move: MoveRequest): Promise<ApiResult<MovedTicket>>;
  updateTicket(key: string, patch: TicketPatch): Promise<ApiResult<Ticket>>;
  changeAssignees(key: string, add: readonly string[], remove: readonly string[]): Promise<ApiResult<AssigneesSet>>;
  changeLabels(key: string, add: readonly string[], remove: readonly string[]): Promise<ApiResult<Ticket>>;
  ticketTemplates(): Promise<ApiResult<TicketTemplates>>;
  createTicket(ticket: NewTicketRequest): Promise<ApiResult<CreatedTicket>>;
  addComment(key: string, body: string, answers?: string): Promise<ApiResult<AddedComment>>;
  editComment(key: string, commentId: string, body: string): Promise<ApiResult<TicketComment>>;
  addRelation(
    key: string,
    kind: RelationKind,
    relatedKey: string,
    replace?: boolean,
  ): Promise<ApiResult<RelationChanged>>;
  linkCandidates(key: string, kind: LinkKind, text: string): Promise<ApiResult<LinkCandidate[]>>;
  removeRelation(key: string, kind: RelationKind, relatedKey: string): Promise<ApiResult<RelationChanged>>;
  listBoardViews(): Promise<ApiResult<SavedBoardView[]>>;
  createBoardView(view: NewBoardView): Promise<ApiResult<SavedBoardView>>;
  deleteBoardView(id: string): Promise<ApiResult<BoardViewDeleted>>;
  listNotifications(cursor: string | null, read?: boolean): Promise<ApiResult<NotificationFeed>>;
  readNotification(id: string): Promise<ApiResult<NotificationFeed>>;
  readAllNotifications(): Promise<ApiResult<NotificationFeed>>;
  listUsers(): Promise<ApiResult<DeskUser[]>>;
  inviteUser(githubLogin: string, role: InviteRole, internalTeam: boolean): Promise<ApiResult<InvitedUser>>;
  setUserDisabled(userId: string, disabled: boolean): Promise<ApiResult<DeskUser>>;
  setUserInternalTeam(userId: string, internalTeam: boolean): Promise<ApiResult<DeskUser>>;
  setUserRole(userId: string, role: InviteRole): Promise<ApiResult<DeskUser>>;
  listTokens(): Promise<ApiResult<ApiToken[]>>;
  createToken(token: NewTokenRequest): Promise<ApiResult<IssuedToken>>;
  revokeToken(tokenId: string): Promise<ApiResult<ApiToken>>;
  getOAuthAuthorization(requestToken: string): Promise<ApiResult<OAuthAuthorization>>;
  decideOAuthAuthorization(requestToken: string, decision: OAuthDecision): Promise<ApiResult<OAuthDecided>>;
  getReleaseEnvironments(): Promise<ApiResult<TrackedEnvironment[]>>;
  projectEnvironments(key: string): Promise<ApiResult<ProjectEnvironments>>;
  readEnvironment(project: string, environment: string): Promise<ApiResult<TrackedEnvironment>>;
  putProjectEnvironments(
    key: string,
    request: { revision: number; environments: readonly TrackedEnvironmentInput[]; closeTickets?: boolean },
  ): Promise<ApiResult<ProjectEnvironments>>;
  putWorkflow(request: WorkflowSaveRequest): Promise<ApiResult<Workflow>>;
  deleteWorkflowStatus(key: string, request: WorkflowDeleteRequest): Promise<ApiResult<WorkflowDeleted>>;
  countTickets(statusKey: string): Promise<ApiResult<number>>;
  listUntracked(offset: number): Promise<ApiResult<TicketList>>;
  listArchive(query: ArchiveQuery): Promise<ApiResult<TicketList>>;
  listClosedOnBoard(query: ClosedQuery): Promise<ApiResult<TicketList>>;
  searchBoard(query: BoardSearchQuery): Promise<ApiResult<TicketList>>;
  ticketChoices(query: ChoicesQuery): Promise<ApiResult<TicketChoices>>;
  searchTickets(words: string): Promise<ApiResult<TicketList>>;
  archiveTickets(keys: readonly string[]): Promise<ApiResult<Archived>>;
  releaseTrackingRules(): Promise<ApiResult<TrackingRules>>;
  putReleaseTrackingRules(request: TrackingRulesRequest): Promise<ApiResult<TrackingRulesSaved>>;
  previewReleaseTrackingRules(request: TrackingRulesRequest): Promise<ApiResult<ClosingTickets>>;
  projects(): Promise<ApiResult<Projects>>;
  project(key: string): Promise<ApiResult<ProjectDetail>>;
  suggestProjectKey(name: string): Promise<ApiResult<string | null>>;
  workRules(): Promise<ApiResult<WorkRules>>;
  countProjectTickets(project: string): Promise<ApiResult<number>>;
  createProject(project: ProjectCreateRequest): Promise<ApiResult<ProjectView>>;
  updateProject(key: string, patch: ProjectPatchRequest): Promise<ApiResult<ProjectView>>;
  removeProject(key: string, revision: number): Promise<ApiResult<{ removed: string }>>;
  errorSources(project: string): Promise<ApiResult<ErrorSourceList>>;
  createErrorSource(project: string, request: ErrorSourceCreateRequest): Promise<ApiResult<ErrorSourceCreated>>;
  createSourceToken(
    project: string,
    key: string,
    expiresAt: string | null,
    replaceUnused?: boolean,
  ): Promise<ApiResult<IssuedSourceToken>>;
  revokeSourceToken(project: string, key: string, tokenId: string): Promise<ApiResult<{ revoked: true }>>;
  updateErrorSource(project: string, key: string, patch: ErrorSourceChangeRequest): Promise<ApiResult<ErrorSource>>;
  testErrorSource(project: string, key: string): Promise<ApiResult<ErrorSourceScan>>;
  deleteErrorSource(project: string, key: string, revision: number): Promise<ApiResult<{ deleted: true }>>;
  errorSourceStatus(project: string, key: string): Promise<ApiResult<SourceStatus>>;
  sendTestError(token: string, protocol: TestProtocol, message: string): Promise<ApiResult<null>>;
  projectOverview(): Promise<ApiResult<ProjectOverview>>;
  setup(): Promise<ApiResult<SetupState>>;
  closeSetup(): Promise<ApiResult<{ closed: true }>>;
  ignoreRules(project: string): Promise<ApiResult<IgnoreRules>>;
  createIgnoreRule(project: string, rule: IgnoreRuleRequest): Promise<ApiResult<IgnoreRule>>;
  previewIgnoreRule(
    project: string,
    match: Pick<IgnoreRuleRequest, 'field' | 'pattern'>,
  ): Promise<ApiResult<IgnorePreview>>;
  setIgnoreRuleEnabled(project: string, id: string, enabled: boolean): Promise<ApiResult<IgnoreRule | DeskIgnoreRule>>;
  deleteIgnoreRule(project: string, id: string): Promise<ApiResult<{ deleted: string }>>;
  ignoreSuggestion(ticketKey: string): Promise<ApiResult<IgnoreSuggestion>>;
  muteTicket(key: string, muted: boolean): Promise<ApiResult<z.infer<typeof MutedBody>>>;
  groupTicket(key: string, under: string): Promise<ApiResult<z.infer<typeof GroupedBody>>>;
  ungroupTicket(key: string): Promise<ApiResult<z.infer<typeof UngroupedBody>>>;
  analyseTicket(key: string): Promise<ApiResult<z.infer<typeof RetriagedBody>>>;
};

type TestProtocol = 'http' | 'otlp';

const BOARD_QUERY = 'limit=200&sort=updated&direction=desc&boardVisibility=column&view=board';
const HISTORY_PAGE = 500;
const MAX_HISTORY_PAGES = 20;

function ticketPath(key: string, suffix = ''): string {
  return `/api/tickets/${encodeURIComponent(key)}${suffix}`;
}

function projectPath(key: string): string {
  return `/api/projects/${encodeURIComponent(key)}`;
}

function errorSourcePath(project: string, key?: string): string {
  const all = `${projectPath(project)}/error-sources`;
  return key === undefined ? all : `${all}/${encodeURIComponent(key)}`;
}

function ignoreRulePath(project: string, id?: string): string {
  const all = `${projectPath(project)}/ignore-rules`;
  return id === undefined ? all : `${all}/${encodeURIComponent(id)}`;
}

function testErrorBody(protocol: TestProtocol, message: string, atMs: number): { path: string; body: unknown } {
  if (protocol === 'http') {
    return { path: '/api/ingest/errors', body: { message, type: 'TestError', operation: 'desk.setup' } };
  }
  const text = (stringValue: string) => ({ stringValue });
  return {
    path: '/otlp/v1/logs',
    body: {
      resourceLogs: [
        {
          resource: { attributes: [{ key: 'service.name', value: text('desk-setup') }] },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: `${atMs}000000`,
                  severityNumber: 17,
                  severityText: 'ERROR',
                  body: text(message),
                  attributes: [
                    { key: 'exception.type', value: text('TestError') },
                    { key: 'exception.message', value: text(message) },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

function activityPath(query: ActivityQuery): string {
  const params = new URLSearchParams();
  for (const name of ['project', 'since', 'by', 'cursor'] as const) {
    const value = query[name];
    if (value != null) params.set(name, value);
  }
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const written = params.toString();
  return written === '' ? '/api/activity' : `/api/activity?${written}`;
}

function boardViewPath(id?: string): string {
  return id === undefined ? '/api/me/board-views' : `/api/me/board-views/${encodeURIComponent(id)}`;
}

function notificationsPath(suffix = ''): string {
  return `/api/me/notifications${suffix}`;
}

function archiveQuery(query: ArchiveQuery): string {
  const params = new URLSearchParams({
    boardVisibility: 'archive',
    sort: query.sort ?? 'updated',
    direction: 'desc',
    limit: String(query.limit),
    offset: String(query.offset),
  });
  if (query.text !== null) params.set('text', query.text);
  if (query.source !== null) params.set('source', query.source);
  if (query.project !== null) params.set('project', query.project);
  if (query.bodies === false) params.set('bodies', 'false');
  return params.toString();
}

function closedQuery({ source, project, limit }: ClosedQuery): string {
  const params = new URLSearchParams({
    closedOnBoard: 'true',
    sort: 'updated',
    direction: 'desc',
    limit: String(limit),
  });
  if (source !== null) params.set('source', source);
  if (project !== null) params.set('project', project);
  return params.toString();
}

function ticketSearchPath(words: string): string {
  const params = new URLSearchParams({ text: words, sort: 'relevance', limit: String(BOARD_SEARCH_PAGE) });
  return `/api/tickets?${params.toString()}`;
}

function onlyQuery({ severity, assignee, statuses }: ListedOnly): string {
  const params = new URLSearchParams();
  if (severity !== undefined) params.set('severity', severity);
  if (assignee !== undefined) params.set('assignee', assignee);
  if (statuses !== undefined) params.set('status', statuses.join(','));
  const written = params.toString();
  return written === '' ? '' : `&${written}`;
}

function narrow(params: URLSearchParams, query: ChoicesQuery): string {
  if (query.source !== null) params.set('source', query.source);
  if (query.type !== undefined) params.set('type', query.type);
  if (query.project !== null) params.set('project', query.project);
  if (query.assignee !== null) params.set('assignee', query.assignee);
  if (query.createdBy !== null) params.set('createdBy', query.createdBy);
  if (query.label !== null) params.set('label', query.label);
  if (query.severity !== null) params.set('severity', query.severity);
  if (query.priority !== null) params.set('priority', query.priority);
  if (query.environment !== null) params.set('environment', query.environment);
  for (const place of query.places ?? []) params.append('place', place);
  if (query.muted) params.set('muted', 'true');
  if (query.bodies === false) params.set('bodies', 'false');
  return params.toString();
}

function boardParams(query: ChoicesQuery): URLSearchParams {
  const params = new URLSearchParams({ view: 'board' });
  if (query.text !== '') params.set('text', query.text);
  return params;
}

function boardSearchQuery(query: BoardSearchQuery): string {
  const params = boardParams(query);
  params.set('sort', 'updated');
  params.set('direction', 'desc');
  params.set('limit', String(BOARD_SEARCH_PAGE));
  params.set('offset', String(query.offset));
  return narrow(params, query);
}

function deleteStatusPath(key: string, request: WorkflowDeleteRequest): string {
  const params = new URLSearchParams({ revision: request.revision });
  if (request.moveTo !== null) params.set('moveTo', request.moveTo);
  return `/api/workflow/statuses/${encodeURIComponent(key)}?${params.toString()}`;
}

type BodyRead = { ok: true; body: unknown } | { ok: false };

async function readJson(response: Response): Promise<BodyRead> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return { ok: false };
  }
  return { ok: true, body: parseJsonText(text) };
}

function parseJsonText(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorFrom(status: number, body: unknown, workflowSchema: z.ZodType<Workflow>): ApiError {
  const refused = TransitionRefusedSchema.safeParse(body);
  if (status === 409 && refused.success) {
    const { from, to, allowed } = refused.data;
    return { kind: 'transition_not_allowed', from, to, allowed };
  }
  const parsed = ErrorBodySchema.safeParse(body);
  if (!parsed.success) {
    return GATEWAY_STATUSES.has(status)
      ? { kind: 'network' }
      : { kind: 'request_failed', status, code: 'unknown_error' };
  }
  const detail = { ...detailFrom(body, workflowSchema), ...projectDetailFrom(parsed.data.error, body) };
  return {
    kind: 'request_failed',
    status,
    code: parsed.data.error,
    ...(Object.keys(detail).length === 0 ? {} : { detail }),
  };
}

const ProjectProblemsBodySchema = z.object({ problems: z.array(ProjectProblemSchema) });
const ProjectConflictsBodySchema = z.object({ conflicts: z.array(ProjectConflictSchema) });
const CurrentProjectBodySchema = z.object({ project: ProjectViewSchema });
const ProjectTicketsBodySchema = z.object({ tickets: z.number().int() });
const ProjectErrorSourcesBodySchema = z.object({ errorSources: z.array(z.string()) });

const UnderBodySchema = z.object({ under: z.string() });

const ClosingTicketsBodySchema = z.object({ count: z.number().int(), tickets: z.array(z.string()) });

const RefusedUserBodySchema = z.object({ user: z.object({ disabled: z.boolean() }) });

function projectDetailFrom(code: string, body: unknown): ApiErrorDetail {
  switch (code) {
    case 'under_is_grouped':
    case 'already_grouped': {
      const found = UnderBodySchema.safeParse(body);
      return found.success ? { under: found.data.under } : {};
    }
    case 'invalid_project': {
      const found = ProjectProblemsBodySchema.safeParse(body);
      return found.success ? { projectProblems: found.data.problems } : {};
    }
    case 'key_taken':
    case 'name_taken':
    case 'repo_issues_taken':
    case 'label_in_other_project':
    case 'repo_in_use': {
      const found = ProjectConflictsBodySchema.safeParse(body);
      return found.success ? { projectConflicts: found.data.conflicts } : {};
    }
    case 'project_changed': {
      const found = CurrentProjectBodySchema.safeParse(body);
      return found.success ? { currentProject: found.data.project } : {};
    }
    case 'project_in_use': {
      const found = ProjectTicketsBodySchema.safeParse(body);
      return found.success ? { projectTickets: found.data.tickets } : {};
    }
    case 'already_invited': {
      const found = RefusedUserBodySchema.safeParse(body);
      return found.success ? { lockedOut: found.data.user.disabled } : {};
    }
    case 'closes_tickets': {
      const found = ClosingTicketsBodySchema.safeParse(body);
      return found.success ? { closing: found.data } : {};
    }
    case 'preview_changed': {
      const found = z.object({ preview: MovePreviewSchema }).safeParse(body);
      return found.success ? { movePreview: found.data.preview } : {};
    }
    case 'project_has_error_sources': {
      const found = ProjectErrorSourcesBodySchema.safeParse(body);
      return found.success ? { errorSources: found.data.errorSources } : {};
    }
    case 'environment_in_use': {
      const found = ClosingTicketsBodySchema.safeParse(body);
      return found.success ? { held: found.data } : {};
    }
    case 'error_source_changed': {
      const found = z.object({ errorSource: ErrorSourceSchema }).safeParse(body);
      return found.success ? { currentSource: found.data.errorSource } : {};
    }
    default:
      return {};
  }
}

const GateFailuresSchema = z.array(z.object({ field: z.string().nonempty(), rule: z.string().nonempty() }));
const FieldNamesSchema = z.array(z.string());

function fieldDetail(value: unknown): Pick<ApiErrorDetail, 'fields' | 'gate'> {
  const gate = GateFailuresSchema.safeParse(value);
  if (gate.success && gate.data.length > 0) return { gate: gate.data };
  const names = FieldNamesSchema.safeParse(value);
  if (names.success && names.data.length > 0) return { fields: names.data };
  return {};
}

function detailFrom(body: unknown, workflowSchema: z.ZodType<Workflow>): ApiErrorDetail | null {
  const parsed = ErrorDetailSchema.safeParse(body);
  if (!parsed.success) return null;
  const found = parsed.data;
  const detail: ApiErrorDetail = {};
  if (found.reason != null) detail.reason = found.reason;
  if (found.keys != null) detail.keys = found.keys;
  if (found.issues != null) {
    detail.fields = found.issues.map((issue) => issue.path.join('.'));
    detail.codes = Object.fromEntries(found.issues.map((issue) => [issue.path.join('.'), issue.code]));
  }
  const named = fieldDetail(found.fields);
  if (named.gate !== undefined) detail.gate = named.gate;
  if (named.fields !== undefined && detail.fields === undefined) detail.fields = named.fields;
  if (found.problems != null) detail.problems = found.problems;
  if (found.sections != null) detail.sections = found.sections;
  if (found.ticketCount != null) detail.ticketCount = found.ticketCount;
  if (found.rules != null) detail.rules = found.rules;
  if (found.revision != null) detail.revision = found.revision;
  if (found.repos != null) detail.repos = found.repos;
  if (found.uses != null) detail.uses = found.uses;
  if (found.changedBy != null) detail.changedBy = found.changedBy;
  const workflow = workflowSchema.safeParse(found.workflow);
  if (found.workflow != null && workflow.success) detail.workflow = workflow.data;
  return Object.keys(detail).length === 0 ? null : detail;
}

const AttachmentSchema = z.object({
  id: z.string().nonempty(),
  fileName: z.string(),
  contentType: z.enum([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'application/pdf',
    'text/markdown',
    'text/html',
    'application/a2ui+json',
  ]),
  sizeBytes: z.number().int().nonnegative(),
  uploadedBy: z.object({ userId: z.string().nonempty(), handle: z.string().nullish() }),
  via: HistoryViaSchema.nullish(),
  createdAt: isoTimestamp,
});

const AttachmentListSchema = z.object({
  attachments: z.array(AttachmentSchema),
  limits: AttachmentLimitsSchema,
  confirmationRequired: z.boolean(),
});

const RemovedAttachmentSchema = z.object({
  id: z.string().nonempty(),
  contentType: AttachmentSchema.shape.contentType,
  sizeBytes: z.number().int().nonnegative(),
});

const AttachmentBody = z.object({ attachment: AttachmentSchema }).transform((body) => body.attachment);
const RemovedAttachmentBody = z.object({ removed: RemovedAttachmentSchema }).transform((body) => body.removed);

const TicketDetailBody = z
  .object({
    ticket: TicketDetailSchema,
    analysisGap: z.string().nullish(),
    analysisControl: AnalysisControlSchema.nullish(),
    grouped: z.array(GroupedTicketSchema).nullish(),
    personFields: z.array(PersonFieldSchema).nullish(),
    errorPlace: ErrorPlaceSchema.nullish(),
    historyTotal: z.number().int().nullish(),
    peerErrors: z.array(PeerErrorsSchema).nullish(),
    lockedOut: z.array(LockedOutSchema).nullish(),
    projectLabels: z.array(z.string()).nullish(),
    peerHeadlines: z.array(PeerHeadlineSchema).nullish(),
  })
  .transform(({ ticket, ...beside }) => ({ ...ticket, ...beside }));
const TicketBody = z.object({ ticket: TicketSchema }).transform((body) => body.ticket);
const MovedTicketBody = z
  .object({ ticket: TicketSchema, from: z.string().nullish(), trackingWas: ReleaseTrackingSchema.nullish() })
  .transform((body) => ({ ticket: body.ticket, from: body.from ?? null, trackingWas: body.trackingWas ?? null }));
const LifecycleBody = z.object({ lifecycle: TicketLifecycleSchema }).transform((body) => body.lifecycle);
const ProjectMoveBody = z.object({
  move: z
    .object({
      to: z.object({ key: z.string().nonempty(), name: z.string().nonempty() }),
      reason: z.enum(['none_deploys', 'not_recorded', 'recorded']),
      recorded: z.array(z.string().nonempty()),
    })
    .nullable(),
  stricter: z.boolean(),
  retitled: z.boolean().nullish(),
});
const HistoryBody = z.object({ history: z.array(HistoryEntrySchema) }).transform((body) => body.history);
const CommentBody = z.object({ comment: CommentSchema }).transform((body) => body.comment);
const AddedCommentBody = z
  .object({ comment: CommentSchema, alreadyAnswered: z.boolean().nullish() })
  .transform((body): AddedComment => {
    if (body.alreadyAnswered !== true) return body.comment;
    return { ...body.comment, alreadyAnswered: true };
  });
const DeskUserSchema = z.object({
  id: z.string().nonempty(),
  handle: z.string().nonempty(),
  displayName: z.string().nullish(),
  role: UserRoleSchema,
  githubLogin: z.string().nullish(),
  disabled: z.boolean(),
  internalTeam: z.boolean().nullish(),
  invitedAt: isoTimestamp.nullish(),
  signedIn: z.boolean().nullish(),
  cameBy: z.enum(['invitation', 'sign_in', 'setup', 'first_admin']).nullish(),
  lastSeenAt: isoTimestamp.nullish(),
  lastBrowserAt: isoTimestamp.nullish(),
  lastClientAt: isoTimestamp.nullish(),
  lastClientName: z.string().nullish(),
  lastClientSignIn: z.boolean().nullish(),
  createdAt: isoTimestamp,
});

const UsersBody = z.object({ users: z.array(DeskUserSchema) }).transform((body) => body.users);
const UserBody = z.object({ user: DeskUserSchema }).transform((body) => body.user);
const InvitedBody = z
  .object({ user: DeskUserSchema, here: z.literal(true).nullish() })
  .transform((body): InvitedUser => (body.here === true ? { ...body.user, here: true } : body.user));

const ApiTokenSchema = z.object({
  id: z.string().nonempty(),
  userId: z.string().nonempty(),
  name: z.string(),
  prefix: z.string().nonempty(),
  scopes: z.array(UserRoleSchema),
  errorSourceId: z.string().nullish(),
  oauthClient: z.object({ id: z.string().nonempty(), name: z.string() }).nullish(),
  signIn: z
    .object({
      since: isoTimestamp,
      latestExpiresAt: isoTimestamp,
      project: z.string().nullish(),
      readOnly: z.boolean(),
    })
    .nullish(),
  endedBy: z.enum(['holder', 'other', 'desk']).nullish(),
  expiresAt: isoTimestamp,
  lastUsedAt: isoTimestamp.nullish(),
  revokedAt: isoTimestamp.nullish(),
  createdAt: isoTimestamp,
  createdBy: z.string().nonempty(),
});

const TokensBody = z.object({ tokens: z.array(ApiTokenSchema) }).transform((body) => body.tokens);
const TokenBody = z.object({ token: ApiTokenSchema }).transform((body) => body.token);
const IssuedTokenBody = z.object({ plaintext: z.string().nonempty(), token: ApiTokenSchema });

const OAuthAuthorizationSchema = z.object({
  client: z.object({ id: z.string().nonempty(), name: z.string() }),
  redirectUri: z.string().nonempty(),
  redirect: z.object({ kind: z.enum(['loopback', 'web', 'app']), host: z.string().nonempty() }),
  project: z.string().nullish(),
  readOnly: z.boolean().nullish(),
  expiresAt: isoTimestamp,
  resource: z.string().nonempty(),
  user: z.object({ handle: z.string().nonempty(), role: UserRoleSchema }),
});
const OAuthDecidedSchema = z.object({ redirectTo: z.string().nonempty() });

const ProjectEnvironmentsSchema = z.object({
  revision: z.number().int(),
  environments: z.array(TrackedEnvironmentSchema),
});

const TrackedEnvironmentBody = z
  .object({ environment: TrackedEnvironmentSchema })
  .transform((body) => body.environment);

const TrackedEnvironmentsBody = z
  .object({ environments: z.array(TrackedEnvironmentSchema) })
  .transform((body) => body.environments);

export function createApiClient(options: ApiClientOptions): ApiClient {
  const warn = options.onWarning ?? (() => undefined);
  const writeListeners = new Set<() => void>();
  const marked = (headers: Record<string, string>): Record<string, string> =>
    options.away?.() === true ? { ...headers, [AWAY_HEADER]: '1' } : headers;
  const wrote = () => {
    for (const listener of [...writeListeners]) listener();
  };
  const patienceMs = options.patienceMs ?? READ_PATIENCE_MS;
  const WorkflowSchema = createWorkflowSchema(warn);
  const WorkflowDeletedSchema = z.object({
    deleted: z.string().nonempty(),
    moved: z.number().int(),
    workflow: WorkflowSchema,
  });

  async function request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    payload: unknown,
    target: z.ZodType<T>,
    signal?: AbortSignal,
    changes = method !== 'GET',
  ): Promise<ApiResult<T>> {
    const headers = marked({ accept: 'application/json' });
    const waited = method === 'GET' && signal === undefined ? patience(patienceMs) : null;
    const given = waited?.signal ?? signal;
    const init: RequestInit = {
      method,
      credentials: 'same-origin',
      headers,
      ...(given === undefined ? {} : { signal: given }),
    };
    if (payload instanceof FormData) {
      init.body = payload;
    } else if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(payload);
    }
    let response: Response;
    try {
      response = await options.fetch(path, init);
    } catch {
      waited?.kept();
      return { ok: false, error: { kind: 'network' } };
    }
    if (response.status === 401) {
      waited?.kept();
      options.onUnauthorized({ write: changes });
      return { ok: false, error: { kind: 'unauthorized' } };
    }
    const read = await readJson(response);
    waited?.kept();
    if (!read.ok) return { ok: false, error: { kind: 'network' } };
    const { body } = read;
    if (!response.ok) return { ok: false, error: errorFrom(response.status, body, WorkflowSchema) };
    if (changes) wrote();
    const parsed = target.safeParse(body);
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, error: { kind: 'invalid_response' } };
  }

  async function download(path: string): Promise<ApiResult<Uint8Array>> {
    let response: Response;
    const waited = patience(patienceMs);
    try {
      response = await options.fetch(path, {
        method: 'GET',
        credentials: 'same-origin',
        headers: marked({}),
        signal: waited.signal,
      });
    } catch {
      return { ok: false, error: { kind: 'network' } };
    } finally {
      waited.kept();
    }
    if (response.status === 401) {
      options.onUnauthorized({ write: false });
      return { ok: false, error: { kind: 'unauthorized' } };
    }
    if (!response.ok) {
      const read = await readJson(response);
      return { ok: false, error: errorFrom(response.status, read.ok ? read.body : null, WorkflowSchema) };
    }
    try {
      return { ok: true, data: new Uint8Array(await response.arrayBuffer()) };
    } catch {
      return { ok: false, error: { kind: 'network' } };
    }
  }

  async function sendTestError(token: string, protocol: TestProtocol, message: string): Promise<ApiResult<null>> {
    const { path, body } = testErrorBody(protocol, message, epochMs(nowIso()));
    let response: Response;
    try {
      response = await options.fetch(path, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    } catch {
      return { ok: false, error: { kind: 'network' } };
    }
    if (response.ok) return { ok: true, data: null };
    const read = await readJson(response);
    return { ok: false, error: errorFrom(response.status, read.ok ? read.body : null, WorkflowSchema) };
  }

  return {
    onWrite: (listener) => {
      writeListeners.add(listener);
      return () => {
        writeListeners.delete(listener);
      };
    },
    activity: (query) => request('GET', activityPath(query), undefined, ActivityFeedSchema),
    people: () => request('GET', `/api/people?limit=${PEOPLE_AT_ONCE}`, undefined, PeopleBody),
    sendTestError,
    deleteErrorSource: (project, key, revision) =>
      request(
        'DELETE',
        `${errorSourcePath(project, key)}?revision=${revision}`,
        undefined,
        z.object({ deleted: z.literal(true) }),
      ),
    errorSourceStatus: (project, key) =>
      request('GET', `${errorSourcePath(project, key)}/status`, undefined, SourceStatusBody),
    projectOverview: () => request('GET', '/api/project-overview', undefined, ProjectOverviewBody),
    setup: () => request('GET', '/api/setup', undefined, SetupBody),
    closeSetup: () => request('PUT', '/api/setup/closed', undefined, SetupClosedSchema),
    ignoreRules: (project) => request('GET', ignoreRulePath(project), undefined, IgnoreRulesBody),
    createIgnoreRule: (project, rule) => request('POST', ignoreRulePath(project), rule, IgnoreRuleBody),
    previewIgnoreRule: (project, match) =>
      request('POST', ignoreRulePath(project, 'preview'), match, IgnorePreviewSchema),
    setIgnoreRuleEnabled: (project, id, enabled) =>
      request('PATCH', ignoreRulePath(project, id), { enabled }, SwitchedRuleBody),
    deleteIgnoreRule: (project, id) =>
      request('DELETE', ignoreRulePath(project, id), undefined, IgnoreRuleDeletedSchema),
    ignoreSuggestion: (ticketKey) =>
      request('GET', ticketPath(ticketKey, '/ignore-suggestion'), undefined, IgnoreSuggestionSchema),
    installation: () => request('GET', '/api/installation', undefined, InstallationSchema),
    saveInstallation: (installation) => request('PUT', '/api/installation', installation, InstallationSchema),
    getAgent: () => request('GET', '/api/agent', undefined, AgentSchema),
    saveAgent: (settings) => request('PUT', '/api/agent', settings, AgentSchema),
    lessonStats: (months) => request('GET', `/api/lessons/stats?months=${months}`, undefined, LessonStatsSchema),
    me: () => request('GET', '/api/me', undefined, MeSchema),
    logout: () => request('POST', '/api/auth/logout', undefined, z.null()),
    workflow: () => request('GET', '/api/workflow', undefined, WorkflowSchema),
    listTickets: (offset, project, only = {}) => {
      const chosen = project == null ? '' : `&project=${encodeURIComponent(project)}`;
      const narrowed = onlyQuery(only);
      const path = `/api/tickets?${BOARD_QUERY}&offset=${offset}${chosen}${narrowed}`;
      return request('GET', path, undefined, TicketListSchema);
    },
    getTicket: (key) => request('GET', ticketPath(key), undefined, TicketDetailBody),
    muteTicket: (key, muted) => request('PUT', ticketPath(key, '/mute'), { muted }, MutedBody),
    groupTicket: (key, under) => request('PUT', ticketPath(key, '/group'), { under }, GroupedBody),
    ungroupTicket: (key) => request('DELETE', ticketPath(key, '/group'), undefined, UngroupedBody),
    analyseTicket: (key) => request('POST', ticketPath(key, '/retriage'), undefined, RetriagedBody),
    getTicketLifecycle: (key) => request('GET', ticketPath(key, '/lifecycle'), undefined, LifecycleBody),
    projectMove: (key, project) => {
      const params = new URLSearchParams({ project });
      return request('GET', ticketPath(key, `/project-move?${params.toString()}`), undefined, ProjectMoveBody);
    },
    history: async (key) => {
      const entries: HistoryEntry[] = [];
      for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
        const path = ticketPath(key, `/history?limit=${HISTORY_PAGE}&offset=${page * HISTORY_PAGE}`);
        const result = await request('GET', path, undefined, HistoryBody);
        if (!result.ok) return result;
        entries.push(...result.data);
        if (result.data.length < HISTORY_PAGE) break;
      }
      return { ok: true, data: entries };
    },
    listAttachments: (key) => request('GET', ticketPath(key, '/attachments'), undefined, AttachmentListSchema),
    uploadAttachment: (key, file, confirmed, signal) => {
      const form = new FormData();
      form.append('file', file);
      if (confirmed) form.append('confirmNoPersonalData', 'true');
      return request('POST', ticketPath(key, '/attachments'), form, AttachmentBody, signal);
    },
    readAttachment: (key, attachmentId) =>
      download(ticketPath(key, `/attachments/${encodeURIComponent(attachmentId)}`)),
    removeAttachment: (key, attachmentId) =>
      request(
        'DELETE',
        ticketPath(key, `/attachments/${encodeURIComponent(attachmentId)}`),
        undefined,
        RemovedAttachmentBody,
      ),
    moveTicket: (key, move) => request('POST', ticketPath(key, '/status'), move, MovedTicketBody),
    updateTicket: (key, patch) => request('PATCH', ticketPath(key), patch, TicketBody),
    changeAssignees: (key, add, remove) =>
      request('PUT', ticketPath(key, '/assignees'), { add: add.map(idSelector), remove }, AssigneesSetSchema),
    changeLabels: (key, add, remove) => request('PUT', ticketPath(key, '/labels'), { add, remove }, TicketBody),
    ticketTemplates: () => request('GET', '/api/ticket-templates', undefined, TicketTemplatesSchema),
    createTicket: (ticket) => request('POST', '/api/tickets', ticket, CreatedTicketSchema),
    addComment: (key, body, answers) =>
      request(
        'POST',
        ticketPath(key, '/comments'),
        { body, ...(answers === undefined ? {} : { answers }) },
        AddedCommentBody,
      ),
    editComment: (key, commentId, body) =>
      request('PATCH', ticketPath(key, `/comments/${encodeURIComponent(commentId)}`), { body }, CommentBody),
    addRelation: (key, kind, relatedKey, replace) =>
      request(
        'PUT',
        ticketPath(key, `/relations/${kind}/${encodeURIComponent(relatedKey)}`),
        replace === true ? { replace } : undefined,
        RelationChangedSchema,
      ),
    linkCandidates: (key, kind, text) => {
      const params = new URLSearchParams({ kind, ...(text === '' ? {} : { text }) });
      return request('GET', ticketPath(key, `/link-candidates?${params.toString()}`), undefined, LinkCandidatesBody);
    },
    removeRelation: (key, kind, relatedKey) =>
      request(
        'DELETE',
        ticketPath(key, `/relations/${kind}/${encodeURIComponent(relatedKey)}`),
        undefined,
        RelationChangedSchema,
      ),
    listBoardViews: () => request('GET', boardViewPath(), undefined, SavedBoardViewListBody),
    createBoardView: (view) => request('POST', boardViewPath(), view, SavedBoardViewBody),
    deleteBoardView: (id) => request('DELETE', boardViewPath(id), undefined, BoardViewDeletedSchema),
    listNotifications: (cursor, read = false) => {
      const params = new URLSearchParams({
        ...(cursor === null ? {} : { cursor }),
        ...(read ? { read: 'true' } : {}),
      });
      const query = params.size === 0 ? '' : `?${params}`;
      return request('GET', notificationsPath(query), undefined, NotificationFeedSchema);
    },
    readNotification: (id) =>
      request('POST', notificationsPath(`/${encodeURIComponent(id)}/read`), undefined, NotificationFeedSchema),
    readAllNotifications: () => request('POST', notificationsPath('/read-all'), undefined, NotificationFeedSchema),
    listUsers: () => request('GET', '/api/users', undefined, UsersBody),
    inviteUser: (githubLogin, role, internalTeam) =>
      request('POST', '/api/users', { githubLogin, role, internalTeam }, InvitedBody),
    setUserDisabled: (userId, disabled) =>
      request('PATCH', `/api/users/${encodeURIComponent(userId)}`, { disabled }, UserBody),
    setUserInternalTeam: (userId, internalTeam) =>
      request('PATCH', `/api/users/${encodeURIComponent(userId)}`, { internalTeam }, UserBody),
    setUserRole: (userId, role) => request('PATCH', `/api/users/${encodeURIComponent(userId)}`, { role }, UserBody),
    listTokens: () => request('GET', '/api/tokens', undefined, TokensBody),
    createToken: (token) => request('POST', '/api/tokens', token, IssuedTokenBody),
    revokeToken: (tokenId) => request('DELETE', `/api/tokens/${encodeURIComponent(tokenId)}`, undefined, TokenBody),
    getOAuthAuthorization: (requestToken) =>
      request(
        'GET',
        `/api/oauth/authorizations/${encodeURIComponent(requestToken)}`,
        undefined,
        OAuthAuthorizationSchema,
      ),
    decideOAuthAuthorization: (requestToken, decision) =>
      request(
        'POST',
        `/api/oauth/authorizations/${encodeURIComponent(requestToken)}/decision`,
        { decision },
        OAuthDecidedSchema,
      ),
    getReleaseEnvironments: () => request('GET', '/api/release-environments', undefined, TrackedEnvironmentsBody),
    projectEnvironments: (key) =>
      request('GET', `${projectPath(key)}/environments`, undefined, ProjectEnvironmentsSchema),
    putProjectEnvironments: (key, body) =>
      request('PUT', `${projectPath(key)}/environments`, body, ProjectEnvironmentsSchema),
    readEnvironment: (project, environment) => {
      const path = `${projectPath(project)}/environments/${encodeURIComponent(environment)}/read-now`;
      return request('POST', path, undefined, TrackedEnvironmentBody);
    },
    putWorkflow: (workflow) => request('PUT', '/api/workflow', workflow, WorkflowSchema),
    deleteWorkflowStatus: (key, deletion) =>
      request('DELETE', deleteStatusPath(key, deletion), undefined, WorkflowDeletedSchema),
    countTickets: async (statusKey) => {
      const query = new URLSearchParams({ status: statusKey, limit: '1' });
      const result = await request('GET', `/api/tickets?${query.toString()}`, undefined, TicketListSchema);
      return result.ok ? { ok: true, data: result.data.total } : result;
    },
    listUntracked: (offset) =>
      request('GET', `/api/tickets?releaseTracked=false&limit=200&offset=${offset}`, undefined, TicketListSchema),
    countProjectTickets: async (project) => {
      const query = new URLSearchParams({ project, limit: '1' });
      const result = await request('GET', `/api/tickets?${query.toString()}`, undefined, TicketListSchema);
      return result.ok ? { ok: true, data: result.data.total } : result;
    },
    workRules: () => request('GET', '/api/projects/work-rules', undefined, WorkRulesBody),
    listArchive: (query) => request('GET', `/api/tickets?${archiveQuery(query)}`, undefined, TicketListSchema),
    listClosedOnBoard: (query) => request('GET', `/api/tickets?${closedQuery(query)}`, undefined, TicketListSchema),
    searchBoard: (query) => request('GET', `/api/tickets?${boardSearchQuery(query)}`, undefined, TicketListSchema),
    ticketChoices: (query) => {
      const path = `/api/tickets/choices?${narrow(boardParams(query), query)}`;
      return request('GET', path, undefined, TicketChoicesSchema);
    },
    searchTickets: (words) => request('GET', ticketSearchPath(words), undefined, TicketListSchema),
    archiveTickets: (keys) => request('POST', '/api/tickets/archive', { keys }, ArchivedSchema),
    releaseTrackingRules: () => request('GET', '/api/release-tracking/rules', undefined, TrackingRulesSchema),
    putReleaseTrackingRules: (rules) => request('PUT', '/api/release-tracking/rules', rules, TrackingRulesSavedSchema),
    previewReleaseTrackingRules: (rules) =>
      request(
        'PUT',
        '/api/release-tracking/rules',
        { ...rules, preview: true },
        ClosingTicketsBodySchema,
        undefined,
        false,
      ),
    projects: () => request('GET', '/api/projects', undefined, ProjectsSchema),
    project: (key) => request('GET', projectPath(key), undefined, ProjectDetailBody),
    suggestProjectKey: (name) =>
      request('GET', `/api/projects/key-suggestion?name=${encodeURIComponent(name)}`, undefined, KeySuggestionBody),
    createProject: (project) => request('POST', '/api/projects', project, ProjectBody),
    updateProject: (key, patch) => request('PATCH', projectPath(key), patch, ProjectBody),
    movePreview: (project, includeFinished, page) => {
      const paged = page === undefined ? '' : `&offset=${page.offset}&limit=${page.limit}`;
      const path = `${projectPath(project)}/move-matching?includeFinished=${includeFinished}${paged}`;
      return request('GET', path, undefined, MovePreviewBody);
    },
    moveMatching: (project, body) => request('POST', `${projectPath(project)}/move-matching`, body, MovedBody),
    removeProject: (key, revision) =>
      request('DELETE', `${projectPath(key)}?revision=${revision}`, undefined, ProjectRemovedSchema),
    errorSources: (project) => request('GET', errorSourcePath(project), undefined, ErrorSourcesBody),
    createErrorSource: (project, body) => request('POST', errorSourcePath(project), body, ErrorSourceCreatedBody),
    createSourceToken: (project, key, expiresAt, replaceUnused) =>
      request(
        'POST',
        `${errorSourcePath(project, key)}/tokens`,
        replaceUnused === true ? { expiresAt, replaceUnused } : { expiresAt },
        SourceTokenIssuedBody,
      ),
    revokeSourceToken: (project, key, tokenId) =>
      request(
        'DELETE',
        `${errorSourcePath(project, key)}/tokens/${encodeURIComponent(tokenId)}`,
        undefined,
        SourceTokenRevokedBody,
      ),
    updateErrorSource: (project, key, patch) => request('PATCH', errorSourcePath(project, key), patch, ErrorSourceBody),
    testErrorSource: async (project, key) => {
      const result = await request(
        'POST',
        `${errorSourcePath(project, key)}/scan-now`,
        undefined,
        ErrorSourceScanSchema,
      );
      return result.ok ? { ok: true, data: result.data.report } : result;
    },
  };
}

export type BoardData = {
  workflow: Workflow;
  tickets: Ticket[];
  total: number;
  statusTotals?: Record<string, number> | null;
  loaded?: number;
};

export const MAX_BOARD_TICKETS = 2_000;

export async function listAllTickets(
  api: ApiClient,
  project: string | null,
  only?: ListedOnly,
): Promise<ApiResult<TicketList>> {
  const read = (offset: number) =>
    only === undefined ? api.listTickets(offset, project) : api.listTickets(offset, project, only);
  const first = await read(0);
  if (!first.ok) return first;
  const tickets = [...first.data.tickets];
  while (tickets.length < Math.min(first.data.total, MAX_BOARD_TICKETS)) {
    const next = await read(tickets.length);
    if (!next.ok) return next;
    if (next.data.tickets.length === 0) break;
    tickets.push(...next.data.tickets);
  }
  return { ok: true, data: { ...first.data, tickets } };
}

export async function loadBoard(api: ApiClient, project: string | null = null): Promise<ApiResult<BoardData>> {
  const [workflow, list] = await Promise.all([api.workflow(), listAllTickets(api, project)]);
  if (!workflow.ok) return workflow;
  if (!list.ok) return list;
  const { tickets, total, statusTotals = null } = list.data;
  return { ok: true, data: { workflow: workflow.data, tickets, total, statusTotals } };
}

export async function loadTicketPage(
  api: ApiClient,
  key: string,
): Promise<ApiResult<{ workflow: Workflow; ticket: TicketDetail }>> {
  const [workflow, ticket] = await Promise.all([api.workflow(), api.getTicket(key)]);
  if (!workflow.ok) return workflow;
  if (!ticket.ok) return ticket;
  return { ok: true, data: { workflow: workflow.data, ticket: ticket.data } };
}
