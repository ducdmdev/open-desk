import { type AuthDeps, canonicalBearer, hashToken, touchLastUsed, verifyToken } from '@desk/domain/auth.ts';
import type { DeskTicketPorts } from '@desk/domain/desk-tickets.ts';
import type { EnvironmentReader } from '@desk/domain/environment-polling.ts';
import {
  type ErrorSourceVerdict,
  getErrorSource,
  getErrorSourceCursors,
  HEALTH_MAX_SOURCE_FAILURES,
  judgeErrorSourceScans,
  listScanTargets,
  type ScanControl,
  type ScanTarget,
  staleAfterMsOf,
} from '@desk/domain/error-sources.ts';
import type { IgnoreTally } from '@desk/domain/ignore-tally.ts';
import { type AccessPolicy, type GithubOAuthPort, signInRule } from '@desk/domain/login.ts';
import { oauthEndpoints } from '@desk/domain/oauth-endpoints.ts';
import { OTLP_PATH } from '@desk/domain/otlp-events.ts';
import { type ProjectAccessPort, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { SourceKind } from '@desk/domain/source-kinds.ts';
import type { AttachmentSurface } from '@desk/domain/ticket-attachments.ts';
import {
  createTicketEvents,
  type IssueBodySearch,
  type StatusChangedEvent,
  type TicketEvents,
  type TicketPorts,
  type TrackingInputsChangedEvent,
} from '@desk/domain/ticket-context.ts';
import { DISABLED_TRIAGE_QUEUE, type TriageQueue } from '@desk/domain/triage-queue.ts';
import { type PrincipalEnv, principalMiddleware, type SessionResolver } from '@desk/http/auth-middleware.ts';
import { errorAttributes } from '@desk/http/errors.ts';
import { type PeerAddress, type RateLimitPolicy, rateLimit } from '@desk/http/rate-limit.ts';
import { activityRoutes } from '@desk/http/routes/activity.ts';
import { agentRoutes } from '@desk/http/routes/agent.ts';
import { assignableUsersRoutes } from '@desk/http/routes/assignable-users.ts';
import { attachmentRoutes } from '@desk/http/routes/attachments.ts';
import { authRoutes, meRoutes } from '@desk/http/routes/auth.ts';
import {
  briefRoutes,
  commentEditRoutes,
  peopleRoutes,
  queueRoutes,
  relationRoutes,
} from '@desk/http/routes/collaboration.ts';
import { errorActionRoutes } from '@desk/http/routes/error-actions.ts';
import { errorSourceRoutes } from '@desk/http/routes/error-sources.ts';
import { githubLoginRoutes, sessionsRoutes } from '@desk/http/routes/github-oauth.ts';
import { ignoreRuleRoutes, ignoreSuggestionRoutes } from '@desk/http/routes/ignore-rules.ts';
import { ingestRoutes } from '@desk/http/routes/ingest.ts';
import { installationRoutes } from '@desk/http/routes/installation.ts';
import { type IssueControl, issuesRoutes } from '@desk/http/routes/issues.ts';
import { lessonsRoutes } from '@desk/http/routes/lessons.ts';
import { notificationRoutes } from '@desk/http/routes/notifications.ts';
import { oauthConsentRoutes, oauthRoutes, oauthWellKnownRoutes } from '@desk/http/routes/oauth.ts';
import { otlpRoutes } from '@desk/http/routes/otlp.ts';
import { projectOverviewRoutes } from '@desk/http/routes/project-overview.ts';
import { projectsRoutes } from '@desk/http/routes/projects.ts';
import { pushRoutes } from '@desk/http/routes/push.ts';
import { projectEnvironmentRoutes, releaseEnvironmentRoutes } from '@desk/http/routes/release-environments.ts';
import { releaseTrackingRoutes } from '@desk/http/routes/release-tracking.ts';
import { savedBoardViewRoutes } from '@desk/http/routes/saved-board-views.ts';
import { senderGate } from '@desk/http/routes/sender.ts';
import { setupRoutes } from '@desk/http/routes/setup.ts';
import { ticketTemplatesRoutes } from '@desk/http/routes/ticket-templates.ts';
import { ticketsRoutes } from '@desk/http/routes/tickets.ts';
import { tokensRoutes } from '@desk/http/routes/tokens.ts';
import { triageRoutes } from '@desk/http/routes/triage.ts';
import { usersRoutes } from '@desk/http/routes/users.ts';
import { workflowRoutes } from '@desk/http/routes/workflow.ts';
import type { GithubAppTransports } from '@desk/resources/github-app-transport.ts';
import type { FingerprintUtility } from '@desk/utilities/fingerprint.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { type RedactUtility, redactRules } from '@desk/utilities/redact.ts';
import type { Slots } from '@desk/utilities/slots.ts';
import { hostHeaderValidation, originValidation } from '@modelcontextprotocol/hono';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

export type AppDeps = AuthDeps & {
  version: string;
  publicUrl: string;
  bootstrapToken: string | null;
  resolveSession: SessionResolver;
  projectAccess: ProjectAccessPort;
  sourceKinds: readonly SourceKind[];
  login: LoginConfig;
  deskTickets?: DeskTicketPorts;
  attachments?: AttachmentSurface | null;
  issueControl?: IssueControl | null;
  authRateLimit?: RateLimitPolicy;
  oauthRateLimit?: RateLimitPolicy;
  peerAddress?: PeerAddress;
  trustForwardedFor?: boolean;
  ticketEvents?: TicketEvents;
  bodySearch?: IssueBodySearch;
  github?: Pick<GithubAppTransports, 'statusOf'> | null;
  environmentReader?: EnvironmentReader;
  mcp?: McpEndpointFactory;
  mcpRateLimit?: McpRateLimit;
  ingest?: IngestUtilities;
  scan?: ScanControl;
  scanIntervalMs?: number;
  observedSinceMs?: number;
  triage?: TriageQueue;
  log?: LogUtility;
};

export type McpEndpoint = { fetch(request: Request): Promise<Response> };
export type McpEndpointFactory = (tickets: TicketPorts) => McpEndpoint;
export type McpRateLimit = { perClient: RateLimitPolicy; perToken: RateLimitPolicy };
export type IngestUtilities = {
  redact: RedactUtility;
  fingerprint: FingerprintUtility;
  log?: LogUtility;
  warnedEnvironments?: Set<string>;
  limitNotices?: Map<string, number>;
  newTicketsPerHour?: number;
  ignoreTally?: IgnoreTally;
  slots?: Slots;
};

export type LoginConfig = { oauth: GithubOAuthPort; access: AccessPolicy; sessionSecret: string };

export const AUTH_RATE_LIMIT: RateLimitPolicy = { limit: 30, windowSeconds: 60 };
export const OAUTH_RATE_LIMIT: RateLimitPolicy = { limit: 60, windowSeconds: 60 };
export const MCP_RATE_LIMIT: McpRateLimit = {
  perClient: { limit: 600, windowSeconds: 60 },
  perToken: { limit: 240, windowSeconds: 60 },
};

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
function mcpTokenKey(c: Context, client: string): string {
  const bearer = canonicalBearer(c.req.header('authorization'));
  return bearer === null ? `client:${client}` : `token:${hashToken(bearer)}`;
}

export function ticketListenerErrorLogger(
  log: LogUtility | undefined,
): (error: unknown, event: StatusChangedEvent | TrackingInputsChangedEvent) => void {
  return (error, event) => {
    if ('to' in event) {
      log?.error('desk status listener failed', {
        'error.source': 'tickets.status-listener',
        ticketKey: event.ticketKey,
        to: event.to.key,
        ...errorAttributes(error),
      });
      return;
    }
    log?.error('desk tracking listener failed', {
      'error.source': 'tickets.tracking-listener',
      ticketKey: event.ticketKey,
      ...errorAttributes(error),
    });
  };
}

async function judgeErrorSource(deps: AppDeps, control: ScanControl, target: ScanTarget): Promise<ErrorSourceVerdict> {
  const system = {
    db: deps.db,
    clock: deps.clock,
    ids: deps.ids,
    access: SYSTEM_ACCESS,
    sourceKinds: deps.sourceKinds,
  };
  const errorSource = await getErrorSource(system, target.key);
  return judgeErrorSourceScans({
    clock: deps.clock,
    staleAfterMs: staleAfterMsOf(deps.scanIntervalMs),
    maxSourceFailures: HEALTH_MAX_SOURCE_FAILURES,
    target,
    loop: control.state(target.key),
    cursors: errorSource === null ? [] : await getErrorSourceCursors(system, errorSource.id),
  });
}

async function scanIsHealthy(deps: AppDeps, control: ScanControl): Promise<boolean> {
  let healthy = true;
  for (const target of await listScanTargets(deps.db, SYSTEM_ACCESS, deps.sourceKinds)) {
    if (!(await judgeErrorSource(deps, control, target)).healthy) healthy = false;
  }
  return healthy;
}

export function createApp(deps: AppDeps): Hono<PrincipalEnv> {
  const app = new Hono<PrincipalEnv>();
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    deps.log?.error('desk request failed', {
      'error.source': 'http.request',
      method: c.req.method,
      route: c.req.routePath,
      ...errorAttributes(error),
    });
    return c.json({ error: 'internal_error' }, 500);
  });
  app.get('/health/version', (c) => c.json({ version: deps.version }));
  app.get('/health', async (c) => {
    const healthy = deps.scan === undefined ? null : await scanIsHealthy(deps, deps.scan);
    const ok = healthy !== false;
    return c.json(
      { ok, name: 'desk', version: deps.version, scan: healthy === null ? null : { healthy } },
      ok ? 200 : 503,
    );
  });

  app.use(
    '/api/auth/*',
    rateLimit({
      policy: deps.authRateLimit ?? AUTH_RATE_LIMIT,
      clock: deps.clock,
      peerAddress: deps.peerAddress ?? (() => null),
      trustForwardedFor: deps.trustForwardedFor ?? false,
    }),
  );
  const oauthLimiter = rateLimit({
    policy: deps.oauthRateLimit ?? OAUTH_RATE_LIMIT,
    clock: deps.clock,
    peerAddress: deps.peerAddress ?? (() => null),
    trustForwardedFor: deps.trustForwardedFor ?? false,
  });
  app.use('/oauth/*', oauthLimiter);
  app.use('/api/oauth/*', oauthLimiter);
  const ticketEvents =
    deps.ticketEvents ?? createTicketEvents({ onListenerError: ticketListenerErrorLogger(deps.log) });
  const triage = deps.triage ?? DISABLED_TRIAGE_QUEUE;
  const { sourceKinds } = deps;
  const ingestDeps =
    deps.ingest === undefined
      ? null
      : { db: deps.db, clock: deps.clock, ids: deps.ids, events: ticketEvents, ...deps.ingest, sourceKinds, triage };
  if (ingestDeps !== null) {
    const gate = senderGate({ ...ingestDeps, ownOrigin: new URL(deps.publicUrl).origin });
    app.route('/api/ingest', pushRoutes(gate));
    app.route(OTLP_PATH, otlpRoutes(gate));
  }

  app.use(
    '/api/*',
    principalMiddleware({
      tokens: {
        verify: (plaintext) => verifyToken(deps, plaintext),
        touch: (tokenId) => touchLastUsed(deps, tokenId),
      },
      resolveSession: deps.resolveSession,
      publicUrl: deps.publicUrl,
      projectAccess: deps.projectAccess,
    }),
  );

  app.route('/api/auth', authRoutes(deps));
  app.route('/api/installation', installationRoutes({ db: deps.db, clock: deps.clock }, signInRule(deps.login.access)));
  app.route('/api/agent', agentRoutes({ db: deps.db, clock: deps.clock, triage }));
  app.route('/api/me', meRoutes(deps));
  const loginDeps = { ...deps, ...deps.login };
  app.route('/api/auth', githubLoginRoutes(loginDeps));
  app.route('/api/sessions', sessionsRoutes(loginDeps));
  const oauthDeps = { ...deps, endpoints: oauthEndpoints(deps.publicUrl) };
  app.route('/.well-known', oauthWellKnownRoutes(oauthDeps));
  app.route('/oauth', oauthRoutes(oauthDeps));
  app.route('/api/oauth', oauthConsentRoutes(oauthDeps));

  app.route('/api/users', usersRoutes(deps));
  app.route('/api/tokens', tokensRoutes(deps));

  const ticketDeps = {
    db: deps.db,
    clock: deps.clock,
    ids: deps.ids,
    events: ticketEvents,
    ...(deps.bodySearch === undefined ? {} : { bodySearch: deps.bodySearch }),
  };
  app.route('/api/tickets', triageRoutes({ db: deps.db, clock: deps.clock, triage }));
  app.route('/api/ticket-templates', ticketTemplatesRoutes(deps.attachments ?? null));
  app.route('/api/tickets', attachmentRoutes(deps.attachments ?? null));
  const typedDeps = { ...ticketDeps, redact: deps.deskTickets?.redact ?? redactRules };
  const agentState = { hasApiKey: triage.enabled, holds: (ticketKey: string) => triage.holds(ticketKey) };
  app.route('/api/tickets', ticketsRoutes(typedDeps, agentState, deps.deskTickets ?? null));
  app.route('/api/tickets', errorActionRoutes(ticketDeps));
  app.route('/api/users', assignableUsersRoutes(ticketDeps));
  app.route('/api/me/notifications', notificationRoutes(ticketDeps));
  app.route('/api/activity', activityRoutes(ticketDeps));
  app.route('/api/tickets', briefRoutes(ticketDeps));
  app.route('/api/tickets', commentEditRoutes(typedDeps));
  app.route('/api/tickets', relationRoutes(ticketDeps));
  app.route('/api/people', peopleRoutes(ticketDeps));
  app.route('/api/me', queueRoutes(ticketDeps));
  app.route('/api/me/board-views', savedBoardViewRoutes(ticketDeps, deps.deskTickets ?? null));
  app.route('/api/workflow', workflowRoutes(ticketDeps));
  app.route('/api/release-tracking', releaseTrackingRoutes(ticketDeps));
  app.route('/api/projects', projectsRoutes(ticketDeps, deps.github ?? null, deps.log));
  const ignoreTally = deps.ingest?.ignoreTally;
  app.route('/api/projects', ignoreRuleRoutes({ ...ticketDeps, redact: typedDeps.redact, ignoreTally }));
  app.route('/api/tickets', ignoreSuggestionRoutes(ticketDeps));
  const environmentPorts = { ...ticketDeps, reader: deps.environmentReader ?? null };
  app.route('/api/projects', projectEnvironmentRoutes(environmentPorts));
  app.route('/api/release-environments', releaseEnvironmentRoutes(environmentPorts));
  app.route('/api/issues', issuesRoutes({ control: deps.issueControl ?? null }));
  app.route('/api/lessons', lessonsRoutes({ db: deps.db }));
  if (ingestDeps !== null) app.route('/api/ingest', ingestRoutes(ingestDeps));
  const scanControl = deps.scan;
  const errorSourcePorts = {
    db: deps.db,
    clock: deps.clock,
    ids: deps.ids,
    random: deps.random,
    publicUrl: deps.publicUrl,
    sourceKinds,
    scan: deps.scan ?? null,
    ignoreTally,
    ...(deps.observedSinceMs === undefined ? {} : { observedSinceMs: deps.observedSinceMs }),
    ...(deps.ingest?.newTicketsPerHour === undefined ? {} : { newTicketsPerHour: deps.ingest.newTicketsPerHour }),
    ...(scanControl === undefined
      ? {}
      : { verdict: (target: ScanTarget) => judgeErrorSource(deps, scanControl, target) }),
  };
  app.route('/api/projects', errorSourceRoutes(errorSourcePorts));
  app.route('/api/project-overview', projectOverviewRoutes(errorSourcePorts, deps.github ?? null));
  app.route('/api/setup', setupRoutes(ticketDeps));

  if (deps.mcp !== undefined) {
    const endpoint = deps.mcp(ticketDeps);
    const policy = deps.mcpRateLimit ?? MCP_RATE_LIMIT;
    const allowedHosts = [...new Set([new URL(deps.publicUrl).hostname, ...LOOPBACK_HOSTS])];
    const limiter = (limit: RateLimitPolicy, key?: (c: Context, client: string) => string) =>
      rateLimit({
        policy: limit,
        clock: deps.clock,
        peerAddress: deps.peerAddress ?? (() => null),
        trustForwardedFor: deps.trustForwardedFor ?? false,
        ...(key === undefined ? {} : { key }),
      });
    app.use('/mcp', hostHeaderValidation(allowedHosts), originValidation(allowedHosts));
    app.use('/mcp', limiter(policy.perClient), limiter(policy.perToken, mcpTokenKey));
    app.all('/mcp', (c) => endpoint.fetch(c.req.raw));
  }

  app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));
  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  return app;
}
