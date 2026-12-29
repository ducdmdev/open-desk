import type { Resource } from '@web/resource-controller.ts';

export const REFRESH_INTERVAL_MS = 15_000;

export type RefreshClock = {
  after(delayMs: number, run: () => void): () => void;
};

export type AutoRefreshOptions = {
  intervalMs: number;
  clock: RefreshClock;
  visible: () => boolean;
  paused: () => boolean;
  reload: () => Promise<void>;
};

type AutoRefresh = {
  start(): void;
  stop(): void;
  wake(): void;
};

type Reloadable = { resource: Resource<unknown>; reload: () => Promise<void> };

export function isQuiet(resource: Resource<unknown>): boolean {
  return resource.state === 'ready' && !resource.refreshing;
}

export function autoRefreshPaused(resource: Resource<unknown>, interacting: boolean): boolean {
  return interacting || !isQuiet(resource);
}

export function reloadIfQuiet(handle: Reloadable): Promise<void> {
  return isQuiet(handle.resource) ? handle.reload() : Promise.resolve();
}

export function reloadUnlessBusy(handle: Reloadable): Promise<void> {
  const { resource } = handle;
  const busy = resource.state === 'loading' || (resource.state === 'ready' && resource.refreshing);
  return busy ? Promise.resolve() : handle.reload();
}

export function createAutoRefresh(options: AutoRefreshOptions): AutoRefresh {
  let cancel: (() => void) | null = null;
  let running = false;
  let active = false;

  const clear = (): void => {
    cancel?.();
    cancel = null;
  };

  const arm = (): void => {
    clear();
    if (active) cancel = options.clock.after(options.intervalMs, tick);
  };

  const run = async (): Promise<void> => {
    running = true;
    try {
      await options.reload();
    } finally {
      running = false;
      arm();
    }
  };

  function tick(): void {
    cancel = null;
    if (!active || !options.visible()) return;
    if (running || options.paused()) {
      arm();
      return;
    }
    void run();
  }

  return {
    start() {
      if (active) return;
      active = true;
      arm();
    },
    stop() {
      active = false;
      clear();
    },
    wake() {
      if (!active || running || !options.visible()) return;
      clear();
      if (options.paused()) {
        arm();
        return;
      }
      void run();
    },
  };
}
