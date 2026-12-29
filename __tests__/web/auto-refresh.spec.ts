import type { ApiError } from '@web/api.ts';
import {
  type AutoRefreshOptions,
  autoRefreshPaused,
  createAutoRefresh,
  isQuiet,
  REFRESH_INTERVAL_MS,
  type RefreshClock,
  reloadIfQuiet,
} from '@web/auto-refresh.ts';
import type { Resource } from '@web/resource-controller.ts';
import { describe, expect, test } from 'vitest';

type Timer = { at: number; run: () => void };

function manualClock(): { clock: RefreshClock; advance: (ms: number) => void; armed: () => number } {
  let now = 0;
  let next = 0;
  const timers = new Map<number, Timer>();
  const dueBy = (target: number): [number, Timer] | null => {
    const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at);
    return due[0] ?? null;
  };
  return {
    clock: {
      after: (delayMs, run) => {
        next += 1;
        const id = next;
        timers.set(id, { at: now + delayMs, run });
        return () => void timers.delete(id);
      },
    },
    advance: (ms) => {
      const target = now + ms;
      for (let due = dueBy(target); due !== null; due = dueBy(target)) {
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = target;
    },
    armed: () => timers.size,
  };
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
}

function harness(overrides: Partial<Pick<AutoRefreshOptions, 'intervalMs'>> = {}) {
  const time = manualClock();
  const state = { visible: true, paused: false, loads: 0, finish: [] as (() => void)[] };
  const refresher = createAutoRefresh({
    intervalMs: overrides.intervalMs ?? REFRESH_INTERVAL_MS,
    clock: time.clock,
    visible: () => state.visible,
    paused: () => state.paused,
    reload: () =>
      new Promise<void>((resolve) => {
        state.loads += 1;
        state.finish.push(resolve);
      }),
  });
  const finishLoad = async (): Promise<void> => {
    state.finish.shift()?.();
    await flush();
  };
  return { ...time, state, refresher, finishLoad };
}

const READY: Resource<string> = { state: 'ready', data: 'x', refreshing: false, refreshError: null };
const REFRESHING: Resource<string> = { state: 'ready', data: 'x', refreshing: true, refreshError: null };
const FAILED_REFRESH: Resource<string> = {
  state: 'ready',
  data: 'x',
  refreshing: false,
  refreshError: { kind: 'network' } satisfies ApiError,
};

describe('the refresh loop', () => {
  test.concurrent('reloads once every interval while the page is visible, and not before', async () => {
    const { refresher, advance, state, finishLoad } = harness();

    refresher.start();
    advance(REFRESH_INTERVAL_MS - 1);
    expect(state.loads).toBe(0);
    advance(1);
    expect(state.loads).toBe(1);
    await finishLoad();
    advance(REFRESH_INTERVAL_MS);
    expect(state.loads).toBe(2);
  });

  test.concurrent('the interval is fifteen seconds', () => {
    expect(REFRESH_INTERVAL_MS).toBe(15_000);
  });

  test.concurrent(
    'never overlaps a running load: ticks and wakes during it start nothing, the next waits for its end',
    async () => {
      const { refresher, advance, state, finishLoad } = harness();

      refresher.start();
      advance(REFRESH_INTERVAL_MS);
      refresher.wake();
      advance(REFRESH_INTERVAL_MS * 3);
      expect(state.loads).toBe(1);

      await finishLoad();
      advance(REFRESH_INTERVAL_MS - 1);
      expect(state.loads).toBe(1);
      advance(1);
      expect(state.loads).toBe(2);
    },
  );

  test.concurrent('skips the load while paused and asks again one interval later', () => {
    const { refresher, advance, state } = harness();
    state.paused = true;

    refresher.start();
    advance(REFRESH_INTERVAL_MS);
    expect(state.loads).toBe(0);
    advance(REFRESH_INTERVAL_MS);
    expect(state.loads).toBe(0);

    state.paused = false;
    advance(REFRESH_INTERVAL_MS);
    expect(state.loads).toBe(1);
  });

  test.concurrent(
    'a tick while the page is hidden loads nothing and arms nothing, the page showing again loads at once',
    () => {
      const { refresher, advance, armed, state } = harness();
      state.visible = false;

      refresher.start();
      advance(REFRESH_INTERVAL_MS);
      expect(armed()).toBe(0);
      advance(REFRESH_INTERVAL_MS * 10);
      expect(state.loads).toBe(0);

      state.visible = true;
      refresher.wake();
      expect(state.loads).toBe(1);
    },
  );

  test.concurrent('a wake while the page is hidden does nothing', () => {
    const { refresher, state } = harness();
    state.visible = false;

    refresher.start();
    refresher.wake();

    expect(state.loads).toBe(0);
  });

  test.concurrent('a wake while visible loads at once and the interval counts from the end of that load', async () => {
    const { refresher, advance, state, finishLoad } = harness();

    refresher.start();
    advance(10_000);
    refresher.wake();
    expect(state.loads).toBe(1);

    await finishLoad();
    advance(REFRESH_INTERVAL_MS - 1);
    expect(state.loads).toBe(1);
    advance(1);
    expect(state.loads).toBe(2);
  });

  test.concurrent('a wake while paused loads nothing and keeps one timer for the next look', () => {
    const { refresher, advance, armed, state } = harness();
    state.paused = true;

    refresher.start();
    refresher.wake();
    expect(state.loads).toBe(0);
    expect(armed()).toBe(1);

    state.paused = false;
    advance(REFRESH_INTERVAL_MS);
    expect(state.loads).toBe(1);
  });

  test.concurrent('stopping cancels the timer, and a load that ends afterwards arms nothing', async () => {
    const { refresher, advance, armed, state, finishLoad } = harness();

    refresher.start();
    advance(REFRESH_INTERVAL_MS);
    refresher.stop();
    await finishLoad();

    expect(armed()).toBe(0);
    advance(REFRESH_INTERVAL_MS * 4);
    expect(state.loads).toBe(1);
    refresher.wake();
    expect(state.loads).toBe(1);
  });

  test.concurrent('starting twice keeps one timer, so one interval gives one load', () => {
    const { refresher, advance, armed, state } = harness();

    refresher.start();
    refresher.start();

    expect(armed()).toBe(1);
    advance(REFRESH_INTERVAL_MS);
    expect(state.loads).toBe(1);
  });
});

describe('when a resource may be reloaded in the background', () => {
  test.concurrent.each([
    [{ state: 'loading' } satisfies Resource<string>, false],
    [{ state: 'error', error: { kind: 'network' } } satisfies Resource<string>, false],
    [REFRESHING, false],
    [READY, true],
    [FAILED_REFRESH, true],
  ])('%j is quiet: %s', (resource, quiet) => {
    expect(isQuiet(resource)).toBe(quiet);
  });

  test.concurrent('the page is paused while the person is interacting, or the resource is not quiet', () => {
    expect(autoRefreshPaused(READY, false)).toBe(false);
    expect(autoRefreshPaused(READY, true)).toBe(true);
    expect(autoRefreshPaused(REFRESHING, false)).toBe(true);
    expect(autoRefreshPaused({ state: 'loading' }, false)).toBe(true);
  });

  test.concurrent(
    'only a quiet resource is reloaded, one that is loading, failed or refreshing is left alone',
    async () => {
      const calls: string[] = [];
      const handle = (name: string, resource: Resource<string>) => ({
        resource,
        reload: async () => {
          calls.push(name);
        },
      });

      await Promise.all(
        [
          handle('ready', READY),
          handle('loading', { state: 'loading' }),
          handle('error', { state: 'error', error: { kind: 'network' } }),
          handle('refreshing', REFRESHING),
          handle('failed-refresh', FAILED_REFRESH),
        ].map(reloadIfQuiet),
      );

      expect(calls).toEqual(['ready', 'failed-refresh']);
    },
  );
});
