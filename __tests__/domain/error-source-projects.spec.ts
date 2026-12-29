import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { attachTicket } from '@desk/domain/canonical-tickets.ts';
import { deleteErrorSource, retiredSourceKeys } from '@desk/domain/error-sources.ts';
import {
  getErrorDetail,
  getEvidence,
  listOccurrences,
  resolveErrorRef,
  searchErrors,
  ticketKeyForRef,
} from '@desk/domain/errors.ts';
import { type IngestDeps, ingestEvents } from '@desk/domain/ingest.ts';
import { recordFeedback, relevantLessons, upsertLesson } from '@desk/domain/lessons.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { removeProject } from '@desk/domain/projects.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { updateFields } from '@desk/domain/tickets.ts';
import { applyTraceCorrelation } from '@desk/domain/trace-correlation.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { backendLogEvent, type ErrorEventFixture } from '@tests/fixtures/error-events.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { clockAt, createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Harness = {
  deps: IngestDeps & { redact: Awaited<ReturnType<typeof redactUtility.factory>> };
  send(errorSourceKey: string, events?: readonly ErrorEventFixture[]): ReturnType<typeof ingestEvents>;
  filed(): Promise<{ key: string; project: string; count: number; environments: string[]; hash: string }[]>;
  ticketId(key: string): Promise<string>;
  projectId(key: string): Promise<string>;
};

async function withTwoProjects(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const resolved = await resolveAuthDeps(scope);
    const auth = { ...resolved, clock: clockAt(resolved.clock, resolved.clock.parseIso('2026-11-13T10:00:00Z')) };
    const deps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      sourceKinds: auth.sourceKinds,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
    };
    await insertProjects(auth);
    await insertErrorSource(auth, 'shop-dev', { project: 'SHOP', environmentTag: 'development', environment: 'dev' });
    await insertErrorSource(auth, 'shop-production', { project: 'SHOP', environmentTag: 'production' });
    await insertErrorSource(auth, 'kiosk-dev', { project: 'KIOSK', environmentTag: 'development', environment: 'dev' });
    await run({
      deps: { ...deps, access: SYSTEM_ACCESS },
      send: (errorSourceKey, events = [backendLogEvent()]) => ingestEvents(deps, { errorSourceKey, events }),
      filed: async () =>
        auth.db
          .select({
            key: tickets.key,
            project: projects.key,
            count: fingerprints.count,
            environments: fingerprints.environments,
            hash: fingerprints.hash,
          })
          .from(tickets)
          .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
          .innerJoin(projects, eq(projects.id, tickets.projectId))
          .orderBy(asc(tickets.key)),
      ticketId: async (key) => {
        const [row] = await auth.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
        if (row === undefined) throw new Error(`no ticket ${key}`);
        return row.id;
      },
      projectId: async (key) => {
        const [row] = await auth.db.select({ id: projects.id }).from(projects).where(eq(projects.key, key));
        if (row === undefined) throw new Error(`no project ${key}`);
        return row.id;
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function sameErrorEverywhere(h: Harness): Promise<string> {
  await h.send('shop-dev');
  await h.send('shop-production');
  await h.send('kiosk-dev');
  const [first] = await h.filed();
  if (first === undefined) throw new Error('no ticket');
  return `ed-${first.hash.slice(0, 16)}`;
}

describe('one error in two projects', () => {
  test.concurrent('dev and production of one project share a ticket, another project gets its own', async () => {
    await withTwoProjects(async (h) => {
      await sameErrorEverywhere(h);

      const filed = await h.filed();

      expect(
        filed.map(({ hash: _hash, environments, ...rest }) => ({ ...rest, environments: environments.sort() })),
      ).toEqual([
        { key: 'KIOSK-1', project: 'KIOSK', count: 1, environments: ['dev'] },
        { key: 'SHOP-1', project: 'SHOP', count: 2, environments: ['dev', 'production'] },
      ]);
      expect(new Set(filed.map((ticket) => ticket.hash)).size).toBe(1);
    });
  });

  test.concurrent('a short ref that names both tickets answers ambiguous with both keys in every lookup', async () => {
    await withTwoProjects(async (h) => {
      const ref = await sameErrorEverywhere(h);
      const ambiguous = { kind: 'ambiguous', keys: expect.arrayContaining(['SHOP-1', 'KIOSK-1']) };

      expect(await resolveErrorRef(h.deps, ref)).toEqual(ambiguous);
      expect(await ticketKeyForRef(h.deps, ref)).toEqual(ambiguous);
      expect(await getErrorDetail(h.deps, ref)).toEqual(ambiguous);
      expect(await listOccurrences(h.deps, { ref, limit: 10 })).toEqual(ambiguous);
      expect(await getEvidence(h.deps, ref)).toEqual(ambiguous);
      expect(await recordFeedback(h.deps, { key: ref, verdict: 'correct', note: null, actorUserId: 'u1' })).toEqual({
        status: 'ambiguous',
        keys: expect.arrayContaining(['SHOP-1', 'KIOSK-1']),
      });
      expect((await searchErrors(h.deps, { state: 'all', text: ref, limit: 10 })).map((row) => row.key).sort()).toEqual(
        ['KIOSK-1', 'SHOP-1'],
      );
    });
  });

  test.concurrent('by ticket key each lookup stays inside its own project', async () => {
    await withTwoProjects(async (h) => {
      await sameErrorEverywhere(h);

      const shop = await listOccurrences(h.deps, { ref: 'SHOP-1', limit: 10 });
      const kiosk = await listOccurrences(h.deps, { ref: 'KIOSK-1', limit: 10 });

      expect(await getErrorDetail(h.deps, 'SHOP-1')).toMatchObject({ kind: 'found', value: { count: 2 } });
      expect(await getErrorDetail(h.deps, 'KIOSK-1')).toMatchObject({ kind: 'found', value: { count: 1 } });
      const sourcesOf = (found: typeof shop) =>
        found.kind === 'found' ? found.value.occurrences.map((occurrence) => occurrence.errorSourceKey).sort() : [];
      expect(sourcesOf(shop)).toEqual(['shop-dev', 'shop-production']);
      expect(sourcesOf(kiosk)).toEqual(['kiosk-dev']);
    });
  });

  test.concurrent('a lesson of one project is not shown for an error of another', async () => {
    await withTwoProjects(async (h) => {
      await sameErrorEverywhere(h);
      await upsertLesson(h.deps, {
        ticketId: await h.ticketId('SHOP-1'),
        closedAt: h.deps.clock.nowDate(),
        triageRunId: null,
        prediction: {
          fingerprintRef: 'ed-bbbbbbbbbbbbbbbb',
          service: 'shop-backend',
          operation: 'stock.get',
          errorCode: 'STOCK_NOT_FOUND',
          exceptionType: null,
          component: null,
          framePaths: [],
          predictedArea: 'stock',
          predictedSeverity: 'S2',
          predictedConfidence: 'high',
        },
        fix: null,
      });
      const query = { errorCode: 'STOCK_NOT_FOUND', operation: 'stock.get', productArea: 'stock', paths: [] };

      const inShop = await relevantLessons(h.deps.db, SYSTEM_ACCESS, {
        ...query,
        projectId: await h.projectId('SHOP'),
      });
      const inKiosk = await relevantLessons(h.deps.db, SYSTEM_ACCESS, {
        ...query,
        projectId: await h.projectId('KIOSK'),
      });

      expect(inShop.map((lesson) => lesson.ticketKey)).toEqual(['SHOP-1']);
      expect(inKiosk).toEqual([]);
    });
  });

  test.concurrent(
    'an ignore rule of one project leaves the other alone, one without a project applies to all',
    async () => {
      await withTwoProjects(async (h) => {
        const rule = (field: 'environment' | 'service', pattern: string, projectId: string | null) =>
          h.deps.db.insert(ignoreRules).values({
            id: h.deps.ids.generate(),
            projectId,
            field,
            pattern,
            reason: 'test traffic',
            createdAt: h.deps.clock.nowDate(),
            createdBy: 'test',
          });
        await rule('environment', 'dev', await h.projectId('KIOSK'));

        const scoped = [await h.send('shop-dev'), await h.send('kiosk-dev')];
        await rule('service', 'shop-backend', null);
        const everywhere = [
          await h.send('shop-production'),
          await h.send('kiosk-dev', [backendLogEvent({ naturalKey: 'logs|again' })]),
        ];

        expect(scoped).toMatchObject([
          { status: 'ok', accepted: 1, ignored: 0 },
          { status: 'ok', accepted: 0, ignored: 1 },
        ]);
        expect(everywhere).toMatchObject([
          { status: 'ok', accepted: 0, ignored: 1 },
          { status: 'ok', accepted: 0, ignored: 1 },
        ]);
      });
    },
  );
});

describe('grouping of tickets stays inside a project', () => {
  async function correlateAll(h: Harness): Promise<string[]> {
    const filed = await h.filed();
    const attached: string[] = [];
    for (const ticket of filed) {
      const result = await applyTraceCorrelation(h.deps, await h.ticketId(ticket.key));
      if (result.attachedTo !== null || result.absorbed.length > 0) attached.push(ticket.key);
    }
    return attached;
  }

  test.concurrent('trace correlation joins the tickets of one project that share trace ids', async () => {
    await withTwoProjects(async (h) => {
      const ids = traceIds('a', 4);
      await h.send('shop-dev', [...logCaptures(ids), ...spanCaptures(ids)]);

      expect(await correlateAll(h)).not.toEqual([]);
    });
  });

  test.concurrent('trace correlation does not join a ticket that was moved to another project', async () => {
    await withTwoProjects(async (h) => {
      const ids = traceIds('a', 4);
      await h.send('shop-dev', [...logCaptures(ids), ...spanCaptures(ids)]);

      await updateFields(h.deps, { key: 'SHOP-1', patch: { project: 'KIOSK' }, actor: SYSTEM_JOB_ACTOR });

      expect(await correlateAll(h)).toEqual([]);
    });
  });

  test.concurrent(
    'trace correlation does not join the tickets of a source before and after it changed its project',
    async () => {
      await withTwoProjects(async (h) => {
        const ids = traceIds('a', 4);
        await h.send('shop-dev', logCaptures(ids));
        await h.deps.db
          .update(errorSources)
          .set({ projectId: await h.projectId('KIOSK') })
          .where(eq(errorSources.key, 'shop-dev'));
        await h.send('shop-dev', spanCaptures(ids));

        expect((await h.filed()).map((ticket) => ticket.project)).toEqual(['KIOSK', 'SHOP']);
        expect(await correlateAll(h)).toEqual([]);
      });
    },
  );

  test.concurrent('a duplicate is refused across projects and allowed inside one', async () => {
    await withTwoProjects(async (h) => {
      await sameErrorEverywhere(h);
      await h.send('shop-dev', [backendLogEvent({ naturalKey: 'logs|other', operation: 'stock.list' })]);

      const attach = async (key: string, under: string) =>
        attachTicket(h.deps, {
          ticketId: await h.ticketId(key),
          canonicalTicketId: await h.ticketId(under),
          reason: 'same failure',
          actor: SYSTEM_JOB_ACTOR,
        });

      expect(await attach('KIOSK-1', 'SHOP-1')).toEqual({ status: 'different_project' });
      expect(await attach('SHOP-2', 'SHOP-1')).toMatchObject({ status: 'attached' });
    });
  });

  test.concurrent('moving a ticket to another project lets go of the duplicates it leaves behind', async () => {
    await withTwoProjects(async (h) => {
      await h.send('shop-dev');
      await h.send('shop-dev', [backendLogEvent({ naturalKey: 'logs|other', operation: 'stock.list' })]);
      await attachTicket(h.deps, {
        ticketId: await h.ticketId('SHOP-2'),
        canonicalTicketId: await h.ticketId('SHOP-1'),
        reason: 'same failure',
        actor: SYSTEM_JOB_ACTOR,
      });

      await updateFields(h.deps, { key: 'SHOP-1', patch: { project: 'KIOSK' }, actor: SYSTEM_JOB_ACTOR });

      const rows = await h.deps.db.select({ key: tickets.key, canonical: tickets.canonicalTicketId }).from(tickets);
      expect(rows.map((row) => row.canonical)).toEqual([null, null]);
    });
  });
});

describe('error sources and their project', () => {
  test.concurrent('a key that was ever used is named as taken, of the projects the reader sees', async () => {
    await withTwoProjects(async (h) => {
      await deleteErrorSource(h.deps, { project: 'KIOSK', key: 'kiosk-dev', revision: 1, actor: 'alice' });
      await deleteErrorSource(h.deps, { project: 'SHOP', key: 'shop-dev', revision: 1, actor: 'alice' });
      const access = { kind: 'projects' as const, projectIds: new Set([await h.projectId('SHOP')]) };

      expect(await retiredSourceKeys(h.deps, ['shop-production'])).toEqual(['kiosk-dev', 'shop-dev']);
      expect(await retiredSourceKeys({ ...h.deps, access }, ['shop-production'])).toEqual(['shop-dev']);
      expect(await retiredSourceKeys(h.deps, [])).toEqual(['kiosk-dev', 'shop-dev', 'shop-production']);
    });
  });

  test.concurrent('a project with error sources is not removed until they are deleted', async () => {
    await withTwoProjects(async (h) => {
      const remove = () => removeProject(h.deps, { key: 'KIOSK', revision: 1 }, SYSTEM_JOB_ACTOR);

      const refused = await remove();
      await deleteErrorSource(h.deps, { project: 'KIOSK', key: 'kiosk-dev', revision: 1, actor: 'alice' });

      expect(refused).toEqual({ status: 'project_has_error_sources', errorSources: ['kiosk-dev'] });
      expect(await remove()).toMatchObject({ status: 'removed' });
    });
  });
});
