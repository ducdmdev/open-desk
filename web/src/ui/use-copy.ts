import { done, failed } from '@web/bar.ts';
import { useEffect, useState } from 'react';

type CopyState = 'idle' | 'copied' | 'failed';

const COPIED = 'Copied.';
export const NOT_COPIED = 'Not copied. Select the text and copy it.';

const RESET_MS = 2_000;

export function useCopy(text: string): { state: CopyState; copy: () => Promise<boolean> } {
  const [state, setState] = useState<CopyState>('idle');

  useEffect(() => {
    if (state === 'idle') return undefined;
    const timer = window.setTimeout(() => setState('idle'), RESET_MS);
    return () => window.clearTimeout(timer);
  }, [state]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setState('failed');
      failed(NOT_COPIED);
      return false;
    }
    setState('copied');
    done(COPIED);
    return true;
  };

  return { state, copy };
}
