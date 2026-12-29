import type { ApiResult } from '@web/api.ts';
import { createResourceController, type ResourceSnapshot } from '@web/resource-controller.ts';
import { describe, expect, test } from 'vitest';

type Deferred = { promise: Promise<ApiResult<string>>; resolve: (value: ApiResult<string>) => void };

function deferred(): Deferred {
  let resolve: (value: ApiResult<string>) => void = () => undefined;
  const promise = new Promise<ApiResult<string>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function controllerWith(loads: Deferred[]) {
  const states: ResourceSnapshot<string>[] = [];
  const queue = [...loads];
  const controller = createResourceController<string>({
    initialKey: 'a',
    load: () => {
      const next = queue.shift();
      if (next === undefined) throw new Error('unexpected load');
      return next.promise;
    },
    onChange: (state) => {
      states.push(state);
    },
  });
  return { controller, states, last: () => states.at(-1) };
}

describe('resource controller', () => {
  test.concurrent('a failed refresh keeps the loaded data and reports the error beside it', async () => {
    const first = deferred();
    const second = deferred();
    const { controller, last } = controllerWith([first, second]);

    const initial = controller.run('a');
    first.resolve({ ok: true, data: 'v1' });
    await initial;
    const refresh = controller.run('a');
    expect(last()?.resource).toEqual({ state: 'ready', data: 'v1', refreshing: true, refreshError: null });
    second.resolve({ ok: false, error: { kind: 'network' } });
    await refresh;

    expect(last()?.resource).toEqual({
      state: 'ready',
      data: 'v1',
      refreshing: false,
      refreshError: { kind: 'network' },
    });
  });

  test.concurrent('a first load that fails is an error state', async () => {
    const first = deferred();
    const { controller, last } = controllerWith([first]);

    const run = controller.run('a');
    first.resolve({ ok: false, error: { kind: 'unauthorized' } });
    await run;

    expect(last()?.resource).toEqual({ state: 'error', error: { kind: 'unauthorized' } });
  });

  test.concurrent('a local update invalidates a read that started before it', async () => {
    const first = deferred();
    const stale = deferred();
    const { controller, last } = controllerWith([first, stale]);

    const initial = controller.run('a');
    first.resolve({ ok: true, data: 'v1' });
    await initial;
    const refresh = controller.run('a');
    controller.update(() => 'moved');
    stale.resolve({ ok: true, data: 'stale' });
    await refresh;

    expect(last()?.resource).toEqual({ state: 'ready', data: 'moved', refreshing: false, refreshError: null });
  });

  test.concurrent('switching keys drops the previous key data and ignores its late answer', async () => {
    const forA = deferred();
    const forB = deferred();
    const { controller, last } = controllerWith([forA, forB]);

    const runA = controller.run('a');
    const runB = controller.run('b');
    forB.resolve({ ok: true, data: 'B' });
    await runB;
    forA.resolve({ ok: true, data: 'A' });
    await runA;

    expect(last()).toEqual({
      key: 'b',
      resource: { state: 'ready', data: 'B', refreshing: false, refreshError: null },
    });
  });
});
