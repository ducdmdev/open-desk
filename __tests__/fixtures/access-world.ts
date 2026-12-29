import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { notifications } from '@desk/database/schemas/notifications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { ensureCollectorUser, issueToken, type Principal, type SessionPrincipal } from '@desk/domain/auth.ts';
import { recordHeartbeat } from '@desk/domain/collector.ts';
import { createErrorSource, type ScanControl } from '@desk/domain/error-sources.ts';
import { createIgnoreRule } from '@desk/domain/ignore-rules.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { upsertLesson } from '@desk/domain/lessons.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createProject } from '@desk/domain/projects.ts';
import { readTrackingRules, replaceTrackingRules } from '@desk/domain/release-tracking-rules.ts';
import { createSavedBoardView } from '@desk/domain/saved-board-views.ts';
import { type AttachmentSurface, addAttachment, createBufferGate } from '@desk/domain/ticket-attachments.ts';
import { createTicketEvents, type TicketActor } from '@desk/domain/ticket-context.ts';
import { recordFixes } from '@desk/domain/ticket-fixes.ts';
import { addTicketRelation } from '@desk/domain/ticket-relations.ts';
import { addComment, addLink, askPerson, createTicket, setTicketAssignees } from '@desk/domain/tickets.ts';
import type { TriageJob, TriageQueue } from '@desk/domain/triage-queue.ts';
import { createIssueBodySearch } from '@desk/github/issue-body-search.ts';
import { createIssueWatcher } from '@desk/github/issue-watcher.ts';
import { createApp } from '@desk/http/app.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createGithubOAuthTransport, FAKE_GITHUB_CLIENT_ID } from '@desk/resources/github-oauth-transport.ts';
import type { VictoriaTelemetryClient } from '@desk/scan/adapters/victoria/telemetry.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { createFakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { createFakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import { mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { victoriaKindsReading } from '@tests/fixtures/victoria.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { appTransports, immediateTimer } from '@tests/github/harness.ts';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

export const PUBLIC_URL = 'https://desk.example.test';
const PUBLIC_HOST = 'desk.example.test';
const PROTOCOL = '2026-07-28';
const HIDDEN_REPO = { owner: 'acme', name: 'quokka-app' };
const OPEN_REPO = { owner: 'acme', name: 'apple' };
const PEOPLE = { kind: 'user', via: 'ui', canForce: false } as const;

export type Reply = { status: number; headers: string; body: string };
export type ToolReply = { outcome: string; body: string; text: string };

export type SendInit = {
  as?: 'apple-collector' | 'nobody';
  body?: unknown;
  form?: FormData;
};

export type AccessKind = 'one' | 'all';

const ContentBlock = z.object({
  type: z.string(),
  text: z.string().nullish(),
  data: z.string().nullish(),
  resource: z.object({ uri: z.string(), blob: z.string().nullish(), text: z.string().nullish() }).nullish(),
});

const Envelope = z.object({
  result: z
    .object({
      content: z.array(ContentBlock).nullish(),
      isError: z.boolean().nullish(),
      tools: z.array(z.object({ name: z.string(), inputSchema: z.unknown() })).nullish(),
    })
    .nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});

const ErrorText = z.object({ error: z.string() });

function decoded(base64: string | null | undefined): string {
  return base64 == null ? '' : Buffer.from(base64, 'base64').toString('utf8');
}

function outcomeOf(text: string): string {
  try {
    const parsed = ErrorText.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.error : 'error_without_code';
  } catch {
    return 'invalid_arguments';
  }
}

async function envelopeOf(response: Response): Promise<{ envelope: z.infer<typeof Envelope>; raw: string }> {
  const raw = await response.text();
  const streamed = (response.headers.get('content-type') ?? '').startsWith('text/event-stream');
  const json = streamed
    ? raw
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .at(-1)
    : raw;
  return { envelope: Envelope.parse(JSON.parse(json ?? 'null')), raw };
}

function need<T extends { status: string }, S extends T['status']>(result: T, status: S): Extract<T, { status: S }> {
  const is = (value: T): value is Extract<T, { status: S }> => value.status === status;
  if (!is(result)) throw new Error(`seeding the world failed: ${result.status}, expected ${status}`);
  return result;
}

async function seedWorld(kind: AccessKind, scope: ReturnType<typeof createScope>, mcpPath: string) {
  const auth = await resolveAuthDeps(scope);
  const clock = mutableClock(auth.clock, auth.clock.now());
  const redact = await scope.resolve(redactUtility);
  const fingerprint = await scope.resolve(fingerprintUtility);
  const deps = { ...auth, clock };
  const events = createTicketEvents({ onListenerError: () => undefined });
  const system = { db: auth.db, clock, ids: auth.ids, events, access: SYSTEM_ACCESS, sourceKinds: auth.sourceKinds };

  const ritaId = await insertUser(deps, { login: 'rita', role: 'admin', internalTeam: true });
  const aliceId = await insertUser(deps, { login: 'alice', role: 'admin', internalTeam: true });
  const alice: TicketActor = { ...PEOPLE, userId: aliceId };
  const rita: TicketActor = { ...PEOPLE, userId: ritaId };

  need(
    await createProject(
      system,
      { key: 'APPA', name: 'apple', isDefault: true, repos: ['acme/apple'], areaLabels: ['apple-area'] },
      alice,
    ),
    'created',
  );
  need(
    await createProject(
      system,
      {
        key: 'ZZQXJK',
        name: 'quokka shop',
        description: 'the quokka project',
        repos: ['acme/quokka-app'],
        areaLabels: ['quokka-area'],
        workRules: 'quokka work rules',
      },
      alice,
    ),
    'created',
  );

  for (const [project, name, repo] of [
    ['APPA', 'apple', 'acme/apple'],
    ['ZZQXJK', 'quokka', 'acme/quokka-app'],
  ] as const) {
    need(
      await createErrorSource(system, {
        project,
        input: {
          key: `${name}-push`,
          displayName: `${name} push`,
          kind: 'collector',
          environment: 'dev',
          settings: { environmentTag: 'dev', payload: 'redacted' },
        },
        actor: aliceId,
      }),
      'created',
    );
    need(
      await createErrorSource(system, {
        project,
        input: {
          key: `${name}-direct`,
          displayName: `${name} direct`,
          kind: 'victoria',
          environment: 'qs',
          settings: {
            environmentTag: 'qs',
            logsUrl: `http://${name}-logs.internal.test`,
            tracesUrl: `http://${name}-traces.internal.test`,
          },
          services: [`${name}-backend`],
        },
        actor: aliceId,
      }),
      'created',
    );
    need(
      await recordHeartbeat(system, {
        errorSourceKey: `${name}-push`,
        heartbeat: {
          errorSourceKey: `${name}-push`,
          collectorVersion: `1.0.0-${name}`,
          environmentTag: 'dev',
          payload: 'redacted',
          intervalMs: 60_000,
          sources: [],
        },
        actor: aliceId,
      }),
      'ok',
    );
    need(
      await saveEnvironments(
        system,
        [
          {
            key: `${name}-live`,
            name: `${name} live`,
            versionUrl: `https://${name}.example.test/version`,
            versionField: 'commit',
            repo,
            isClosing: true,
            statusKey: null,
            graceMs: 0,
            pollIntervalMs: 60_000,
            enabled: true,
          },
        ],
        { project },
      ),
      'ok',
    );
  }

  const ingestDeps = { ...system, redact, fingerprint };
  const shared = {
    service: 'shop-backend',
    operation: 'flow.shared-read',
    errorCode: 'SHARED_READ_FAILED',
    message: 'shared read failed',
  };
  const ingest = async (source: string, events: readonly unknown[]) =>
    need(await ingestEvents(ingestDeps, { errorSourceKey: source, events }), 'ok').needsTriage;
  const [aError, aShared] = await ingest('apple-push', [
    erroredSpanEvent({
      naturalKey: 'apple-own',
      rawDigest: '1'.repeat(64),
      service: 'apple-backend',
      operation: 'flow.apple-read',
      errorCode: 'APPLE_READ_FAILED',
      message: 'apple read failed',
      traceId: 'a'.repeat(32),
    }),
    erroredSpanEvent({ ...shared, naturalKey: 'apple-shared', rawDigest: '2'.repeat(64), traceId: 'b'.repeat(32) }),
  ]);
  const [bError, bShared] = await ingest('quokka-push', [
    erroredSpanEvent({
      naturalKey: 'quokka-own',
      rawDigest: '3'.repeat(64),
      service: 'quokka-backend',
      operation: 'flow.quokka-read',
      errorCode: 'QUOKKA_READ_FAILED',
      message: 'quokka read failed',
      traceId: 'beef'.repeat(8),
    }),
    erroredSpanEvent({ ...shared, naturalKey: 'quokka-shared', rawDigest: '4'.repeat(64), traceId: 'dead'.repeat(8) }),
  ]);
  if (aError === undefined || aShared === undefined || bError === undefined || bShared === undefined) {
    throw new Error('seeding the world failed: not every error opened a ticket');
  }

  const fake = createFakeGithubApi(clock, { repo: OPEN_REPO.name });
  fake.addRepo('acme/quokka-app');
  const transports = appTransports(fake, clock);
  const openIssue = fake.seedIssue({ title: 'apple issue', body: 'the body of an orchard report', labels: ['bug'] });
  const hiddenIssue = fake
    .repo('acme/quokka-app')
    .seedIssue({ title: 'quokka issue', body: 'the body of an orchard report about a quokka', labels: ['bug'] });

  const ticket = async (
    project: string,
    title: string,
    options: { actor?: TicketActor; issue?: { repo: string; number: number } } = {},
  ) =>
    need(
      await createTicket(system, {
        source: options.issue === undefined ? 'desk' : 'github',
        fields: { title, summary: `${title} summary`, severity: 'S2', environments: ['dev'] },
        actor: options.actor ?? alice,
        project: { key: project },
        ...(options.issue === undefined
          ? {}
          : {
              github: {
                repo: options.issue.repo,
                issueNumber: options.issue.number,
                issueUrl: `https://github.com/${options.issue.repo}/issues/${options.issue.number}`,
                labels: ['bug'],
                updatedAt: clock.nowDate(),
                authorLogin: 'alice',
              },
            }),
      }),
      'created',
    ).ticket;

  const a1 = await ticket('APPA', 'apple crash at login', { actor: rita });
  const a2 = await ticket('APPA', 'apple issue', { issue: { repo: 'acme/apple', number: openIssue.number } });
  const a3 = await ticket('APPA', 'apple parent');
  const a4 = await ticket('APPA', 'apple spare');
  const b1 = await ticket('ZZQXJK', 'quokka crash at login', { actor: rita });
  const b2 = await ticket('ZZQXJK', 'quokka issue', { issue: { repo: 'acme/quokka-app', number: hiddenIssue.number } });
  const b3 = await ticket('ZZQXJK', 'quokka child');
  const b4 = await ticket('ZZQXJK', 'quokka blocked');

  for (const [held, repo, issue] of [
    [a2, 'acme/apple', openIssue],
    [b2, 'acme/quokka-app', hiddenIssue],
  ] as const) {
    const nodeId =
      repo === 'acme/apple' ? `I_fake_acme_apple_${issue.number}` : `I_fake_acme_quokka-app_${issue.number}`;
    await auth.db.insert(issuePublications).values({
      id: auth.ids.generate(),
      ticketId: held.id,
      issueNumber: issue.number,
      issueNodeId: nodeId,
      repo,
      createdAt: clock.nowDate(),
      createdBy: 'test',
    });
  }

  for (const key of [a1.key, b1.key]) {
    need(await setTicketAssignees(system, { key, assignees: [ritaId], actor: alice }), 'updated');
  }
  const comment = async (key: string, body: string, actor: TicketActor) =>
    need(await addComment(system, { key, body, kind: 'comment', actor }), 'created').comment.id;
  const aComment = await comment(a1.key, 'apple comment by rita', rita);
  const bComment = await comment(b1.key, 'quokka comment by rita', rita);
  await comment(a1.key, 'apple comment by alice', alice);
  await comment(b1.key, 'quokka comment by alice', alice);

  const relate = async (key: string, kind: 'parent' | 'blocked_by', relatedKey: string) =>
    need(await addTicketRelation(system, { key, kind, relatedKey, actor: alice }), 'added');
  await relate(a1.key, 'blocked_by', b1.key);
  await relate(a2.key, 'parent', b2.key);
  await relate(b3.key, 'parent', a3.key);
  await relate(b4.key, 'blocked_by', b1.key);

  const store = createFakeAttachmentStore();
  const attachmentPorts = {
    db: auth.db,
    clock,
    ids: auth.ids,
    store,
    limits: { maxBytes: 1_048_576, perTicket: 5 },
    redact,
  };
  const attach = async (key: string, fileName: string, text: string) =>
    need(
      await addAttachment(
        { ...attachmentPorts, access: SYSTEM_ACCESS },
        {
          key,
          fileName,
          contentType: 'text/markdown',
          bytes: new TextEncoder().encode(text),
          confirmNoPersonalData: true,
          actor: alice,
        },
      ),
      'created',
    ).attachment.id;
  const aAttachment = await attach(a1.key, 'apple-notes.md', '# apple notes');
  const bAttachment = await attach(b1.key, 'quokka-notes.md', '# quokka notes');

  const ask = async (key: string, question: string, actor: TicketActor, person: string) =>
    need(
      await askPerson(
        { ...system, accessOf: async () => SYSTEM_ACCESS },
        { key, question, person, actor: { ...actor, via: 'mcp' } },
      ),
      'asked',
    ).id;
  const answer = async (key: string, body: string, question: string) =>
    need(await addComment(system, { key, body, kind: 'comment', answers: question, actor: alice }), 'created');
  const aQuestion = await ask(a1.key, 'may the apple read be retried?', alice, ritaId);
  const bQuestion = await ask(b1.key, 'may the quokka read be retried?', alice, ritaId);
  await answer(a1.key, 'the first apple cache', await ask(a1.key, 'which apple cache is right?', rita, aliceId));
  await answer(b1.key, 'the first quokka cache', await ask(b1.key, 'which quokka cache is right?', rita, aliceId));
  await auth.db
    .update(notifications)
    .set({ readAt: clock.nowDate() })
    .where(and(eq(notifications.recipientUserId, ritaId), eq(notifications.kind, 'commented')));

  for (const [key, repo, number, title] of [
    [a1.key, 'acme/apple', 41, `fix the apple read, see ${b1.key}`],
    [b1.key, 'acme/quokka-app', 43, 'fix the quokka read'],
  ] as const) {
    const url = `https://github.com/${repo}/pull/${number}`;
    need(await addLink(system, { key, kind: 'pr', url, number, state: 'open', actor: alice }), 'created');
    await auth.db.insert(pullEvidence).values({
      id: auth.ids.generate(),
      repo,
      number,
      url,
      state: 'open',
      headSha: 'c'.repeat(40),
      title,
      authorLogin: 'alice',
      pullFetchedAt: clock.nowDate(),
      createdAt: clock.nowDate(),
      createdBy: 'test',
    });
  }

  const fingerprintOf = async (key: string) => {
    const [row] = await auth.db
      .select({ id: fingerprints.id, hash: fingerprints.hash, ticketId: tickets.id, projectId: tickets.projectId })
      .from(fingerprints)
      .innerJoin(tickets, eq(tickets.fingerprintId, fingerprints.id))
      .where(eq(tickets.key, key));
    if (row === undefined) throw new Error(`no fingerprint behind ${key}`);
    return { id: row.id, ticketId: row.ticketId, projectId: row.projectId, ref: `ed-${row.hash.slice(0, 16)}` };
  };
  const aRef = await fingerprintOf(aError.ticketKey);
  const bRef = await fingerprintOf(bError.ticketKey);
  const sharedA = await fingerprintOf(aShared.ticketKey);
  const sharedB = await fingerprintOf(bShared.ticketKey);
  if (sharedA.ref !== sharedB.ref) throw new Error('seeding the world failed: the shared error has two refs');

  const fixed = [
    { key: aError.ticketKey, ticket: aRef, repo: 'acme/apple', name: 'apple', number: 41 },
    { key: bError.ticketKey, ticket: bRef, repo: 'acme/quokka-app', name: 'quokka', number: 43 },
  ];
  for (const entry of fixed) {
    need(
      await recordFixes(system, {
        ticketId: entry.ticket.ticketId,
        repo: entry.repo,
        fixes: [
          {
            prNumber: entry.number,
            mergeSha: 'd'.repeat(40),
            mergedAt: clock.nowDate(),
            source: 'pr_link',
            backportOfPr: null,
          },
        ],
        actor: alice,
      }),
      'recorded',
    );
    const runId = auth.ids.generate();
    await auth.db.insert(triageRuns).values({
      id: runId,
      ticketId: entry.ticket.ticketId,
      projectId: entry.ticket.projectId,
      fingerprintId: entry.ticket.id,
      trigger: 'new',
      model: `${entry.name}-model`,
      status: 'succeeded',
      output: { summary: `${entry.name} triage` },
      startedAt: clock.nowDate(),
      createdAt: clock.nowDate(),
      createdBy: 'test',
    });
    await upsertLesson(system, {
      ticketId: entry.ticket.ticketId,
      closedAt: clock.nowDate(),
      triageRunId: null,
      prediction: {
        fingerprintRef: entry.ticket.ref,
        service: `${entry.name}-backend`,
        operation: `flow.${entry.name}-read`,
        errorCode: `${entry.name.toUpperCase()}_READ_FAILED`,
        exceptionType: 'TraceError',
        component: entry.name,
        framePaths: [`apps/${entry.name}/src/read.ts`],
        predictedArea: `${entry.name}-area`,
        predictedSeverity: 'S2',
        predictedConfidence: 'high',
      },
      fix: {
        prNumber: entry.number,
        prTitle: `${entry.name} fix`,
        mergedSha: 'd'.repeat(40),
        paths: [`apps/${entry.name}/src/read.ts`],
      },
    });
  }

  const notificationOf = async (ticketId: string) => {
    const [row] = await auth.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.ticketId, ticketId), eq(notifications.recipientUserId, ritaId)))
      .limit(1);
    if (row === undefined) throw new Error(`no notification about ${ticketId}`);
    return row.id;
  };
  const aNotification = await notificationOf(a1.id);
  const bNotification = await notificationOf(b1.id);

  const view = async (name: string, project: string) =>
    need(
      await createSavedBoardView(
        { db: auth.db, clock, ids: auth.ids, redact, access: SYSTEM_ACCESS },
        {
          userId: ritaId,
          name: `${name} view`,
          filters: {
            text: name,
            submitted: false,
            origin: { source: null, project },
            assignee: { kind: 'all' },
            label: null,
            severity: null,
            priority: null,
            environment: null,
          },
        },
      ),
      'created',
    ).view.id;
  const aView = await view('apple', 'APPA');
  const bView = await view('quokka', 'ZZQXJK');

  const ignoreRule = async (project: string, pattern: string) =>
    need(
      await createIgnoreRule(
        { db: auth.db, clock, ids: auth.ids, access: SYSTEM_ACCESS, redact },
        project,
        { field: 'environment', pattern, reason: 'lab traffic' },
        alice,
      ),
      'created',
    ).rule.id;
  const aRule = await ignoreRule('APPA', 'apple-lab');
  const bRule = await ignoreRule('ZZQXJK', 'quokka-lab');
  const aToolRule = await ignoreRule('APPA', 'apple-tool-lab');
  const bToolRule = await ignoreRule('ZZQXJK', 'quokka-tool-lab');
  const wideRule = async (pattern: string) => {
    const id = auth.ids.generate();
    await auth.db
      .insert(ignoreRules)
      .values({ id, field: 'service', pattern, reason: 'noise', createdAt: clock.nowDate(), createdBy: 'test' });
    return id;
  };
  const deskRule = await wideRule('wide-lab');
  const deskToolRule = await wideRule('wide-tool-lab');

  const tracking = await readTrackingRules(system);
  need(
    await replaceTrackingRules(system, {
      revision: tracking.revision,
      rules: [
        {
          outcome: 'tracked',
          labels: [],
          sources: ['github'],
          types: [],
          repos: ['acme/apple', 'acme/quokka-app'],
          note: 'issues of both repositories',
        },
      ],
      actor: alice,
      closeTickets: false,
    }),
    'ok',
  );

  const [visible] = await auth.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'APPA'));
  if (visible === undefined) throw new Error('seeding the world failed: no project APPA');
  const only: ProjectAccess = { kind: 'projects', projectIds: new Set([visible.id]) };
  const accessOfRita: ProjectAccess = kind === 'one' ? only : { kind: 'all' };
  const projectAccess = async (principal: Principal): Promise<ProjectAccess> =>
    principal.userId === ritaId ? accessOfRita : { kind: 'all' };

  const collectorToken = async (errorSourceKey: string) => {
    const collector = need(
      await ensureCollectorUser({ ...deps, access: SYSTEM_ACCESS }, { errorSourceKey, actor: 'test' }),
      'ok',
    );
    const issued = await issueToken(deps, {
      userId: collector.userId,
      name: `${errorSourceKey} token`,
      scope: 'collector',
      ttlDays: 30,
      errorSourceId: collector.errorSourceId,
      actor: ritaId,
    });
    const [row] = await auth.db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(eq(apiTokens.userId, collector.userId));
    if (row === undefined) throw new Error(`no token for ${errorSourceKey}`);
    return { userId: collector.userId, tokenId: row.id, token: issued.plaintext };
  };
  const appleCollector = await collectorToken('apple-push');
  const quokkaCollector = await collectorToken('quokka-push');
  const ritaToken = await mintTokenFor(deps, ritaId, { name: 'rita token' });

  const asked: { logs: string[]; scans: string[]; triage: TriageJob[]; versions: string[] } = {
    logs: [],
    scans: [],
    triage: [],
    versions: [],
  };
  const victoria: VictoriaTelemetryClient = {
    queryLogs: async (input) => {
      asked.logs.push(input.baseUrl);
      const name = input.baseUrl.includes('quokka') ? 'quokka' : 'apple';
      return {
        status: 'ok',
        data: [{ _time: clock.nowIso(), _msg: `${name} log line`, service: `${name}-backend`, level: 'error' }],
      };
    },
    searchTraces: async (input) => {
      asked.logs.push(input.baseUrl);
      return { status: 'ok', data: [] };
    },
    getTrace: async (input) => {
      asked.logs.push(input.baseUrl);
      return { status: 'ok', data: null };
    },
  };
  const scan: ScanControl = {
    scanNow: async (key) => {
      asked.scans.push(key);
      return { status: 'busy' };
    },
    state: () => null,
  };
  const triage: TriageQueue = {
    enabled: true,
    enqueue: (jobs) => {
      asked.triage.push(...jobs);
      return jobs.length;
    },
    holds: () => false,
    drain: async () => undefined,
  };
  const log = recordingLog();
  const repos = {
    list: async () => [OPEN_REPO, HIDDEN_REPO],
    paused: transports.paused,
    transport: transports.forRepo,
  };
  const watcher = createIssueWatcher(
    { db: auth.db, clock, ids: auth.ids, redact, repos, timer: immediateTimer(clock), log: log.log },
    { tickMs: 5_000 },
  );
  const bodySearch = createIssueBodySearch({
    privacyOf: async () => 'healthcare-de',
    transports,
    listRepos: repos.list,
    clock,
    redact,
    log: log.log,
  });
  const attachments: AttachmentSurface = { deps: attachmentPorts, gate: createBufferGate(4) };
  const wide = { limit: 100_000, windowSeconds: 60 };
  const session: SessionPrincipal = {
    via: 'session',
    sessionId: 'session-of-rita',
    userId: ritaId,
    handle: 'rita',
    role: 'admin',
    expiresAt: clock.now().add({ hours: 24 * 30 }),
  };

  const app = createApp({
    ...deps,
    version: 'test',
    publicUrl: PUBLIC_URL,
    bootstrapToken: null,
    resolveSession: async (cookie) => (cookie === 'rita' ? session : null),
    projectAccess,
    login: {
      oauth: createGithubOAuthTransport(
        {
          oauthBaseUrl: PUBLIC_URL,
          apiBaseUrl: PUBLIC_URL,
          clientId: FAKE_GITHUB_CLIENT_ID,
          clientSecret: 'unused',
        },
        async () => new Response('unused', { status: 503 }),
      ),
      access: { mode: 'org-or-list', org: 'acme', allowedLogins: [] },
      sessionSecret: 'session-secret-for-the-project-access-walk',
    },
    ticketEvents: events,
    attachments,
    issueControl: watcher,
    bodySearch,
    github: transports,
    deskTickets: { redact },
    ingest: { redact, fingerprint },
    scan,
    environmentReader: {
      readNow: async (_access, source) => {
        asked.versions.push(source.versionUrl);
        return { status: 'read' };
      },
    },
    triage,
    log: log.log,
    authRateLimit: wide,
    oauthRateLimit: wide,
    mcpRateLimit: { perClient: wide, perToken: wide },
    mcp: (tickets) =>
      createDeskMcpEndpoint({
        auth: deps,
        tickets,
        projectAccess,
        sourceKinds: victoriaKindsReading(victoria),
        version: 'test',
        redact,
        attachments,
        issueControl: watcher,
        errorSources: { scan, observedSinceMs: null, staleAfterMs: null, maxSourceFailures: 3 },
        github: transports,
        triage,
        telemetry: {
          fetch: async () => {
            throw new Error('the scripted client makes no request');
          },
        },
        log: log.log,
      }),
  });

  const send = async (method: string, path: string, init: SendInit = {}): Promise<Reply> => {
    const as = init.as ?? 'session';
    const headers = new Headers({ host: PUBLIC_HOST });
    if (as === 'session') {
      headers.set('cookie', 'desk_session=rita');
      headers.set('origin', PUBLIC_URL);
    } else if (as !== 'nobody') {
      headers.set('authorization', `Bearer ${appleCollector.token}`);
    }
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    const payload = init.form ?? (init.body === undefined ? null : JSON.stringify(init.body));
    const response = await app.request(`${PUBLIC_URL}${path}`, { method, headers, body: payload });
    return {
      status: response.status,
      headers: JSON.stringify([...response.headers]),
      body: await response.text(),
    };
  };

  let nextId = 1;
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const headers = new Headers({
      host: PUBLIC_HOST,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${ritaToken}`,
      'mcp-protocol-version': PROTOCOL,
      'mcp-method': method,
    });
    if (typeof params.name === 'string') headers.set('mcp-name', params.name);
    const meta = {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL,
      'io.modelcontextprotocol/clientInfo': { name: 'project-access-walk', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const response = await app.request(`${PUBLIC_URL}${mcpPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params: { ...params, _meta: meta } }),
    });
    if (response.status !== 200) throw new Error(`mcp answered ${response.status}`);
    return envelopeOf(response);
  };

  const tool = async (name: string, args: Record<string, unknown>): Promise<ToolReply> => {
    const { envelope, raw } = await rpc('tools/call', { name, arguments: args });
    if (envelope.error != null) {
      return { outcome: `rpc_${envelope.error.code}`, body: raw, text: JSON.stringify(envelope.error) };
    }
    const content = envelope.result?.content ?? [];
    const files = content.map((block) => `${decoded(block.data)}${decoded(block.resource?.blob)}`).join('');
    const outcome = envelope.result?.isError === true ? outcomeOf(content[0]?.text ?? '') : 'ok';
    return { outcome, body: `${raw}${files}`, text: `${content.map((block) => block.text ?? '').join('\n')}${files}` };
  };

  const listTools = async () => (await rpc('tools/list', {})).envelope.result?.tools ?? [];
  const discover = async () => (await rpc('server/discover', {})).raw;

  return {
    db: auth.db,
    clock,
    newId: auth.ids,
    app,
    fake,
    store,
    asked,
    send,
    tool,
    listTools,
    discover,
    people: { rita: ritaId, alice: aliceId },
    collectors: { quokka: quokkaCollector.userId },
    tokens: { quokka: quokkaCollector.tokenId },
    keys: {
      a1: a1.key,
      a2: a2.key,
      a3: a3.key,
      a4: a4.key,
      aError: aError.ticketKey,
      aShared: aShared.ticketKey,
      b1: b1.key,
      b2: b2.key,
      b3: b3.key,
      b4: b4.key,
      bError: bError.ticketKey,
      bShared: bShared.ticketKey,
    },
    refs: { a: aRef.ref, b: bRef.ref, shared: sharedA.ref },
    ids: {
      aComment,
      bComment,
      aAttachment,
      bAttachment,
      aQuestion,
      bQuestion,
      aView,
      bView,
      aNotification,
      bNotification,
      bFingerprint: bRef.id,
      aRule,
      bRule,
      aToolRule,
      bToolRule,
      deskRule,
      deskToolRule,
    },
  };
}

export type AccessWorld = Awaited<ReturnType<typeof seedWorld>>;

export async function withAccessWorld<T>(
  kind: AccessKind,
  run: (world: AccessWorld) => Promise<T>,
  mcpPath = '/mcp?toolsets=all',
): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    return await run(await seedWorld(kind, scope, mcpPath));
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}
