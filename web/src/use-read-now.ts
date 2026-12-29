import { describeScan, describeSourceError, type ScanView } from '@web/error-sources-model.ts';
import { useSession } from '@web/session.tsx';
import { useState } from 'react';

export function useReadNow(projectKey: string, sourceKey: string, onRead: (view: ScanView) => void) {
  const { api } = useSession();
  const [reading, setReading] = useState(false);
  const [view, setView] = useState<ScanView | null>(null);
  const read = async () => {
    setReading(true);
    setView(null);
    const result = await api.testErrorSource(projectKey, sourceKey);
    setReading(false);
    if (!result.ok && result.error.kind === 'unauthorized') return;
    const found = result.ok ? describeScan(result.data) : { failed: true, lines: [describeSourceError(result.error)] };
    setView(found);
    onRead(found);
  };
  return { reading, view, read };
}
