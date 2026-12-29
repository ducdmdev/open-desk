import { createAbandonedRunSweep } from '@desk/agent/run-sweep.ts';
import { setupTriageAgent } from '@desk/agent/service.ts';
import { deskConfig, readDeskConfig } from '@desk/config.ts';
import { migrateDeskDatabase } from '@desk/database/migrate.ts';
import { seedDefaultProject, seedWorkflow } from '@desk/database/seed.ts';
import { applyBootstrapAdminFromEnv } from '@desk/domain/auth.ts';
import { HEALTH_MAX_SOURCE_FAILURES, staleAfterMsOf } from '@desk/domain/error-sources.ts';
import { createIgnoreTally } from '@desk/domain/ignore-tally.ts';
import { INGEST_CONNECTIONS } from '@desk/domain/ingest.ts';
import { resolveSession } from '@desk/domain/login.ts';
import { oauthEndpoints } from '@desk/domain/oauth-endpoints.ts';
import { privacyOfRepo } from '@desk/domain/privacy.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { closeOnTrackingInputsChanged } from '@desk/domain/release-tracking-close.ts';
import { repoSlug } from '@desk/domain/repo-routing.ts';
import { ATTACHMENT_BUFFER_SLOTS, type AttachmentSurface, createBufferGate } from '@desk/domain/ticket-attachments.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { supersedeAfterMoveBack } from '@desk/domain/ticket-fixes.ts';
import {
  createBackportFinder,
  createContainmentCheck,
  createLinkedPullClassifier,
} from '@desk/github/fix-containment.ts';
import { createIssueBodySearch } from '@desk/github/issue-body-search.ts';
import { createIssueWatcher, type IssueWatcher } from '@desk/github/issue-watcher.ts';
import { createLessonHarvester } from '@desk/github/lessons-harvest.ts';
import { createIssueMirror } from '@desk/github/mirror.ts';
import { createPullEvidenceRefresher } from '@desk/github/pull-evidence.ts';
import { projectGithubRepos } from '@desk/github/repos.ts';
import { createApp, type LoginConfig, ticketListenerErrorLogger } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { LONG_REQUEST_SECONDS, runsLong } from '@desk/http/long-requests.ts';
import { createDeskMcpEndpoint, type DeskMcpEndpoint } from '@desk/mcp/server.ts';
import { anthropicTransport } from '@desk/resources/anthropic-transport.ts';
import { attachmentStorage } from '@desk/resources/attachment-store.ts';
import { deskDb } from '@desk/resources/drizzle.ts';
import { githubAppTransports } from '@desk/resources/github-app-transport.ts';
import { githubOAuthTransport } from '@desk/resources/github-oauth-transport.ts';
import { issueTimer } from '@desk/resources/issue-timer.ts';
import { releaseTimer } from '@desk/resources/release-timer.ts';
import { releaseVersionHttp } from '@desk/resources/release-version-http.ts';
import { scanTimer } from '@desk/resources/scan-timer.ts';
import { sourceHttp } from '@desk/resources/source-http.ts';
import { watchTimer } from '@desk/resources/watch-timer.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { ATTACHMENT_SWEEP_INTERVAL_MS, createAttachmentSweep } from '@desk/scan/attachment-sweep.ts';
import { COLLECTOR_WATCH_INTERVAL_MS, createCollectorWatch } from '@desk/scan/collector-watch.ts';
import { dbCursorStore } from '@desk/scan/cursor.ts';
import { CORRELATE_BATCH, CORRELATE_RECHECK_MS, createDeskSweep } from '@desk/scan/desk-sweep.ts';
import { createEnvironmentReader } from '@desk/scan/environment-read.ts';
import {
  BACKPORT_RECHECK_MS,
  createReleaseWatch,
  MAX_BACKPORT_CHECKS_PER_TICK,
  MAX_COMPARES_PER_TICK,
  MAX_LINKED_READS_PER_TICK,
  RELEASE_WATCH_INTERVAL_MS,
} from '@desk/scan/release-watch.ts';
import { createScanLoop, type ScanLoop } from '@desk/scan/scanner.ts';
import { dbSink } from '@desk/scan/sink.ts';
import { DEFAULT_SCAN_LIMITS } from '@desk/scan/source.ts';
import { dbScanTargets } from '@desk/scan/targets.ts';
import { createTrackingSweep, TRACKING_SWEEP_BATCH, TRACKING_SWEEP_INTERVAL_MS } from '@desk/scan/tracking-sweep.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { LOG_SERVICE_NAME, logContext, logUtility } from '@desk/utilities/log.ts';
import { randomUtility } from '@desk/utilities/random.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createSlots } from '@desk/utilities/slots.ts';
import { createScope } from '@pumped-fn/lite';
import { getConnInfo } from 'hono/bun';

const deploymentEnv = process.env.DESK_DEPLOYMENT?.trim() ?? '';
const logTag = logContext({ service: LOG_SERVICE_NAME, deployment: deploymentEnv === '' ? null : deploymentEnv });
const loaded = readDeskConfig(process.env);
if (loaded.status === 'invalid') {
  const startup = createScope({ tags: [logTag] });
  (await startup.resolve(logUtility)).error(`desk configuration is invalid: ${loaded.issues.join('; ')}`, {
    'error.source': 'startup.config',
    code: 'invalid_config',
    issues: loaded.issues,
  });
  process.exit(1);
}
const { config } = loaded;
const scope = createScope({ tags: [deskConfig(config), logTag] });
const log = await scope.resolve(logUtility);

await migrateDeskDatabase(config.databaseUrl);
const db = await scope.resolve(deskDb);
const ids = await scope.resolve(idUtility);
const clock = await scope.resolve(dateUtility);
const random = await scope.resolve(randomUtility);
const seedDeps = { ids, now: clock.nowDate(), actor: 'system' };
await seedWorkflow(db, seedDeps);
await seedDefaultProject(db, seedDeps);

const authDeps = { db, clock, ids, random };
const bootstrap = await applyBootstrapAdminFromEnv(authDeps, config.bootstrap.adminLogin);
if (bootstrap.status === 'created' || bootstrap.status === 'promoted') {
  log.info(`desk bootstrap admin ${bootstrap.user.handle} ${bootstrap.status}`);
} else if (bootstrap.status === 'invalid_login') {
  log.error('DESK_BOOTSTRAP_ADMIN_LOGIN is not a valid GitHub login; bootstrap skipped', {
    'error.source': 'startup.bootstrap-admin',
    code: 'invalid_bootstrap_login',
  });
}

const { features } = config;
const { sessionSecret } = config;
const login: LoginConfig = {
  oauth: await scope.resolve(githubOAuthTransport),
  access: config.access,
  sessionSecret,
};
if (config.auth.provider === 'fake') {
  log.warn(`desk login uses the FAKE GitHub provider at ${config.auth.oauthBaseUrl} (local development only)`);
}
const resolveSessionCookie: SessionResolver = (cookie, asked) =>
  resolveSession({ ...authDeps, sessionSecret }, cookie, asked);

let watcher: IssueWatcher | null = null;

const redact = await scope.resolve(redactUtility);
const attachmentObjects = await scope.resolve(attachmentStorage);
const attachmentSweep =
  attachmentObjects === null
    ? null
    : createAttachmentSweep(
        { db, clock, store: attachmentObjects, log, timer: await scope.resolve(watchTimer) },
        { intervalMs: ATTACHMENT_SWEEP_INTERVAL_MS },
      );
const attachmentSurface: AttachmentSurface = {
  deps: {
    db,
    clock,
    ids,
    store: attachmentObjects,
    limits: { maxBytes: config.attachments.maxBytes, perTicket: config.attachments.perTicket },
    redact,
  },
  gate: createBufferGate(ATTACHMENT_BUFFER_SLOTS),
};
const ticketEvents = createTicketEvents({ onListenerError: ticketListenerErrorLogger(log) });
ticketEvents.onStatusChanged(async (event) => {
  const moved = await supersedeAfterMoveBack({ db, clock, ids }, event);
  if (moved.status !== 'superseded') return;
  log.info('desk board move superseded the fixes of the ticket', {
    ticketKey: event.ticketKey,
    superseded: moved.superseded,
  });
});
ticketEvents.onTrackingInputsChanged(
  closeOnTrackingInputsChanged({ db, clock, ids, events: ticketEvents, access: SYSTEM_ACCESS }),
);
const githubTransports = await scope.resolve(githubAppTransports);
const githubRepos = githubTransports === null ? null : projectGithubRepos(db, githubTransports);
const anthropic = await scope.resolve(anthropicTransport);
const triageAgent = setupTriageAgent({
  transport: anthropic,
  deps: {
    db,
    clock,
    ids,
    events: ticketEvents,
    redact,
    log,
  },
});

if (githubRepos !== null) {
  watcher = createIssueWatcher(
    {
      db,
      clock,
      ids,
      redact,
      repos: githubRepos,
      events: ticketEvents,
      timer: await scope.resolve(issueTimer),
      log,
      mirror: createIssueMirror({ db, clock, ids, redact, log, repos: githubRepos }),
      evidence: createPullEvidenceRefresher({ db, clock, ids, log, repos: githubRepos }),
      lessons: createLessonHarvester({ db, clock, ids, redact, repos: githubRepos, log }),
    },
    {
      tickMs: config.issues.syncIntervalMs,
      syncIntervalMs: config.issues.syncIntervalMs,
      mirrorIntervalMs: config.issues.syncIntervalMs,
      evidenceIntervalMs: config.issues.syncIntervalMs,
    },
  );
} else {
  log.info('desk GitHub issues disabled: GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY not set');
}
const version = config.appVersion ?? 'local';
const ignoreTally = createIgnoreTally();
const ingestUtilities = {
  redact,
  fingerprint: await scope.resolve(fingerprintUtility),
  log,
  warnedEnvironments: new Set<string>(),
  limitNotices: new Map<string, number>(),
  ignoreTally,
  slots: createSlots(INGEST_CONNECTIONS),
};
const fetchSource = await scope.resolve(sourceHttp);
const scanLoop: ScanLoop | null =
  config.scan === null
    ? null
    : createScanLoop(
        {
          fetch: fetchSource,
          clock,
          redact: ingestUtilities.redact,
          cursors: dbCursorStore({ db, clock, ids }),
          sink: dbSink({ db, clock, ids, events: ticketEvents, sourceKinds: SOURCE_KINDS, ...ingestUtilities }),
          limits: { ...DEFAULT_SCAN_LIMITS, backfillMs: config.scan.backfillMs },
          targets: dbScanTargets(db, SOURCE_KINDS, log),
          timer: await scope.resolve(scanTimer),
          log,
          onNeedsTriage: (requests) => {
            triageAgent.queue.enqueue(requests);
          },
        },
        { intervalMs: config.scan.intervalMs, maxBackoffMs: Math.max(config.scan.intervalMs, 15 * 60_000) },
      );
const observedSinceMs = clock.nowMs();
const collectorWatch = createCollectorWatch(
  { db, clock, log, timer: await scope.resolve(watchTimer), sourceKinds: SOURCE_KINDS },
  { intervalMs: COLLECTOR_WATCH_INTERVAL_MS, observedSinceMs },
);
const trackingSweep = createTrackingSweep(
  { db, clock, ids, events: ticketEvents, log, timer: await scope.resolve(watchTimer) },
  { intervalMs: TRACKING_SWEEP_INTERVAL_MS, batchSize: TRACKING_SWEEP_BATCH },
);
const deskSweep = createDeskSweep(
  {
    db,
    clock,
    ids,
    log,
    timer: await scope.resolve(watchTimer),
    agentRunSweep: createAbandonedRunSweep({ db, clock, log }),
  },
  {
    intervalMs: config.issues.syncIntervalMs,
    maxCorrelatePerTick: CORRELATE_BATCH,
    correlateRecheckMs: CORRELATE_RECHECK_MS,
  },
);
const containment =
  githubTransports === null ? null : createContainmentCheck({ db, clock, ids, transports: githubTransports });
const releaseWatch =
  githubTransports === null || githubRepos === null || containment === null
    ? null
    : createReleaseWatch(
        {
          db,
          clock,
          ids,
          log,
          timer: await scope.resolve(releaseTimer),
          events: ticketEvents,
          versions: await scope.resolve(releaseVersionHttp),
          containment,
          backports: createBackportFinder({ transports: githubTransports, clock }),
          linkedPulls: createLinkedPullClassifier({ transports: githubTransports, clock }),
          repos: githubRepos,
        },
        {
          intervalMs: RELEASE_WATCH_INTERVAL_MS,
          maxComparesPerTick: MAX_COMPARES_PER_TICK,
          maxBackportChecksPerTick: MAX_BACKPORT_CHECKS_PER_TICK,
          maxLinkedReadsPerTick: MAX_LINKED_READS_PER_TICK,
          backportRecheckMs: BACKPORT_RECHECK_MS,
        },
      );
const scanIntervalMs =
  scanLoop === null || config.scan === null || !config.scan.enabled ? undefined : config.scan.intervalMs;
const environmentReader = createEnvironmentReader({
  db,
  clock,
  ids,
  versions: await scope.resolve(releaseVersionHttp),
});
const mcpEndpoints: DeskMcpEndpoint[] = [];
const app = createApp({
  ...authDeps,
  version,
  publicUrl: config.publicUrl,
  bootstrapToken: config.bootstrap.token,
  resolveSession: resolveSessionCookie,
  projectAccess: everyProject,
  sourceKinds: SOURCE_KINDS,
  login,
  deskTickets: { redact },
  attachments: attachmentSurface,
  issueControl: watcher,
  peerAddress: (c) => getConnInfo(c).remote.address ?? null,
  trustForwardedFor: config.trustForwardedFor,
  ticketEvents,
  bodySearch: createIssueBodySearch({
    transports: githubTransports,
    listRepos: async () => (githubRepos === null ? [] : githubRepos.list()),
    privacyOf: (repo) => privacyOfRepo(db, repoSlug(repo)),
    clock,
    redact,
    log,
  }),
  github: githubTransports,
  environmentReader,
  triage: triageAgent.queue,
  log,
  mcp: (tickets) => {
    const endpoint = createDeskMcpEndpoint({
      auth: authDeps,
      tickets,
      projectAccess: everyProject,
      sourceKinds: SOURCE_KINDS,
      version,
      redact,
      attachments: attachmentSurface,
      issueControl: watcher,
      errorSources: {
        scan: scanLoop,
        observedSinceMs,
        staleAfterMs: staleAfterMsOf(scanIntervalMs),
        maxSourceFailures: HEALTH_MAX_SOURCE_FAILURES,
      },
      triage: triageAgent.queue,
      github: githubTransports,
      telemetry: features.telemetryTools ? { fetch: fetchSource } : null,
      ignoreTally,
      resourceMetadataUrl: oauthEndpoints(config.publicUrl).resourceMetadataUrl,
      publicUrl: config.publicUrl,
      log,
    });
    mcpEndpoints.push(endpoint);
    return endpoint;
  },
  ingest: ingestUtilities,
  observedSinceMs,
  ...(scanLoop === null ? {} : { scan: scanLoop }),
  ...(scanIntervalMs === undefined ? {} : { scanIntervalMs }),
});

const server = Bun.serve({
  port: config.port,
  fetch: (request, self) => {
    if (runsLong(request)) self.timeout(request, LONG_REQUEST_SECONDS);
    return app.fetch(request, self);
  },
});
log.info(`desk server listening on :${server.port}`);
watcher?.start();
if (watcher !== null)
  log.info('desk GitHub watcher reading the repositories of the projects; it never writes to issues');
if (scanLoop !== null && config.scan?.enabled === true) {
  scanLoop.start();
  log.info(`desk scanner polling the error sources it reads itself every ${config.scan.intervalMs / 1000}s`);
}

releaseWatch?.start();
if (releaseWatch !== null) {
  log.info(`desk release watch polling enabled release environments every ${RELEASE_WATCH_INTERVAL_MS / 1000}s`);
}
collectorWatch.start();
log.info(`desk collector watch over enabled collector sources every ${COLLECTOR_WATCH_INTERVAL_MS / 1000}s`);
trackingSweep.start();
log.info(`desk tracking sweep closing untracked tickets every ${TRACKING_SWEEP_INTERVAL_MS / 1000}s`);
deskSweep.start();
log.info(
  `desk sweep settling abandoned agent runs and grouping tickets by trace every ${config.issues.syncIntervalMs / 1000}s, with or without GitHub`,
);
if (attachmentSweep === null) {
  log.info('desk attachments off: DESK_S3_ENDPOINT / DESK_S3_BUCKET / DESK_S3_ACCESS_KEY / DESK_S3_SECRET_KEY not set');
} else {
  attachmentSweep.start();
  log.info(
    `desk attachments on, bucket ${config.attachments.storage?.bucket ?? '-'}, sweep every ${ATTACHMENT_SWEEP_INTERVAL_MS / 1000}s`,
  );
}

const shutdown = async (): Promise<void> => {
  await releaseWatch?.stop();
  await deskSweep.stop();
  await trackingSweep.stop();
  await collectorWatch.stop();
  await attachmentSweep?.stop();
  await scanLoop?.stop();
  await watcher?.stop();
  await Promise.all([...mcpEndpoints.map((endpoint) => endpoint.close()), server.stop()]);
  await ignoreTally.flush(db).catch((error: unknown) => {
    log.error('desk could not write the counts of the ignore rules', {
      'error.source': 'ingest.store',
      'exception.type': error instanceof Error ? error.name : 'non-error thrown',
    });
  });
  await scope.dispose();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
