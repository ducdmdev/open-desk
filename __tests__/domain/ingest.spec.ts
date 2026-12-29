import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { ErrorEventSchema, type IngestDeps, ingestEvents, sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type StatusChangedEvent, type TicketActor } from '@desk/domain/ticket-context.ts';
import { getTicket, moveTicket, updateFields } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { backendLogEvent, erroredSpanEvent, frontendOtlpEvent, PHI_STRINGS } from '@tests/fixtures/error-events.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertErrorSource, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Harness = { deps: IngestDeps; events: StatusChangedEvent[]; admin: TicketActor };

async function withIngest(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const events: StatusChangedEvent[] = [];
    const ticketEvents = createTicketEvents({ onListenerError: () => undefined });
    ticketEvents.onStatusChanged((event) => {
      events.push(event);
    });
    const deps: IngestDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      sourceKinds: auth.sourceKinds,
      events: ticketEvents,
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
    };
    await insertErrorSource(auth, 'dev');
    await insertErrorSource(auth, 'staging');
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    await run({ deps, events, admin: { kind: 'user', userId: adminId, via: 'api', canForce: true } });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function ignoreE2e(deps: IngestDeps): Promise<void> {
  await deps.db.insert(ignoreRules).values({
    id: deps.ids.generate(),
    field: 'environment',
    pattern: 'e2e',
    reason: 'test traffic',
    createdAt: deps.clock.nowDate(),
    createdBy: 'test',
  });
}

function okResult(result: Awaited<ReturnType<typeof ingestEvents>>) {
  if (result.status !== 'ok') throw new Error(`ingest returned ${result.status}`);
  return result;
}

async function onlyTicket(deps: IngestDeps) {
  const rows = await deps.db.select().from(tickets);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (row === undefined) throw new Error('no ticket');
  const detail = await getTicket(deps, row.key);
  if (detail === null) throw new Error('ticket vanished');
  return detail;
}

describe('ingestEvents', () => {
  test.concurrent(
    'a new fingerprint creates a backlog ticket with a system title and asks for a triage run',
    async () => {
      await withIngest(async ({ deps }) => {
        const result = okResult(await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent()] }));

        const ticket = await onlyTicket(deps);
        const [fingerprint] = await deps.db.select().from(fingerprints);
        expect(result).toMatchObject({ accepted: 1, duplicates: 0, ignored: 0, rejected: [] });
        expect(result.needsTriage).toEqual([{ fingerprintId: fingerprint?.id, ticketKey: ticket.key, trigger: 'new' }]);
        expect(ticket).toMatchObject({
          title: 'flow.realtime-get: REALTIME-GET_READ_FAILED',
          status: { key: 'backlog' },
          environments: ['dev'],
          fingerprintId: fingerprint?.id,
          evidence: {
            errorCode: 'REALTIME-GET_READ_FAILED',
            exceptionType: 'TraceError',
            traceIds: ['6bf92f3577b34da6a3ce929d0e0e4738'],
          },
          occurrences: { count: 1 },
        });
        expect(ticket.history.map((entry) => [entry.field, entry.actor.kind, entry.via])).toEqual([
          ['created', 'system', 'job'],
        ]);
        expect(fingerprint).toMatchObject({ count: 1, environments: ['dev'], muted: false });
      });
    },
  );

  test.concurrent('a new ticket takes the project of its error source, whatever its service is', async () => {
    await withIngest(async ({ deps }) => {
      const filed = async () =>
        (
          await deps.db
            .select({
              parts: fingerprints.keyParts,
              project: projects.key,
              owner: fingerprints.projectId,
              id: projects.id,
            })
            .from(tickets)
            .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
            .innerJoin(projects, eq(projects.id, tickets.projectId))
        )
          .map((row) => ({ service: row.parts.service, project: row.project, sameOwner: row.owner === row.id }))
          .sort((left, right) => left.project.localeCompare(right.project));
      await insertProjects(deps);
      await insertErrorSource(deps, 'kiosk-source', { project: 'KIOSK' });

      okResult(await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent({ service: 'kiosk' })] }));
      okResult(await ingestEvents(deps, { errorSourceKey: 'kiosk-source', events: [backendLogEvent()] }));

      expect(await filed()).toEqual([
        { service: 'kiosk', project: 'DESK', sameOwner: true },
        { service: 'shop-backend', project: 'KIOSK', sameOwner: true },
      ]);
    });
  });

  test.concurrent(
    'a recurrence never moves the ticket to another project, so a person who chose one keeps it',
    async () => {
      await withIngest(async ({ deps, admin }) => {
        await insertProjects(deps);
        okResult(await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent({ service: 'kiosk' })] }));
        const ticket = await onlyTicket(deps);
        await updateFields(deps, { key: ticket.key, patch: { project: 'SHOP' }, actor: admin });

        const recurrence = okResult(
          await ingestEvents(deps, {
            errorSourceKey: 'staging',
            events: [erroredSpanEvent({ service: 'kiosk', naturalKey: 'traces|second-sighting' })],
          }),
        );

        const [row] = await deps.db
          .select({ project: projects.key, environments: tickets.environments })
          .from(tickets)
          .innerJoin(projects, eq(projects.id, tickets.projectId));
        expect(recurrence).toMatchObject({ accepted: 1, duplicates: 0 });
        expect(row).toEqual({ project: 'SHOP', environments: ['dev', 'staging'] });
      });
    },
  );

  test.concurrent('a failure kind splits fingerprints and is stored with the setup step on the event row', async () => {
    await withIngest(async ({ deps }) => {
      const failure = (n: number, overrides: Record<string, unknown>) =>
        frontendOtlpEvent({
          naturalKey: `logs|stream-frontend|2026-11-13T08:0${n}:00.000Z|${n}`,
          occurredAt: `2026-11-13T08:0${n}:00.000Z`,
          ...overrides,
        });
      okResult(
        await ingestEvents(deps, {
          errorSourceKey: 'dev',
          events: [
            failure(1, { failureKind: 'timeout', setupStep: 'credentials' }),
            failure(2, { failureKind: 'unauthenticated' }),
            failure(3, { failureKind: 'timeout' }),
            failure(4, {}),
          ],
        }),
      );

      const counts = (await deps.db.select({ count: fingerprints.count }).from(fingerprints)).map((row) => row.count);
      const rows = await deps.db
        .select({ failureKind: errorEvents.failureKind, setupStep: errorEvents.setupStep })
        .from(errorEvents)
        .orderBy(errorEvents.occurredAt);
      expect({ tickets: (await deps.db.select().from(tickets)).length, counts: counts.sort() }).toEqual({
        tickets: 3,
        counts: [1, 1, 2],
      });
      expect(rows).toEqual([
        { failureKind: 'timeout', setupStep: 'credentials' },
        { failureKind: 'unauthenticated', setupStep: null },
        { failureKind: 'timeout', setupStep: null },
        { failureKind: null, setupStep: null },
      ]);
    });
  });

  test.concurrent('the same natural key twice is a duplicate, within one batch and across calls', async () => {
    await withIngest(async ({ deps }) => {
      const first = okResult(
        await ingestEvents(deps, { errorSourceKey: 'dev', events: [backendLogEvent(), backendLogEvent()] }),
      );
      const second = okResult(await ingestEvents(deps, { errorSourceKey: 'dev', events: [backendLogEvent()] }));

      const [fingerprint] = await deps.db.select().from(fingerprints);
      expect({ first: first.results, second: second.results, needs: second.needsTriage }).toEqual({
        first: [
          { index: 0, status: 'accepted' },
          { index: 1, status: 'duplicate' },
        ],
        second: [{ index: 0, status: 'duplicate' }],
        needs: [],
      });
      expect(fingerprint?.count).toBe(1);
      expect(await deps.db.select().from(errorEvents)).toHaveLength(1);
    });
  });

  test.concurrent('one fingerprint from two error sources is one ticket with both environments', async () => {
    await withIngest(async ({ deps }) => {
      await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent()] });
      const fromStaging = okResult(
        await ingestEvents(deps, {
          errorSourceKey: 'staging',
          events: [
            erroredSpanEvent({
              naturalKey: '7bf92f3577b34da6a3ce929d0e0e4739|20f067aa0ba902b9',
              traceId: '7bf92f3577b34da6a3ce929d0e0e4739',
              occurredAt: '2026-11-13T09:00:00.000Z',
            }),
          ],
        }),
      );

      const ticket = await onlyTicket(deps);
      const [fingerprint] = await deps.db.select().from(fingerprints);
      expect(fromStaging.needsTriage).toEqual([]);
      expect(ticket.environments).toEqual(['dev', 'staging']);
      expect(ticket.comments.map((comment) => [comment.author.kind, comment.body])).toEqual([
        ['system', 'Seen in staging for the first time, from staging.'],
      ]);
      expect(fingerprint).toMatchObject({
        count: 2,
        environments: ['dev', 'staging'],
        sampleTraceIds: ['6bf92f3577b34da6a3ce929d0e0e4738', '7bf92f3577b34da6a3ce929d0e0e4739'],
      });
    });
  });

  test.concurrent('a source named after a secret is quoted without it', async () => {
    await withIngest(async ({ deps, admin }) => {
      await deps.db
        .update(errorSources)
        .set({ displayName: 'staging ghp_abcdefghijklmnopqrstuvwxyz0123456789' })
        .where(eq(errorSources.key, 'staging'));
      await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent()] });

      await ingestEvents(deps, {
        errorSourceKey: 'staging',
        events: [
          erroredSpanEvent({
            naturalKey: '7bf92f3577b34da6a3ce929d0e0e4739|20f067aa0ba902b9',
            traceId: '7bf92f3577b34da6a3ce929d0e0e4739',
            occurredAt: '2026-11-13T09:00:00.000Z',
          }),
        ],
      });

      const ticket = await onlyTicket(deps);
      expect(ticket.comments.map((comment) => comment.body)).toEqual([
        'Seen in staging for the first time, from staging <secret>.',
      ]);
      await moveTicket(deps, { key: ticket.key, to: 'closed', force: false, comment: null, actor: admin });
      const after = deps.clock.now().add({ minutes: 5 }).toString();
      await ingestEvents(deps, {
        errorSourceKey: 'staging',
        events: [erroredSpanEvent({ naturalKey: 'back|1', occurredAt: after })],
      });

      const back = await onlyTicket(deps);
      expect(back.labels).toEqual(['regression']);
      expect(back.comments.filter((comment) => comment.body.includes('ghp_'))).toEqual([]);
    });
  });

  test.concurrent('a named error source records its environment name, not its query tag', async () => {
    await withIngest(async ({ deps }) => {
      await insertErrorSource(deps, 'stage', { environmentTag: 'development', environment: 'staging' });
      await ignoreE2e(deps);

      const result = okResult(
        await ingestEvents(deps, {
          errorSourceKey: 'stage',
          events: [
            erroredSpanEvent({ environment: 'development' }),
            backendLogEvent({ environment: null }),
            backendLogEvent({ naturalKey: 'logs|stream-backend|qa|1', environment: 'qa' }),
            backendLogEvent({ naturalKey: 'logs|stream-backend|e2e|1', environment: 'e2e' }),
          ],
        }),
      );

      expect(result).toMatchObject({ accepted: 3, ignored: 1 });
      const stored = await deps.db.select({ environment: errorEvents.environment }).from(errorEvents);
      expect(stored.map((row) => row.environment).sort()).toEqual(['qa', 'staging', 'staging']);
      const rows = await deps.db.select({ environments: fingerprints.environments }).from(fingerprints);
      expect(rows.map((row) => row.environments)).toEqual([['staging'], ['staging']]);
      const ticketRows = await deps.db.select({ environments: tickets.environments }).from(tickets);
      expect(ticketRows.map((row) => row.environments)).toEqual([['staging'], ['staging']]);
    });
  });

  test.concurrent('an environment rule and a message rule suppress events before fingerprinting', async () => {
    await withIngest(async ({ deps }) => {
      await ignoreE2e(deps);
      await deps.db.insert(ignoreRules).values({
        id: deps.ids.generate(),
        field: 'message',
        pattern: '*KV read failed*',
        reason: 'known noise',
        createdAt: deps.clock.nowDate(),
        createdBy: 'test',
      });

      const result = okResult(
        await ingestEvents(deps, {
          errorSourceKey: 'dev',
          events: [backendLogEvent({ environment: 'e2e' }), erroredSpanEvent()],
        }),
      );

      expect(result).toMatchObject({ accepted: 0, ignored: 2, needsTriage: [] });
      expect(await deps.db.select().from(errorEvents)).toEqual([]);
      expect(await deps.db.select().from(fingerprints)).toEqual([]);
      expect(await deps.db.select().from(tickets)).toEqual([]);
    });
  });

  test.concurrent('a muted fingerprint keeps counting but never gets a ticket', async () => {
    await withIngest(async ({ deps }) => {
      const sanitized = sanitizeErrorEvent(deps.redact.forProfile('healthcare-de'), erroredSpanEvent());
      if (sanitized.status !== 'ok') throw new Error('fixture did not sanitize');
      const parts = deps.fingerprint.keyParts(sanitized.event);
      const now = deps.clock.nowDate();
      await deps.db.insert(fingerprints).values({
        id: deps.ids.generate(),
        projectId: await defaultProjectId(deps.db),
        hash: deps.fingerprint.hash(parts),
        keyParts: parts,
        firstSeenAt: now,
        lastSeenAt: now,
        count: 4,
        muted: true,
        createdAt: now,
        createdBy: 'test',
      });

      const result = okResult(await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent()] }));

      const [fingerprint] = await deps.db.select().from(fingerprints);
      expect(result).toMatchObject({ accepted: 1, needsTriage: [] });
      expect(fingerprint?.count).toBe(5);
      expect(await deps.db.select().from(tickets)).toEqual([]);
    });
  });

  test.concurrent('a recurrence after the ticket was closed reopens it to backlog and flags a regression', async () => {
    await withIngest(async ({ deps, events, admin }) => {
      await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent()] });
      const created = await onlyTicket(deps);
      const closed = await moveTicket(deps, {
        key: created.key,
        to: 'closed',
        force: false,
        comment: null,
        actor: admin,
      });
      expect(closed.status).toBe('moved');
      const after = deps.clock.now().add({ minutes: 5 }).toString();

      const result = okResult(
        await ingestEvents(deps, {
          errorSourceKey: 'staging',
          events: [erroredSpanEvent({ naturalKey: 'regression|1', occurredAt: after })],
        }),
      );

      const ticket = await onlyTicket(deps);
      expect(result.needsTriage).toEqual([
        { fingerprintId: created.fingerprintId, ticketKey: created.key, trigger: 'regression' },
      ]);
      expect(ticket).toMatchObject({
        status: { key: 'backlog' },
        labels: ['regression'],
        environments: ['dev', 'staging'],
        closedAt: null,
      });
      expect(ticket.regressedAt).not.toBeNull();
      expect(ticket.history.map((entry) => [entry.field, entry.actor.kind])).toEqual([
        ['created', 'system'],
        ['status', 'user'],
        ['status', 'system'],
        ['comment', 'system'],
        ['environments', 'system'],
        ['labels', 'system'],
        ['regressed_at', 'system'],
      ]);
      expect(ticket.comments.at(-1)?.body).toMatch(/^The error came back in staging, from staging\.$/);
      expect(events.map((event) => [event.from.key, event.to.key, event.actor.kind])).toEqual([
        ['backlog', 'closed', 'user'],
        ['closed', 'backlog', 'system'],
      ]);
    });
  });

  test.concurrent(
    'ingest is a desk-only write: a new ticket, a second environment and a regression leave no publication and no action for GitHub',
    async () => {
      await withIngest(async ({ deps, admin }) => {
        await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent()] });
        const created = await onlyTicket(deps);
        await ingestEvents(deps, {
          errorSourceKey: 'staging',
          events: [erroredSpanEvent({ naturalKey: 'second-environment|1' })],
        });
        await moveTicket(deps, { key: created.key, to: 'closed', force: false, comment: null, actor: admin });
        const after = deps.clock.now().add({ minutes: 5 }).toString();
        await ingestEvents(deps, {
          errorSourceKey: 'dev',
          events: [erroredSpanEvent({ naturalKey: 'regression|2', occurredAt: after })],
        });

        const ticket = await onlyTicket(deps);
        expect(ticket.status.key).toBe('backlog');
        expect(ticket.comments.map((comment) => comment.body.split(' ').slice(0, 3).join(' '))).toEqual([
          'Seen in staging',
          'The error came',
        ]);
        expect(await deps.db.select().from(issuePublications)).toEqual([]);
      });
    },
  );

  test.concurrent('a late event that happened before the close does not reopen the ticket', async () => {
    await withIngest(async ({ deps, admin }) => {
      await ingestEvents(deps, { errorSourceKey: 'dev', events: [erroredSpanEvent()] });
      const created = await onlyTicket(deps);
      await moveTicket(deps, { key: created.key, to: 'closed', force: false, comment: null, actor: admin });
      const before = deps.clock.now().subtract({ hours: 1 }).toString();

      const result = okResult(
        await ingestEvents(deps, {
          errorSourceKey: 'dev',
          events: [erroredSpanEvent({ naturalKey: 'late|1', occurredAt: before })],
        }),
      );

      const ticket = await onlyTicket(deps);
      expect(result).toMatchObject({ accepted: 1, needsTriage: [] });
      expect(ticket).toMatchObject({ status: { key: 'closed' }, labels: [], regressedAt: null });
    });
  });

  test.concurrent('invalid items are rejected with their index while the rest of the batch lands', async () => {
    await withIngest(async ({ deps }) => {
      const result = okResult(
        await ingestEvents(deps, {
          errorSourceKey: 'dev',
          events: [backendLogEvent(), { service: 42, message: 'Erika Mustermann' }, erroredSpanEvent()],
        }),
      );

      expect(result).toMatchObject({ accepted: 2, duplicates: 0 });
      expect(result.rejected).toHaveLength(1);
      expect(result.rejected[0]).toMatchObject({ index: 1, reason: 'invalid_event' });
      expect(JSON.stringify(result.rejected)).not.toContain('Erika');
    });
  });

  test.concurrent('an event Postgres refuses is rejected, not counted as a temporary failure', async () => {
    await withIngest(async ({ deps }) => {
      const lines: string[] = [];
      const record = (message: string, fields?: Record<string, unknown>) => {
        lines.push(`${message} ${JSON.stringify(fields)}`);
      };
      const logged: IngestDeps = { ...deps, log: { info: record, warn: record, error: record } };

      const result = okResult(
        await ingestEvents(logged, {
          errorSourceKey: 'dev',
          events: [
            erroredSpanEvent({ occurredAt: '0000-01-01T00:00:00Z', message: 'Erika Mustermann' }),
            backendLogEvent(),
          ],
        }),
      );

      expect(result).toMatchObject({ accepted: 1, failed: 0 });
      expect(result.rejected).toEqual([
        { index: 0, reason: 'unstorable_event', issues: [{ path: ['event'], code: 'cannot_be_stored' }] },
      ]);
      expect(await deps.db.select().from(errorEvents)).toHaveLength(1);
      expect(lines).toEqual([expect.stringMatching(/never be stored .*"errorSourceKey":"dev","index":0,"code":"22/)]);
      expect(lines.join()).not.toContain('Erika');
    });
  });

  test.concurrent('a failing event does not lose the triage request of an event already committed', async () => {
    await withIngest(async ({ deps }) => {
      const failing: IngestDeps = {
        ...deps,
        fingerprint: {
          ...deps.fingerprint,
          keyParts: (input) => {
            if (input.message.includes('boom')) throw new TypeError('fingerprint failed');
            return deps.fingerprint.keyParts(input);
          },
        },
      };

      const result = okResult(
        await ingestEvents(failing, {
          errorSourceKey: 'dev',
          events: [erroredSpanEvent(), backendLogEvent({ message: 'boom' })],
        }),
      );

      expect(result).toMatchObject({
        accepted: 1,
        failed: 1,
        results: [
          { index: 0, status: 'accepted' },
          { index: 1, status: 'failed' },
        ],
      });
      expect(result.needsTriage.map((request) => request.trigger)).toEqual(['new']);
      expect(await deps.db.select().from(errorEvents)).toHaveLength(1);
    });
  });

  test.concurrent('an unknown error source is refused', async () => {
    await withIngest(async ({ deps }) => {
      expect(await ingestEvents(deps, { errorSourceKey: 'nope', events: [backendLogEvent()] })).toEqual({
        status: 'error_source_not_found',
      });
    });
  });

  test.concurrent('no raw PHI from message, exception.cause or stack trace reaches any stored row', async () => {
    await withIngest(async ({ deps }) => {
      const result = okResult(
        await ingestEvents(deps, {
          errorSourceKey: 'dev',
          events: [backendLogEvent(), frontendOtlpEvent(), erroredSpanEvent()],
        }),
      );

      const stored = JSON.stringify({
        events: await deps.db.select().from(errorEvents),
        fingerprints: await deps.db.select().from(fingerprints),
        tickets: await deps.db.select().from(tickets),
        comments: await deps.db.select().from(ticketComments),
        history: await deps.db.select().from(ticketHistory),
      });
      const [frontend] = await deps.db.select().from(errorEvents).where(eq(errorEvents.service, 'shop-frontend'));
      expect(result.accepted).toBe(3);
      expect(PHI_STRINGS.filter((value) => stored.includes(value))).toEqual([]);
      expect(frontend).toMatchObject({
        operation: 'shop.orders.list',
        exceptionType: 'Error',
        frames: [
          {
            file: 'apps/frontend/app/resources/shop-api/_internal/service-call.ts',
            line: 78,
            function: 'buildErr',
          },
        ],
      });
      expect(frontend?.messageRedacted).toBe(
        'servicecall shop.orders.list failed: build | servicecall shop.orders.list failed: ' +
          'build for <email> | cause: invalid_type at patient.lastName; invalid_format at patient.birthDate; ' +
          'invalid_type at contacts.<key>',
      );
    });
  });
});

async function withSanitizer(run: (deps: Pick<IngestDeps, 'redact' | 'fingerprint'>) => void): Promise<void> {
  const scope = createScope({});
  try {
    run({ redact: await scope.resolve(redactUtility), fingerprint: await scope.resolve(fingerprintUtility) });
  } finally {
    void scope.dispose();
  }
}

function sanitized(deps: Pick<IngestDeps, 'redact'>, raw: unknown) {
  const result = sanitizeErrorEvent(deps.redact.forProfile('healthcare-de'), raw);
  if (result.status !== 'ok') throw new Error(`fixture did not sanitize: ${JSON.stringify(result.issues)}`);
  return result.event;
}

describe('sanitizeErrorEvent', () => {
  test.concurrent('is idempotent and its output is a valid wire event, so a collector can send it', async () => {
    await withSanitizer((deps) => {
      const once = sanitized(deps, frontendOtlpEvent());

      expect({ reparsed: ErrorEventSchema.safeParse(once).success, twice: sanitized(deps, once) }).toEqual({
        reparsed: true,
        twice: once,
      });
    });
  });

  test.concurrent('personal data in metadata fields never survives', async () => {
    await withSanitizer((deps) => {
      const event = sanitized(
        deps,
        erroredSpanEvent({
          service: 'A123456789',
          serviceVersion: 'B987654321',
          environment: 'erika@web.de',
          level: '12.04.1980',
          errorCode: 'A123456789',
          exceptionType: 'Erika Mustermann',
          failureKind: 'Erika Mustermann',
          setupStep: '12.04.1980',
          exceptionCause: JSON.stringify({ code: 'A123456789' }),
        }),
      );

      expect(event).toMatchObject({
        service: 'unknown',
        serviceVersion: null,
        environment: null,
        level: null,
        errorCode: null,
        exceptionType: null,
        failureKind: null,
        setupStep: null,
      });
      expect(JSON.stringify(event)).not.toMatch(/A123456789|B987654321|erika|12\.04\.1980|Mustermann/);
      expect(
        sanitizeErrorEvent(deps.redact.forProfile('healthcare-de'), erroredSpanEvent({ service: 'erika@web.de' }))
          .status,
      ).toBe('invalid');
    });
  });

  test.concurrent('an event at midnight and one an hour later share a fingerprint', async () => {
    await withSanitizer((deps) => {
      const hashAt = (time: string) =>
        deps.fingerprint.hash(
          deps.fingerprint.keyParts(sanitized(deps, erroredSpanEvent({ message: `lock expired at ${time}` }))),
        );

      expect(hashAt('2026-11-13T00:00:00.000Z')).toBe(hashAt('2026-11-13T01:00:00.000Z'));
    });
  });
});
