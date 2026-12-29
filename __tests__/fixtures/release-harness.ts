import { createHash } from 'node:crypto';
import type { DeskDb } from '@desk/database/schema.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import type { TicketFixSource } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type IngestDeps, ingestEvents, type TriageRequest } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  listReleaseEnvironments,
  type ReleaseEnvironmentInput,
  type ReleaseEnvironmentView,
} from '@desk/domain/release-environments.ts';
import {
  createTicketEvents,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { type FixDeps, type RecordFixesResult, recordFixes } from '@desk/domain/ticket-fixes.ts';
import { createTicket, moveTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import type { ReleaseVersionHttp, ReleaseVersionRead } from '@desk/resources/release-version-http.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { defaultProjectId } from '@tests/fixtures/projects.ts';
import {
  createTestDatabase,
  type ErrorSourceOptions,
  insertErrorSource,
  resolveAuthDeps,
  type TestDeps,
} from '@tests/foundation.ts';
import { and, asc, eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';

export const RELEASE_START = Temporal.Instant.from('2026-11-25T08:00:00Z');
export const RELEASE_REPO = 'acme/shop';
export const DEV_URL = 'https://dev.example.test/api/config';
export const STAGING_URL = 'https://staging.example.test/api/config';
export const PRODUCTION_URL = 'https://production.example.test/api/config';
export const POLL_MS = 60_000;

export function recordedOf(result: RecordFixesResult): Extract<RecordFixesResult, { status: 'recorded' }> {
  if (result.status !== 'recorded') throw new Error(`fixes were not recorded: ${result.status}`);
  return result;
}

export function shaOf(number: number): string {
  return number.toString(16).padStart(40, 'a');
}

export type FixSeed = {
  prNumber: number;
  source?: TicketFixSource;
  repo?: string;
  mergeSha?: string | null;
  backportOf?: number;
  excludedReason?: string;
};

export type TicketSeed = {
  status: string;
  fixes?: readonly FixSeed[];
  closedAtOffsetMs?: number;
};

export type SeededTicket = { id: string; key: string; fixIds: string[] };

export type FakeVersions = ReleaseVersionHttp & {
  answers: Map<string, ReleaseVersionRead>;
  reads: { url: string; field: string }[];
  set(url: string, answer: ReleaseVersionRead | string): void;
};

export function fakeVersions(): FakeVersions {
  const answers = new Map<string, ReleaseVersionRead>();
  const reads: { url: string; field: string }[] = [];
  return {
    answers,
    reads,
    set: (url, answer) => {
      answers.set(url, typeof answer === 'string' ? { kind: 'version', version: answer } : answer);
    },
    read: async ({ url, field }) => {
      reads.push({ url, field });
      return answers.get(url) ?? { kind: 'unreachable', code: 'network' };
    },
  };
}

export type ReleaseOptions = {
  log?: LogUtility;
  warnedEnvironments?: Set<string>;
};

export type IngestedOccurrence = { key: string; needsTriage: TriageRequest[] };

export type ReleaseHarness = {
  url: string;
  auth: TestDeps;
  db: DeskDb;
  clock: MutableClock;
  ticketDeps: TicketDeps;
  fixDeps: FixDeps;
  redact: RedactUtility;
  events: StatusChangedEvent[];
  environmentIds: Record<string, string>;
  addErrorSource(key: string, options?: ErrorSourceOptions): Promise<void>;
  occurrence(
    errorSourceKey: string,
    occurredAt: string,
    naturalKey: string,
    overrides?: Record<string, unknown>,
  ): Promise<string>;
  ingestOccurrence(
    errorSourceKey: string,
    occurredAt: string,
    naturalKey: string,
    overrides?: Record<string, unknown>,
  ): Promise<IngestedOccurrence>;
  configure(
    changes?: Record<string, Partial<ReleaseEnvironmentInput>>,
    extra?: readonly ReleaseEnvironmentInput[],
  ): Promise<ReleaseEnvironmentView[]>;
  ticket(seed: TicketSeed): Promise<SeededTicket>;
  adopt(key: string, seed: TicketSeed): Promise<SeededTicket>;
  statusOf(key: string): Promise<string>;
  commentsOf(key: string): Promise<string[]>;
  historyOf(key: string, field: string): Promise<{ from: unknown; to: unknown; actorKind: string; forced: boolean }[]>;
};

const URL_OF: Record<string, string> = { dev: DEV_URL, staging: STAGING_URL, production: PRODUCTION_URL };

export async function withRelease(
  run: (harness: ReleaseHarness) => Promise<void>,
  options: ReleaseOptions = {},
): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(auth.clock, RELEASE_START);
    const events: StatusChangedEvent[] = [];
    const bus = createTicketEvents({ onListenerError: () => undefined });
    bus.onStatusChanged((event) => {
      events.push(event);
    });
    const ticketDeps: TicketDeps = { db: auth.db, clock, ids: auth.ids, events: bus, access: SYSTEM_ACCESS };
    const fixDeps: FixDeps = { db: auth.db, clock, ids: auth.ids };
    const environmentIds: Record<string, string> = {};
    const ingestDeps: IngestDeps = {
      ...ticketDeps,
      sourceKinds: auth.sourceKinds,
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.warnedEnvironments === undefined ? {} : { warnedEnvironments: options.warnedEnvironments }),
    };

    const keyToId = async (key: string): Promise<string> => {
      const [row] = await auth.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
      if (row === undefined) throw new Error(`no ticket ${key}`);
      return row.id;
    };

    const prepare = async (key: string, id: string, seed: TicketSeed): Promise<SeededTicket> => {
      if (seed.status !== 'backlog') {
        const moved = await moveTicket(ticketDeps, {
          key,
          to: seed.status,
          force: true,
          comment: null,
          actor: SYSTEM_JOB_ACTOR,
        });
        if (moved.status !== 'moved' && moved.status !== 'unchanged') throw new Error(`ticket move: ${moved.status}`);
      }
      if (seed.closedAtOffsetMs !== undefined) {
        await auth.db
          .update(tickets)
          .set({ closedAt: auth.clock.toDate(clock.now().add({ milliseconds: seed.closedAtOffsetMs })) })
          .where(eq(tickets.id, id));
      }
      const fixIds: string[] = [];
      for (const fix of seed.fixes ?? []) {
        const recorded = await recordFixes(fixDeps, {
          ticketId: id,
          repo: fix.repo ?? RELEASE_REPO,
          fixes: [
            {
              prNumber: fix.prNumber,
              mergeSha: fix.mergeSha === undefined ? shaOf(fix.prNumber) : fix.mergeSha,
              mergedAt: clock.nowDate(),
              source: fix.source ?? 'close_commit',
              backportOfPr: fix.backportOf ?? null,
              ...(fix.excludedReason === undefined ? {} : { excludedReason: fix.excludedReason }),
            },
          ],
          actor: SYSTEM_JOB_ACTOR,
        });
        fixIds.push(...recordedOf(recorded).added.map((added) => added.id));
      }
      return { id, key, fixIds };
    };

    const ingestOne = async (
      errorSourceKey: string,
      occurredAt: string,
      naturalKey: string,
      overrides: Record<string, unknown> = {},
    ): Promise<IngestedOccurrence> => {
      const result = await ingestEvents(ingestDeps, {
        errorSourceKey,
        events: [
          erroredSpanEvent({
            occurredAt,
            naturalKey,
            rawDigest: createHash('sha256').update(naturalKey).digest('hex'),
            ...overrides,
          }),
        ],
      });
      if (result.status !== 'ok' || result.accepted !== 1)
        throw new Error(`occurrence was not stored: ${JSON.stringify(result)}`);
      const [row] = await auth.db.select({ key: tickets.key }).from(tickets).orderBy(asc(tickets.id)).limit(1);
      if (row === undefined) throw new Error('no ticket after ingest');
      return { key: row.key, needsTriage: result.needsTriage };
    };

    await run({
      url: database.url,
      auth,
      db: auth.db,
      clock,
      ticketDeps,
      fixDeps,
      redact: ingestDeps.redact,
      events,
      environmentIds,
      addErrorSource: async (key, options = {}) => {
        await insertErrorSource(auth, key, options);
      },
      occurrence: async (errorSourceKey, occurredAt, naturalKey, overrides) =>
        (await ingestOne(errorSourceKey, occurredAt, naturalKey, overrides)).key,
      ingestOccurrence: ingestOne,
      configure: async (changes = {}, extra = []) => {
        const listed = await listReleaseEnvironments(
          { db: auth.db, clock, access: SYSTEM_ACCESS },
          await defaultProjectId(auth.db),
        );
        const inputs = listed.map((view) => ({
          ...inputOf(view),
          versionUrl: URL_OF[view.key] ?? view.versionUrl,
          repo: view.repo || RELEASE_REPO,
          enabled: true,
          pollIntervalMs: POLL_MS,
          graceMs: 0,
          ...changes[view.key],
        }));
        const environments = [...inputs, ...extra];
        await holdRepos(
          auth.db,
          environments.map((environment) => environment.repo).filter((repo) => repo !== ''),
        );
        const result = await saveEnvironments(
          { db: auth.db, clock, ids: auth.ids, access: SYSTEM_ACCESS },
          environments,
        );
        if (result.status !== 'ok') throw new Error(`configure: ${result.status}`);
        for (const environment of result.environments) environmentIds[environment.key] = environment.id;
        return result.environments;
      },
      ticket: async (seed) => {
        const created = await createTicket(ticketDeps, {
          source: 'desk',
          fields: { title: 'Release lifecycle ticket' },
          actor: SYSTEM_JOB_ACTOR,
        });
        if (created.status !== 'created') throw new Error(`ticket: ${created.status}`);
        return prepare(created.ticket.key, created.ticket.id, seed);
      },
      adopt: async (key, seed) => prepare(key, await keyToId(key), seed),
      statusOf: async (key) => {
        const [row] = await auth.db
          .select({ key: workflowStatuses.key })
          .from(tickets)
          .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
          .where(eq(tickets.key, key));
        if (row === undefined) throw new Error(`no ticket ${key}`);
        return row.key;
      },
      commentsOf: async (key) => {
        const rows = await auth.db
          .select({ body: ticketComments.body })
          .from(ticketComments)
          .where(eq(ticketComments.ticketId, await keyToId(key)))
          .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
        return rows.map((row) => row.body);
      },
      historyOf: async (key, field) => {
        const rows = await auth.db
          .select({
            from: ticketHistory.fromValue,
            to: ticketHistory.toValue,
            actorKind: ticketHistory.actorKind,
            forced: ticketHistory.forced,
          })
          .from(ticketHistory)
          .where(and(eq(ticketHistory.ticketId, await keyToId(key)), eq(ticketHistory.field, field)))
          .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
        return rows;
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}
