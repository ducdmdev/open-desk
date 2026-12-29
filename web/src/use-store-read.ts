import type { ApiError } from '@web/api.ts';
import { describeScan, describeSourceError, type ScanView } from '@web/error-sources-model.ts';
import { useSession } from '@web/session.tsx';
import { useCallback, useEffect, useRef, useState } from 'react';

const BUSY_MS = 2_000;
const BUSY_TRIES = 30;

export type StoreRead = { reading: boolean; view: ScanView | null; read: () => void };

type Held = { source: string; reading: boolean; view: ScanView | null };

const busyReading = (error: ApiError) => error.kind === 'request_failed' && error.code === 'scan_in_progress';

export function useStoreRead(
  project: string | null,
  source: string | null,
  wanted: boolean,
  onRead: () => void,
): StoreRead {
  const { api } = useSession();
  const [held, setHeld] = useState<Held | null>(null);
  const alive = useRef(true);
  const done = useRef(onRead);
  done.current = onRead;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const read = useCallback(() => {
    if (project === null || source === null) return;
    const attempt = async (tries: number): Promise<void> => {
      const result = await api.testErrorSource(project, source);
      if (!alive.current) return;
      if (!result.ok && result.error.kind === 'unauthorized') {
        setHeld({ source, reading: false, view: null });
        return;
      }
      if (!result.ok && busyReading(result.error) && tries < BUSY_TRIES) {
        await new Promise((later) => setTimeout(later, BUSY_MS));
        if (alive.current) await attempt(tries + 1);
        return;
      }
      const view = result.ok ? describeScan(result.data) : { failed: true, lines: [describeSourceError(result.error)] };
      setHeld({ source, reading: false, view });
      done.current();
    };
    setHeld({ source, reading: true, view: null });
    void attempt(0);
  }, [api, project, source]);

  const started = useRef<string | null>(null);
  useEffect(() => {
    if (!wanted || source === null || started.current === source) return;
    started.current = source;
    read();
  }, [wanted, source, read]);

  const mine = held !== null && held.source === source ? held : null;
  return { reading: mine?.reading ?? false, view: mine?.view ?? null, read };
}
