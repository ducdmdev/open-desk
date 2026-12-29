import { finishRun, startRun } from '@desk/agent/budget.ts';
import { ZERO_USAGE } from '@desk/agent/pricing.ts';
import { ABANDONED_RUN_CODE, createAbandonedRunSweep } from '@desk/agent/run-sweep.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { STALE_RUNNING_RUN_MS } from '@desk/domain/agent-spend.ts';
import { setAgentSettings } from '@tests/fixtures/agent.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import { withRelease } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const MODEL = 'claude-sonnet-5-5';
const MINUTE_MS = 60_000;

describe('the sweep of agent runs left running by a crash', () => {
  test.concurrent(
    'settles only a running row past the in-flight limit: the limit itself, a fresh run and a finished one stay',
    async () => {
      await withRelease(async (h) => {
        const { clock, db } = h;
        const deps = { db, clock };
        const logged = recordingLog();
        const sweep = createAbandonedRunSweep({ db, clock, log: logged.log });
        const ticket = await h.ticket({ status: 'in-progress' });
        const [stored] = await db.select().from(tickets).where(eq(tickets.id, ticket.id));
        if (stored === undefined) throw new Error('no ticket');
        const start = (runId: string, reserveUsd = 0.1) =>
          startRun(deps, {
            runId,
            ticketId: ticket.id,
            projectId: stored.projectId,
            fingerprintId: null,
            trigger: 'manual',
            model: MODEL,
            reserveUsd,
          });
        await setAgentSettings(deps);
        const statusOf = async () =>
          Object.fromEntries((await db.select().from(triageRuns)).map((row) => [row.id, [row.status, row.error]]));

        const startedAt = clock.nowDate();
        await start('stale');
        await start('finished');
        await finishRun(deps, 'finished', {
          status: 'succeeded',
          error: null,
          output: null,
          usage: ZERO_USAGE,
          costUsd: 0.1,
          toolCalls: 0,
          startedAt,
        });
        await start('skipped', 100);
        clock.advance(MINUTE_MS);
        await start('at-the-limit');
        clock.advance(STALE_RUNNING_RUN_MS - MINUTE_MS);
        await start('fresh');
        clock.advance(MINUTE_MS);

        const first = await sweep.sweep();
        const afterFirst = await statusOf();
        clock.advance(1);
        const second = await sweep.sweep();
        const afterSecond = await statusOf();

        expect(first).toEqual({ ticketRuns: 1 });
        expect(afterFirst).toEqual({
          stale: ['failed', ABANDONED_RUN_CODE],
          finished: ['succeeded', null],
          skipped: ['skipped_budget', 'daily_cap_too_low'],
          'at-the-limit': ['running', null],
          fresh: ['running', null],
        });
        expect(second).toEqual({ ticketRuns: 1 });
        expect(afterSecond).toEqual({ ...afterFirst, 'at-the-limit': ['failed', ABANDONED_RUN_CODE] });
        expect(
          logged.lines.filter((line) => line.level === 'warn' && line.msg.startsWith('AI agent run abandoned')),
        ).toHaveLength(2);
      });
    },
  );
});
