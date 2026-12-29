import { projects } from '@desk/database/schemas/projects.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { attachTicket } from '@desk/domain/canonical-tickets.ts';
import { recordPoll } from '@desk/domain/environment-polling.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { GITHUB_MIRROR_ACTOR, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { addComment, addLink, createTicket } from '@desk/domain/tickets.ts';
import { WORK_RULES } from '@desk/domain/work-context.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { corpusHits, PHI_CORPUS } from '@tests/fixtures/phi-corpus.ts';
import { RELEASE_REPO, type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROTOCOL = '2026-07-28';
const PUBLIC_URL = 'https://desk.example.test';
const PUBLIC_HOST = 'desk.example.test';
const KIOSK_REPO = 'acme/kiosk';
const PULL_URL = (number: number) => `https://github.com/${RELEASE_REPO}/pull/${number}`;

const RpcEnvelope = z.object({
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});
const ToolResult = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});
const ToolList = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      annotations: z.object({ readOnlyHint: z.boolean().nullish() }).nullish(),
      inputSchema: z.object({ additionalProperties: z.literal(false) }),
    }),
  ),
});

type ToolOutcome = { isError: boolean; data: Record<string, unknown>; text: string };

type Desk = {
  h: ReleaseHarness;
  context(key: string): Promise<ToolOutcome>;
  call(name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
  tools(): Promise<z.infer<typeof ToolList>['tools']>;
};

type IssueSeed = {
  title: string;
  repo: string;
  number: number;
  labels: string[];
  source?: 'github' | 'error';
  environments?: string[];
};

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    const scope = createScope({ presets: [preset(deskDatabaseUrl, h.url)] });
    try {
      const redact = await scope.resolve(redactUtility);
      const app = createApp({
        login: UNUSED_LOGIN,
        ...h.auth,
        version: 'test',
        publicUrl: PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        mcp: (ticketDeps) =>
          createDeskMcpEndpoint({
            auth: h.auth,
            tickets: ticketDeps,
            version: 'test',
            sourceKinds: SOURCE_KINDS,
            redact,
            log: silentLog,
            projectAccess: everyProject,
          }),
        projectAccess: everyProject,
      });
      const userId = await insertUser(h.auth, { login: 'bob', role: 'member', internalTeam: true });
      const token = await mintTokenFor(h.auth, userId);
      const rpc = async (method: string, params: Record<string, unknown>) => {
        const headers: Record<string, string> = {
          host: PUBLIC_HOST,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'mcp-protocol-version': PROTOCOL,
          'mcp-method': method,
        };
        if (method === 'tools/call' && typeof params.name === 'string') headers['mcp-name'] = params.name;
        const meta = {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientInfo': { name: 'work-context-spec', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        };
        const response = await app.request(`${PUBLIC_URL}/mcp`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
        });
        expect(response.status).toBe(200);
        return RpcEnvelope.parse(await response.json());
      };
      const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
        const envelope = await rpc('tools/call', { name, arguments: args });
        const result = ToolResult.parse(envelope.result);
        return {
          isError: result.isError ?? false,
          data: result.structuredContent ?? {},
          text: result.content.map((item) => item.text).join('\n'),
        };
      };
      await run({
        h,
        call,
        context: (key) => call('get_work_context', { key }),
        tools: async () => ToolList.parse((await rpc('tools/list', {})).result).tools,
      });
    } finally {
      await scope.dispose();
    }
  });
}

async function issueTicket(h: ReleaseHarness, seed: IssueSeed): Promise<{ id: string; key: string }> {
  const created = await createTicket(h.ticketDeps, {
    source: seed.source ?? 'github',
    fields: { title: seed.title, environments: seed.environments ?? [] },
    actor: GITHUB_MIRROR_ACTOR,
    github: {
      repo: seed.repo,
      issueNumber: seed.number,
      issueUrl: `https://github.com/${seed.repo}/issues/${seed.number}`,
      labels: seed.labels,
      updatedAt: h.clock.nowDate(),
    },
  });
  if (created.status !== 'created') throw new Error(`issue ticket: ${created.status}`);
  return { id: created.ticket.id, key: created.ticket.key };
}

function environmentId(h: ReleaseHarness, key: string): string {
  const id = h.environmentIds[key];
  if (id === undefined) throw new Error(`environment ${key} is not configured`);
  return id;
}

async function poll(h: ReleaseHarness, key: string, result: { version: string | null; error: string | null }) {
  await recordPoll(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    { environmentId: environmentId(h, key), result },
  );
}

async function deploy(h: ReleaseHarness, ticketId: string, key: string, version: string, fixIds: readonly string[]) {
  await recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    {
      ticketId,
      environmentId: environmentId(h, key),
      version,
      deployedAt: h.clock.nowDate(),
      fixIds,
      mode: 'record_only',
    },
  );
}

function environmentsOf(outcome: ToolOutcome): Record<string, unknown>[] {
  const release = z.object({ environments: z.array(z.record(z.string(), z.unknown())) }).parse(outcome.data.release);
  return release.environments;
}

describe('get_work_context', () => {
  test.concurrent('the general work rules keep the voice of the desk, as the General page shows them', () => {
    expect(Object.values(WORK_RULES).flatMap(brokenVoice)).toEqual([]);
  });

  test.concurrent('the work rules name no file, branch or environment of one project', () => {
    expect(Object.values(WORK_RULES).join('\n')).not.toMatch(
      /CLAUDE\.md|docs\/|release[- ]line|backport|\bstaging\b|\bdev\b|\bmain\b/i,
    );
  });

  test.concurrent(
    'a mirrored hotfix issue: seen in, pull requests, fixes, and per environment the version and whether it runs the fix',
    async () => {
      await withDesk(async ({ h, context }) => {
        await h.configure();
        const issue = await issueTicket(h, {
          title: 'Order list does not load',
          repo: RELEASE_REPO,
          number: 1701,
          labels: ['bug', 'hotfix', 'env:production'],
          environments: ['staging'],
        });
        const fixed = await h.adopt(issue.key, {
          status: 'fix-merged',
          fixes: [{ prNumber: 601 }, { prNumber: 602 }],
        });
        const [first] = fixed.fixIds;
        if (first === undefined) throw new Error('no fix recorded');
        await poll(h, 'dev', { version: '1.116.0', error: null });
        await poll(h, 'staging', { version: '1.116.0', error: null });
        await deploy(h, issue.id, 'dev', '1.116.0', fixed.fixIds);
        await deploy(h, issue.id, 'staging', '1.116.0', [first]);
        const open = PULL_URL(701);
        await addLink(h.ticketDeps, {
          key: issue.key,
          kind: 'pr',
          url: open,
          number: 701,
          state: 'open',
          actor: GITHUB_MIRROR_ACTOR,
        });
        await addLink(h.ticketDeps, {
          key: issue.key,
          kind: 'pr',
          url: PULL_URL(601),
          number: 601,
          state: 'merged',
          actor: GITHUB_MIRROR_ACTOR,
        });
        await addLink(h.ticketDeps, {
          key: issue.key,
          kind: 'pr',
          url: PULL_URL(655),
          number: 655,
          state: 'unlinked',
          actor: GITHUB_MIRROR_ACTOR,
        });
        const now = h.auth.clock.nowDate();
        await h.db.insert(pullEvidence).values({
          id: h.auth.ids.generate(),
          repo: RELEASE_REPO,
          number: 701,
          url: open,
          state: 'open',
          headSha: 'd'.repeat(40),
          ciVerdict: 'success',
          ciPassed: 4,
          ciFailed: 0,
          ciPending: 0,
          ciFetchedAt: now,
          reviewDecision: 'approved',
          reviewApprovals: 1,
          reviewChangesRequested: 0,
          reviewFetchedAt: now,
          createdAt: now,
          createdBy: 'github',
        });

        const outcome = await context(issue.key);

        expect(outcome.isError).toBe(false);
        expect(outcome.data).toEqual({
          key: issue.key,
          source: 'github',
          title: 'Order list does not load',
          repository: RELEASE_REPO,
          issue: {
            number: 1701,
            url: `https://github.com/${RELEASE_REPO}/issues/1701`,
            reference: `${RELEASE_REPO}#1701`,
          },
          canonicalKey: null,
          project: { key: 'DESK', name: 'Default', description: null },
          seenIn: ['production', 'staging'],
          baseBranch: 'main',
          pullRequests: [
            { url: open, number: 701, state: 'open', ci: 'success', review: 'approved' },
            { url: PULL_URL(601), number: 601, state: 'merged', ci: null, review: null },
          ],
          fixes: [
            {
              url: PULL_URL(601),
              repo: RELEASE_REPO,
              prNumber: 601,
              source: 'close_commit',
              mergedAt: '2026-11-25T08:00:00Z',
              required: true,
              excluded: false,
            },
            {
              url: PULL_URL(602),
              repo: RELEASE_REPO,
              prNumber: 602,
              source: 'close_commit',
              mergedAt: '2026-11-25T08:00:00Z',
              required: true,
              excluded: false,
            },
          ],
          release: {
            repository: RELEASE_REPO,
            releaseTracked: { tracked: true, by: 'default', rulePosition: null, ruleSummary: null, note: null },
            tracked: true,
            note: null,
            environments: [
              {
                key: 'dev',
                name: 'Dev',
                position: 0,
                isClosing: false,
                repo: RELEASE_REPO,
                running: { status: 'ok', version: '1.116.0', polledAt: '2026-11-25T08:00:00Z', error: null },
                fix: {
                  state: 'fixed',
                  covered: 2,
                  total: 2,
                  completedBy: { version: '1.116.0', deployedAt: '2026-11-25T08:00:00Z', prNumber: 602 },
                },
              },
              {
                key: 'staging',
                name: 'Staging',
                position: 1,
                isClosing: false,
                repo: RELEASE_REPO,
                running: { status: 'ok', version: '1.116.0', polledAt: '2026-11-25T08:00:00Z', error: null },
                fix: { state: 'partial', covered: 1, total: 2, completedBy: null },
              },
              {
                key: 'production',
                name: 'Production',
                position: 2,
                isClosing: true,
                repo: RELEASE_REPO,
                running: { status: 'not_polled', version: null, polledAt: null, error: null },
                fix: { state: 'not_fixed', covered: 0, total: 2, completedBy: null },
              },
            ],
          },
          rules: {
            source: WORK_RULES.source,
            text: [
              WORK_RULES.baseBranch,
              WORK_RULES.reproduce,
              WORK_RULES.verify,
              WORK_RULES.pullRequest,
              WORK_RULES.afterMerge,
            ].join('\n'),
          },
        });
        const byIssue = await context('Acme/Shop#1701');
        expect(byIssue.data).toEqual(outcome.data);
      });
    },
  );

  test.concurrent(
    'the answer names the project of the ticket, and its work rules take the place of the general ones',
    async () => {
      await withDesk(async ({ h, context, call }) => {
        await h.configure();
        const issue = await issueTicket(h, { title: 'Cart is empty', repo: RELEASE_REPO, number: 1703, labels: [] });
        const general = await context(issue.key);
        await h.db
          .update(projects)
          .set({ description: 'The online shop', workRules: 'Branch from main and add a test.' })
          .where(eq(projects.isDefault, true));

        const own = await context(issue.key);
        const brief = await call('get_implementation_brief', { key: issue.key });

        const expected = {
          project: { key: 'DESK', name: 'Default', description: 'The online shop' },
          rules: { source: 'Work rules of the project DESK', text: 'Branch from main and add a test.' },
        };
        expect(general.data.rules).toMatchObject({ source: WORK_RULES.source });
        expect(own.data).toMatchObject(expected);
        expect(brief.data.workContext).toMatchObject(expected);
      });
    },
  );

  test.concurrent('an environment whose last poll failed reports the error and no version', async () => {
    await withDesk(async ({ h, context }) => {
      await h.configure();
      const issue = await issueTicket(h, { title: 'Export hangs', repo: RELEASE_REPO, number: 1702, labels: [] });
      await poll(h, 'dev', { version: '1.115.0', error: null });
      await poll(h, 'staging', { version: '1.115.0', error: null });
      await poll(h, 'staging', { version: null, error: 'timeout' });
      await poll(h, 'production', { version: null, error: 'http_503' });

      const failed = environmentsOf(await context(issue.key));
      await poll(h, 'staging', { version: '1.116.0', error: null });
      const recovered = environmentsOf(await context(issue.key));

      expect(failed.map((environment) => [environment.key, environment.running])).toEqual([
        ['dev', { status: 'ok', version: '1.115.0', polledAt: '2026-11-25T08:00:00Z', error: null }],
        ['staging', { status: 'poll_failed', version: null, polledAt: '2026-11-25T08:00:00Z', error: 'timeout' }],
        ['production', { status: 'poll_failed', version: null, polledAt: '2026-11-25T08:00:00Z', error: 'http_503' }],
      ]);
      expect(recovered.map((environment) => environment.running)).toContainEqual({
        status: 'ok',
        version: '1.116.0',
        polledAt: '2026-11-25T08:00:00Z',
        error: null,
      });
    });
  });

  test.concurrent('a ticket with no issue has no repository and lists every enabled release environment', async () => {
    await withDesk(async ({ h, context }) => {
      await h.configure({ dev: { enabled: false } });
      const created = await createTicket(h.ticketDeps, {
        source: 'desk',
        fields: { title: 'Rework the onboarding checklist', environments: ['dev'] },
        actor: SYSTEM_JOB_ACTOR,
      });
      if (created.status !== 'created') throw new Error('desk ticket');

      const outcome = await context(created.ticket.key);

      expect(outcome.data).toMatchObject({
        key: created.ticket.key,
        source: 'desk',
        repository: null,
        issue: null,
        canonicalKey: null,
        seenIn: ['dev'],
        pullRequests: [],
        fixes: [],
        baseBranch: 'main',
      });
      expect(outcome.data.release).toMatchObject({ repository: null, tracked: true, note: null });
      expect(environmentsOf(outcome).map((environment) => [environment.key, environment.fix])).toEqual([
        ['staging', { state: 'no_fix', covered: 0, total: 0, completedBy: null }],
        ['production', { state: 'no_fix', covered: 0, total: 0, completedBy: null }],
      ]);
    });
  });

  test.concurrent(
    'a ticket a rule leaves untracked says which rule decided, and an override says it was set',
    async () => {
      await withDesk(async ({ h, context }) => {
        await h.configure();
        await h.db.insert(releaseTrackingRules).values({
          id: h.auth.ids.generate(),
          position: 1,
          outcome: 'untracked',
          labels: ['internal-tooling'],
          createdAt: h.clock.nowDate(),
          createdBy: 'test',
        });
        const ruled = await issueTicket(h, {
          title: 'Desk tooling bug',
          repo: RELEASE_REPO,
          number: 301,
          labels: ['internal-tooling'],
        });
        const plain = await issueTicket(h, { title: 'A product bug', repo: RELEASE_REPO, number: 302, labels: [] });
        await h.db.update(tickets).set({ releaseTracking: 'tracked' }).where(eq(tickets.id, ruled.id));

        const overridden = await context(ruled.key);
        await h.db.update(tickets).set({ releaseTracking: 'auto' }).where(eq(tickets.id, ruled.id));
        const decided = await context(ruled.key);
        const defaulted = await context(plain.key);

        expect(overridden.data.release).toMatchObject({
          releaseTracked: { tracked: true, by: 'override', rulePosition: null, ruleSummary: null },
        });
        expect(decided.data.release).toMatchObject({
          releaseTracked: { tracked: false, by: 'rule', rulePosition: 1, ruleSummary: expect.any(String) },
        });
        expect(defaulted.data.release).toMatchObject({
          releaseTracked: { tracked: true, by: 'default', rulePosition: null, ruleSummary: null },
        });
      });
    },
  );

  test.concurrent('a kiosk issue says the desk tracks no release environment for its repository', async () => {
    await withDesk(async ({ h, context }) => {
      await h.configure();
      const issue = await issueTicket(h, {
        title: 'Kiosk shows a blank screen after sleep',
        repo: KIOSK_REPO,
        number: 88,
        labels: ['production'],
      });

      const outcome = await context(`${KIOSK_REPO}#88`);

      expect(outcome.data).toMatchObject({
        key: issue.key,
        repository: KIOSK_REPO,
        issue: { number: 88, reference: `${KIOSK_REPO}#88` },
        release: {
          repository: KIOSK_REPO,
          tracked: false,
          note: `No enabled release environment names ${KIOSK_REPO}, so the desk does not track which version runs there or whether it runs the fix.`,
          environments: [],
        },
      });
    });
  });

  test.concurrent(
    'an unknown key, an unknown issue and a key of the wrong shape answer an error, not a throw',
    async () => {
      await withDesk(async ({ h, context }) => {
        await issueTicket(h, { title: 'Known issue', repo: RELEASE_REPO, number: 5, labels: [] });

        const unknownKey = await context('DESK-999999');
        const unknownIssue = await context(`${RELEASE_REPO}#6`);
        const otherRepository = await context(`${KIOSK_REPO}#5`);
        const dotted = await context('acme/..#5');
        const malformed = await context('not-a-key');

        for (const outcome of [unknownKey, unknownIssue, otherRepository, dotted]) {
          expect(outcome.isError).toBe(true);
          expect(outcome.data).toEqual({ error: 'ticket_not_found' });
        }
        expect(malformed.isError).toBe(true);
        expect(malformed.data).not.toHaveProperty('key');
      });
    },
  );

  test.concurrent(
    'an error ticket grouped under another reports the repository, labels and key of the canonical',
    async () => {
      await withDesk(async ({ h, context }) => {
        const canonical = await issueTicket(h, {
          title: 'Canonical error',
          repo: RELEASE_REPO,
          number: 42,
          labels: ['desk', 'hotfix', 'env:staging'],
          source: 'error',
        });
        const created = await createTicket(h.ticketDeps, {
          source: 'error',
          fields: { title: 'Grouped error', environments: ['dev'] },
          actor: SYSTEM_JOB_ACTOR,
        });
        if (created.status !== 'created') throw new Error('attached ticket');
        const attached = await attachTicket(h.ticketDeps, {
          ticketId: created.ticket.id,
          canonicalTicketId: canonical.id,
          reason: 'manual',
          actor: SYSTEM_JOB_ACTOR,
        });
        expect(attached.status).toBe('attached');
        await h.db
          .update(tickets)
          .set({ githubIssueNumber: 42, githubIssueUrl: `https://github.com/${RELEASE_REPO}/issues/42` })
          .where(eq(tickets.id, created.ticket.id));

        const grouped = await context(created.ticket.key);
        const byIssue = await context(`${RELEASE_REPO}#42`);

        expect(grouped.data).toMatchObject({
          key: created.ticket.key,
          source: 'error',
          repository: RELEASE_REPO,
          issue: { number: 42, reference: `${RELEASE_REPO}#42` },
          canonicalKey: canonical.key,
          seenIn: ['dev', 'staging'],
        });
        expect(byIssue.data).toMatchObject({ key: canonical.key, canonicalKey: null });
      });
    },
  );

  test.concurrent('without the fix_merged status the lifecycle is not tracked', async () => {
    await withDesk(async ({ h, context }) => {
      await h.configure();
      const issue = await issueTicket(h, { title: 'No lifecycle', repo: RELEASE_REPO, number: 9, labels: [] });
      await h.db
        .update(workflowStatuses)
        .set({ lifecycleRole: null })
        .where(eq(workflowStatuses.lifecycleRole, 'fix_merged'));

      const outcome = await context(issue.key);

      expect(environmentsOf(outcome).map((environment) => environment.fix)).toEqual([
        { state: 'not_tracked', covered: 0, total: 0, completedBy: null },
        { state: 'not_tracked', covered: 0, total: 0, completedBy: null },
        { state: 'not_tracked', covered: 0, total: 0, completedBy: null },
      ]);
    });
  });

  test.concurrent('the answer carries no evidence, summary, comment or other free text of the ticket', async () => {
    await withDesk(async ({ h, context }) => {
      await h.configure();
      const issue = await issueTicket(h, { title: 'Clean title', repo: RELEASE_REPO, number: 11, labels: ['bug'] });
      const phi = PHI_CORPUS.join(' ');
      await h.db
        .update(tickets)
        .set({
          summary: phi,
          suspectedRootCause: phi,
          reproduction: phi,
          expectedResult: phi,
          evidence: {
            excerpt: phi,
            errorCode: 'X',
            exceptionType: null,
            traceIds: ['9af92f3577b34da6a3ce929d0e0e4799'],
          },
        })
        .where(eq(tickets.id, issue.id));
      await addComment(h.ticketDeps, { key: issue.key, body: phi, kind: 'comment', actor: SYSTEM_JOB_ACTOR });

      const outcome = await context(issue.key);

      expect(outcome.isError).toBe(false);
      expect(corpusHits(outcome.text)).toEqual([]);
      expect(outcome.text).not.toContain('9af92f3577b34da6a3ce929d0e0e4799');
    });
  });

  test.concurrent('the tool is registered read-only with a strict input schema', async () => {
    await withDesk(async ({ tools }) => {
      const listed = (await tools()).find((entry) => entry.name === 'get_work_context');

      expect(listed?.annotations?.readOnlyHint).toBe(true);
    });
  });
});
