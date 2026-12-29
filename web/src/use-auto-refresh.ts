import { createAutoRefresh, REFRESH_INTERVAL_MS, type RefreshClock } from '@web/auto-refresh.ts';
import { useEffect, useRef } from 'react';

const browserClock: RefreshClock = {
  after: (delayMs, run) => {
    const timer = window.setTimeout(run, delayMs);
    return () => window.clearTimeout(timer);
  },
};

export function useAutoRefresh({
  reload,
  paused,
  intervalMs = REFRESH_INTERVAL_MS,
}: {
  reload: () => Promise<void>;
  paused: boolean;
  intervalMs?: number;
}): void {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    const refresher = createAutoRefresh({
      intervalMs,
      clock: browserClock,
      visible: () => document.visibilityState === 'visible',
      paused: () => pausedRef.current,
      reload: () => reloadRef.current(),
    });
    const wake = (): void => refresher.wake();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    refresher.start();
    return () => {
      refresher.stop();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [intervalMs]);
}
