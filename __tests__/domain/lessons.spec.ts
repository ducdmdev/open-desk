import { lessons } from '@desk/database/schemas/lessons.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import {
  componentId,
  computeVerdict,
  type LessonDeps,
  type LessonFix,
  type LessonPrediction,
  lessonStats,
  recordFeedback,
  relevantLessons,
  upsertLesson,
} from '@desk/domain/lessons.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket, updateFields } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { PHI_CORPUS } from '@tests/fixtures/phi-corpus.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const START = Temporal.Instant.from('2026-11-13T10:00:00Z');

type LessonTicket = { id: string; key: string };

type Harness = {
  deps: LessonDeps;
  clock: MutableClock;
  redact: RedactUtility;
  ticket(label: number): Promise<LessonTicket>;
};

async function withLessons(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(auth.clock, START);
    const deps: LessonDeps = { db: auth.db, clock, ids: auth.ids, access: SYSTEM_ACCESS };
    const events = createTicketEvents({ onListenerError: () => undefined });
    const made = new Map<number, LessonTicket>();
    const ticket = async (label: number): Promise<LessonTicket> => {
      const known = made.get(label);
      if (known !== undefined) return known;
      const result = await createTicket(
        { ...deps, events },
        { source: 'desk', fields: { title: `Ticket ${label}` }, actor: SYSTEM_JOB_ACTOR },
      );
      if (result.status !== 'created') throw new Error(`createTicket: ${result.status}`);
      made.set(label, result.ticket);
      return result.ticket;
    };
    await run({ deps, clock, redact: await scope.resolve(redactUtility), ticket });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function prediction(overrides: Partial<LessonPrediction> = {}): LessonPrediction {
  return {
    fingerprintRef: 'ed-bbbbbbbbbbbbbbbb',
    service: 'shop-backend',
    operation: 'stock.get',
    errorCode: 'STOCK-GET_NOT_FOUND',
    exceptionType: null,
    component: null,
    framePaths: ['apps/backend/flows/stock-get.ts'],
    predictedArea: 'backend',
    predictedSeverity: 'S2',
    predictedConfidence: 'high',
    ...overrides,
  };
}

function fix(paths: string[], prNumber = 500): LessonFix {
  return { prNumber, prTitle: 'fix stock read fallback', mergedSha: 'c'.repeat(40), paths };
}

async function lesson(
  harness: Harness,
  label: number,
  overrides: Partial<LessonPrediction> = {},
  fixPaths: string[] | null = ['apps/backend/flows/stock-get.ts'],
  closedAt = '2026-11-10T10:00:00Z',
) {
  const ticket = await harness.ticket(label);
  return upsertLesson(harness.deps, {
    ticketId: ticket.id,
    closedAt: harness.clock.toDate(Temporal.Instant.from(closedAt)),
    triageRunId: null,
    prediction: prediction(overrides),
    fix: fixPaths === null ? null : fix(fixPaths, label + 1_000),
  });
}

function feedbackOn(
  harness: Harness,
  key: string,
  verdict: 'correct' | 'partly' | 'wrong',
  note: string | null = null,
) {
  return recordFeedback({ ...harness.deps, redact: harness.redact }, { key, verdict, note, actorUserId: 'u1' });
}

describe('lesson verdicts', () => {
  test.concurrent('a predicted path the fix changed is confirmed', () => {
    expect(computeVerdict(['apps/backend/flows/a.ts', 'apps/x.ts'], fix(['apps/backend/flows/a.ts']))).toBe(
      'confirmed',
    );
  });

  test.concurrent('a predicted path in the changed directory is partial', () => {
    expect(computeVerdict(['apps/backend/flows/a.ts'], fix(['apps/backend/flows/b.ts']))).toBe('partial');
  });

  test.concurrent('a prediction with no overlap is missed', () => {
    expect(computeVerdict(['apps/frontend/pages/a.tsx'], fix(['apps/backend/flows/b.ts']))).toBe('missed');
  });

  test.concurrent('a fix with files and no prediction to compare is no_prediction, never missed', () => {
    expect(computeVerdict([], fix(['apps/backend/flows/b.ts']))).toBe('no_prediction');
    expect(computeVerdict(['  '], fix(['apps/backend/flows/b.ts']))).toBe('no_prediction');
  });

  test.concurrent('closed without a merged PR, or a PR with no repo path, is no_fix_pr', () => {
    expect(computeVerdict(['apps/backend/flows/a.ts'], null)).toBe('no_fix_pr');
    expect(computeVerdict(['apps/backend/flows/a.ts'], fix([]))).toBe('no_fix_pr');
    expect(computeVerdict([], null)).toBe('no_fix_pr');
  });

  test.concurrent('a merged PR whose paths fail the storage allowlist is still judged on its real paths', () => {
    expect(computeVerdict(['docs/a.md'], fix(['docs/My File.md']))).toBe('partial');
  });

  test.concurrent('component is the c3 id only, never the free-text name', () => {
    expect(componentId('c3-201 backend flows')).toBe('c3-201');
    expect(componentId('unknown')).toBeNull();
    expect(componentId('Erika Mustermann c3-1234567')).toBeNull();
  });
});

describe('lessons in the database', () => {
  test.concurrent('upsert is idempotent per ticket, follows a new close and keeps a human verdict', async () => {
    await withLessons(async (harness) => {
      const first = await lesson(harness, 11);
      const again = await lesson(harness, 11, {}, ['apps/backend/flows/stock-get.ts'], '2026-11-12T10:00:00Z');
      expect(again.id).toBe(first.id);
      const stored = await harness.deps.db.select().from(lessons);
      expect(stored.map((row) => row.closedAt.toISOString())).toEqual(['2026-11-12T10:00:00.000Z']);

      const { key } = await harness.ticket(11);
      expect(await feedbackOn(harness, key, 'wrong')).toMatchObject({
        status: 'recorded',
        ticketKey: key,
        verdict: 'missed',
        computedVerdict: 'confirmed',
      });
      const repolled = await lesson(harness, 11);
      expect(repolled).toMatchObject({ verdict: 'missed', computedVerdict: 'confirmed' });
    });
  });

  test.concurrent('feedback finds a lesson by the ticket key, not by a bare number', async () => {
    await withLessons(async (harness) => {
      await lesson(harness, 21);
      const { key } = await harness.ticket(21);

      expect(await feedbackOn(harness, key, 'correct')).toMatchObject({ status: 'recorded', ticketKey: key });
      for (const other of ['21', '#21', 'ed-0000000000000000']) {
        expect(await feedbackOn(harness, other, 'correct'), other).toEqual({ status: 'not_found' });
      }
    });
  });

  test.concurrent('feedback by the key of a grouped ticket resolves to the lesson of the group', async () => {
    await withLessons(async (harness) => {
      const { db } = harness.deps;
      const root = await harness.ticket(31);
      const member = await harness.ticket(32);
      const stranger = await harness.ticket(33);
      await db.update(tickets).set({ canonicalTicketId: root.id }).where(eq(tickets.id, member.id));
      await lesson(harness, 31);

      for (const key of [member.key, root.key]) {
        expect(await feedbackOn(harness, key, 'correct'), key).toMatchObject({
          status: 'recorded',
          ticketKey: root.key,
        });
      }
      expect(await feedbackOn(harness, stranger.key, 'correct')).toEqual({ status: 'not_found' });

      await db.update(lessons).set({ ticketId: member.id }).where(eq(lessons.ticketId, root.id));
      for (const key of [member.key, root.key]) {
        expect(await feedbackOn(harness, key, 'correct'), key).toMatchObject({
          status: 'recorded',
          ticketKey: member.key,
        });
      }
      expect(await feedbackOn(harness, stranger.key, 'correct')).toEqual({ status: 'not_found' });
    });
  });

  test.concurrent('feedback notes that could carry patient data are refused', async () => {
    await withLessons(async (harness) => {
      await lesson(harness, 12);
      const { key } = await harness.ticket(12);
      for (const value of PHI_CORPUS) {
        for (const note of [`the fix was for ${value} in the flow`, `${value}: the flow was wrong`]) {
          const result = await feedbackOn(harness, key, 'correct', note);
          expect(result.status, note).toBe('text_refused');
        }
      }
      const [row] = await harness.deps.db.select().from(lessons);
      expect(row?.humanVerdict).toBeNull();
      expect(await feedbackOn(harness, key, 'partly', 'the root cause sat one layer deeper in the step')).toMatchObject(
        { status: 'recorded', verdict: 'partial' },
      );
      expect(await feedbackOn(harness, 'DESK-999', 'correct')).toEqual({ status: 'not_found' });
      expect(
        await feedbackOn(harness, 'DESK-999', 'wrong', 'Patient Erika Mustermann hit this on 12.03.2026.'),
      ).toMatchObject({ status: 'text_refused' });
    });
  });

  test.concurrent(
    'retrieval ranks error code over operation over product area over shared paths, at most five',
    async () => {
      await withLessons(async (harness) => {
        await lesson(harness, 1, { errorCode: 'OTHER_FAILED', operation: 'other.get' }, [
          'apps/backend/flows/stock-get.ts',
        ]);
        await lesson(harness, 2, { errorCode: 'OTHER_FAILED', operation: 'stock.list' });
        await lesson(harness, 3, { errorCode: 'OTHER_FAILED', operation: 'stock.get' });
        await lesson(harness, 4, { errorCode: 'STOCK-GET_NOT_FOUND', operation: 'other.get' });
        await lesson(harness, 5, { errorCode: 'UNRELATED_FAILED', operation: 'billing.submit' }, [
          'apps/frontend/a.ts',
        ]);
        for (const extra of [6, 7, 8]) {
          await lesson(harness, extra, { errorCode: 'OTHER_FAILED', operation: 'stock.list' });
        }
        const ranked = await relevantLessons(harness.deps.db, SYSTEM_ACCESS, {
          projectId: await defaultProjectId(harness.deps.db),
          errorCode: 'STOCK-GET_NOT_FOUND',
          operation: 'stock.get',
          productArea: 'stock',
          paths: ['apps/backend/flows/stock-get.ts'],
        });
        expect(ranked).toHaveLength(5);
        expect(ranked[0]?.ticketKey).toBe((await harness.ticket(4)).key);
        expect(ranked[1]?.ticketKey).toBe((await harness.ticket(3)).key);
        expect(ranked.map((row) => row.ticketKey)).not.toContain((await harness.ticket(5)).key);
        expect(ranked.slice(2).every((row) => row.productArea === 'stock')).toBe(true);
        expect(Object.keys(ranked[0] ?? {})).not.toContain('component');
        expect(Object.keys(ranked[0] ?? {})).not.toContain('predictedPaths');
      });
    },
  );

  test.concurrent('an older exact error-code match outranks more than fifty newer weaker matches', async () => {
    await withLessons(async (harness) => {
      await lesson(harness, 1, { operation: 'x' }, ['apps/a.ts'], '2026-01-01T10:00:00Z');
      for (let label = 2; label <= 60; label += 1) {
        await lesson(harness, label, { errorCode: 'OTHER_FAILED', operation: 'stock.list' });
      }
      const ranked = await relevantLessons(harness.deps.db, SYSTEM_ACCESS, {
        projectId: await defaultProjectId(harness.deps.db),
        errorCode: 'STOCK-GET_NOT_FOUND',
        operation: null,
        productArea: 'stock',
        paths: [],
      });
      expect(ranked[0]?.ticketKey).toBe((await harness.ticket(1)).key);
      expect(ranked).toHaveLength(5);
    });
  });

  test.concurrent('stats count a no_prediction apart and leave it out of the accuracy', async () => {
    await withLessons(async (harness) => {
      await lesson(harness, 1, {}, ['apps/backend/flows/stock-get.ts'], '2026-11-02T10:00:00Z');
      await lesson(harness, 2, {}, ['apps/frontend/x.ts'], '2026-11-03T10:00:00Z');
      await lesson(harness, 3, {}, null, '2026-11-04T10:00:00Z');
      await lesson(harness, 4, { framePaths: [] }, ['apps/backend/flows/other.ts'], '2026-11-05T10:00:00Z');
      await lesson(harness, 5, {}, ['apps/backend/flows/stock-get.ts'], '2026-10-04T10:00:00Z');
      const stats = await lessonStats(harness.deps.db, SYSTEM_ACCESS, { months: 12 });
      expect(stats.months).toEqual([
        {
          month: '2026-11',
          project: 'DESK',
          total: 4,
          confirmed: 1,
          partial: 0,
          missed: 1,
          noFixPr: 1,
          noPrediction: 1,
          accuracy: 0.5,
        },
        {
          month: '2026-10',
          project: 'DESK',
          total: 1,
          confirmed: 1,
          partial: 0,
          missed: 0,
          noFixPr: 0,
          noPrediction: 0,
          accuracy: 1,
        },
      ]);
      expect(stats.overall).toMatchObject({ total: 5, confirmed: 2, noPrediction: 1, accuracy: 0.667 });
    });
  });

  test.concurrent('stats have a row per month and project, narrow to one and count months, not rows', async () => {
    await withLessons(async (harness) => {
      await insertProjects(harness.deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
      const events = createTicketEvents({ onListenerError: () => undefined });
      const inKiosk = async (label: number) => {
        const { key } = await harness.ticket(label);
        const moved = await updateFields(
          { ...harness.deps, events },
          { key, patch: { project: 'KIOSK' }, actor: SYSTEM_JOB_ACTOR },
        );
        expect(moved.status).toBe('updated');
      };
      await inKiosk(2);
      await inKiosk(3);
      await lesson(harness, 1, {}, null, '2026-11-02T10:00:00Z');
      await lesson(harness, 2, {}, null, '2026-11-03T10:00:00Z');
      await lesson(harness, 3, {}, null, '2026-09-04T10:00:00Z');
      await lesson(harness, 4, {}, null, '2026-10-05T10:00:00Z');
      const rows = async (options: { months: number; project?: string }) => {
        const stats = await lessonStats(harness.deps.db, SYSTEM_ACCESS, options);
        return { total: stats.overall.total, rows: stats.months.map((row) => [row.month, row.project, row.total]) };
      };

      expect(await rows({ months: 2 })).toEqual({
        total: 3,
        rows: [
          ['2026-11', 'DESK', 1],
          ['2026-11', 'KIOSK', 1],
          ['2026-10', 'DESK', 1],
        ],
      });
      expect(await rows({ months: 2, project: 'KIOSK' })).toEqual({
        total: 2,
        rows: [
          ['2026-11', 'KIOSK', 1],
          ['2026-09', 'KIOSK', 1],
        ],
      });
    });
  });

  test.concurrent('a human verdict on a lesson with no fix PR to compare stays out of the accuracy', async () => {
    await withLessons(async (harness) => {
      const feedback = async (label: number, verdict: 'correct' | 'partly' | 'wrong') =>
        feedbackOn(harness, (await harness.ticket(label)).key, verdict);
      await lesson(harness, 1, {}, ['apps/backend/flows/stock-get.ts'], '2026-11-02T10:00:00Z');
      await lesson(harness, 2, {}, null, '2026-11-03T10:00:00Z');
      await lesson(harness, 3, {}, null, '2026-11-04T10:00:00Z');
      await lesson(harness, 4, { framePaths: [] }, ['apps/backend/flows/other.ts'], '2026-11-05T10:00:00Z');
      await lesson(harness, 5, {}, ['apps/frontend/x.ts'], '2026-11-06T10:00:00Z');
      for (const [label, verdict] of [
        [2, 'correct'],
        [3, 'wrong'],
        [4, 'correct'],
      ] as const) {
        expect(await feedback(label, verdict)).toMatchObject({ status: 'recorded' });
      }

      const stats = await lessonStats(harness.deps.db, SYSTEM_ACCESS, { months: 12 });

      expect(stats.months).toEqual([
        {
          month: '2026-11',
          project: 'DESK',
          total: 5,
          confirmed: 1,
          partial: 0,
          missed: 1,
          noFixPr: 2,
          noPrediction: 1,
          accuracy: 0.5,
        },
      ]);
      expect(stats.overall).toEqual({
        total: 5,
        confirmed: 1,
        partial: 0,
        missed: 1,
        noFixPr: 2,
        noPrediction: 1,
        accuracy: 0.5,
      });
      expect(await feedback(1, 'wrong')).toMatchObject({ status: 'recorded', verdict: 'missed' });
      expect((await lessonStats(harness.deps.db, SYSTEM_ACCESS, { months: 12 })).overall).toMatchObject({
        confirmed: 0,
        missed: 2,
        accuracy: 0,
      });
    });
  });

  test.concurrent('a stack frame the fix changed confirms a lesson, and no frames is no_prediction', async () => {
    await withLessons(async (harness) => {
      const confirmed = await lesson(harness, 1, {}, ['apps/backend/flows/stock-get.ts']);
      const partial = await lesson(harness, 2, {}, ['apps/backend/flows/stock-list.ts']);
      const missed = await lesson(harness, 3, {}, ['apps/frontend/x.ts']);
      const none = await lesson(harness, 4, { framePaths: [] }, ['apps/backend/flows/a.ts']);
      const unfixed = await lesson(harness, 5, { framePaths: [] }, null);
      expect([confirmed, partial, missed, none, unfixed].map((row) => row.verdict)).toEqual([
        'confirmed',
        'partial',
        'missed',
        'no_prediction',
        'no_fix_pr',
      ]);
      const [stored] = await harness.deps.db
        .select()
        .from(lessons)
        .where(eq(lessons.ticketId, (await harness.ticket(1)).id));
      expect(stored?.predictedPaths).toEqual(['apps/backend/flows/stock-get.ts']);
    });
  });

  test.concurrent('a lesson stores its product area', async () => {
    await withLessons(async (harness) => {
      await lesson(harness, 1);
      await lesson(harness, 2, { service: 'shop-frontend', operation: null });
      await lesson(harness, 3, { service: null, operation: null });
      const stored = await harness.deps.db
        .select({ productArea: lessons.productArea })
        .from(lessons)
        .innerJoin(tickets, eq(tickets.id, lessons.ticketId))
        .orderBy(asc(tickets.number));
      expect(stored.map((row) => row.productArea)).toEqual(['stock', 'shop-frontend', null]);
    });
  });
});
