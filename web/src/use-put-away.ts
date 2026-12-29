import { ask, busy, done, failed, inTurn, settle } from '@web/bar.ts';
import { describeApiError } from '@web/board-model.ts';
import { forgetQuestion } from '@web/first-run-model.ts';
import { useSession } from '@web/session.tsx';
import { focusHeadingOnceGone } from '@web/use-page-focus.ts';
import { useEffect, useRef } from 'react';

export function usePutAway(onClosed: () => void): (from: Element, holding: boolean) => void {
  const { api } = useSession();
  const dismiss = useRef<(() => void) | null>(null);
  useEffect(() => () => dismiss.current?.(), []);
  const close = async (from: Element): Promise<void> => {
    busy('Saving');
    const result = await api.closeSetup();
    if (result.ok) {
      done('First steps closed for every admin.');
      focusHeadingOnceGone(from);
      onClosed();
      return;
    }
    if (result.error.kind === 'unauthorized') {
      settle();
      return;
    }
    failed(`Not closed. ${describeApiError(result.error)}`, {
      name: 'Try again',
      main: true,
      run: () => inTurn(() => void close(from)),
    });
  };
  return (from, holding) => {
    dismiss.current = ask(
      forgetQuestion(holding),
      { name: 'Close it', run: () => inTurn(() => void close(from)) },
      { name: 'Keep it', main: true, escape: true, run: () => undefined },
    );
  };
}
