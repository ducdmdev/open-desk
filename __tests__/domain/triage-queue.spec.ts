import {
  createTriageQueue,
  DISABLED_TRIAGE_QUEUE,
  jobsFromIngest,
  type NeedsTriageHook,
  type TriageJob,
} from '@desk/domain/triage-queue.ts';
import { describe, expect, test } from 'vitest';

const job = (ticketKey: string, trigger: TriageJob['trigger'] = 'new'): TriageJob => ({
  ticketKey,
  fingerprintId: trigger === 'manual' ? null : `fp-${ticketKey}`,
  trigger,
});

describe('triage queue', () => {
  test.concurrent('runs jobs one at a time, in order, and drain waits for the last one', async () => {
    const seen: string[] = [];
    let active = 0;
    let peak = 0;
    const queue = createTriageQueue({
      run: async (next) => {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        seen.push(next.ticketKey);
        active -= 1;
      },
      onError: () => undefined,
    });

    expect(queue.enqueue([job('DESK-1'), job('DESK-2'), job('DESK-3')])).toBe(3);
    await queue.drain();

    expect(seen).toEqual(['DESK-1', 'DESK-2', 'DESK-3']);
    expect(peak).toBe(1);
    expect(queue.enabled).toBe(true);
  });

  test.concurrent('a ticket that is already waiting is not queued twice', async () => {
    const seen: string[] = [];
    const queue = createTriageQueue({
      run: async (next) => {
        seen.push(`${next.ticketKey}:${next.trigger}`);
      },
      onError: () => undefined,
    });

    const queued = queue.enqueue([job('DESK-1'), job('DESK-2'), job('DESK-1', 'regression')]);
    await queue.drain();

    expect(queued).toBe(2);
    expect(seen).toEqual(['DESK-1:new', 'DESK-2:new']);
  });

  test.concurrent('asking by hand while the run of a ticket is going starts no second one', async () => {
    const seen: string[] = [];
    const held: boolean[] = [];
    let release = (): void => undefined;
    let begin = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const began = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const queue = createTriageQueue({
      run: async (next) => {
        seen.push(`${next.ticketKey}:${next.trigger}`);
        begin();
        await gate;
      },
      onError: () => undefined,
    });

    expect(queue.holds('DESK-1')).toBe(false);
    queue.enqueue([job('DESK-1', 'manual')]);
    held.push(queue.holds('DESK-1'));
    await began;
    held.push(queue.holds('DESK-1'));
    const again = queue.enqueue([job('DESK-1', 'manual')]);
    const regressed = queue.enqueue([job('DESK-1', 'regression')]);
    release();
    await queue.drain();

    expect(held).toEqual([true, true]);
    expect(again).toBe(0);
    expect(regressed).toBe(1);
    expect(seen).toEqual(['DESK-1:manual', 'DESK-1:regression']);
    expect(queue.holds('DESK-1')).toBe(false);
  });

  test.concurrent('a failing run is reported and the queue moves on', async () => {
    const errors: string[] = [];
    const seen: string[] = [];
    const queue = createTriageQueue({
      run: async (next) => {
        if (next.ticketKey === 'DESK-1') throw new Error('boom');
        seen.push(next.ticketKey);
      },
      onError: (_error, failed) => errors.push(failed.ticketKey),
    });

    queue.enqueue([job('DESK-1'), job('DESK-2')]);
    await queue.drain();

    expect(errors).toEqual(['DESK-1']);
    expect(seen).toEqual(['DESK-2']);
  });

  test.concurrent('beyond maxPending new jobs are dropped and reported, not buffered without bound', async () => {
    const seen: string[] = [];
    const dropped: string[] = [];
    const queue = createTriageQueue({
      run: async (next) => {
        seen.push(next.ticketKey);
      },
      onError: () => undefined,
      onDropped: (jobs) => dropped.push(...jobs.map((entry) => entry.ticketKey)),
      maxPending: 2,
    });

    expect(queue.enqueue([job('DESK-1'), job('DESK-2'), job('DESK-3'), job('DESK-4')])).toBe(2);
    await queue.drain();

    expect(seen).toEqual(['DESK-1', 'DESK-2']);
    expect(dropped).toEqual(['DESK-3', 'DESK-4']);
  });

  test.concurrent('the disabled queue accepts nothing and says it is disabled', async () => {
    expect(DISABLED_TRIAGE_QUEUE.enabled).toBe(false);
    expect(DISABLED_TRIAGE_QUEUE.enqueue([job('DESK-1')])).toBe(0);
    await expect(DISABLED_TRIAGE_QUEUE.drain()).resolves.toBeUndefined();
  });

  test.concurrent("ingest's needsTriage list maps onto jobs, new and regression alike", () => {
    expect(
      jobsFromIngest([
        { fingerprintId: 'fp-1', ticketKey: 'DESK-1', trigger: 'new' },
        { fingerprintId: 'fp-2', ticketKey: 'DESK-2', trigger: 'regression' },
      ]),
    ).toEqual([
      { ticketKey: 'DESK-1', fingerprintId: 'fp-1', trigger: 'new' },
      { ticketKey: 'DESK-2', fingerprintId: 'fp-2', trigger: 'regression' },
    ]);
  });

  test.concurrent(
    "enqueue plugs into the scanner's onNeedsTriage(requests, errorSourceKey) hook unchanged",
    async () => {
      const seen: TriageJob[] = [];
      const queue = createTriageQueue({
        run: async (next) => {
          seen.push(next);
        },
        onError: () => undefined,
      });
      const onNeedsTriage: NeedsTriageHook = queue.enqueue;

      onNeedsTriage([{ fingerprintId: 'fp-9', ticketKey: 'DESK-9', trigger: 'regression' }], 'dev');
      await queue.drain();

      expect(seen).toEqual([{ fingerprintId: 'fp-9', ticketKey: 'DESK-9', trigger: 'regression' }]);
    },
  );
});
