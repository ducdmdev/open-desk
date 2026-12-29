import { useRef } from 'react';

export function useAfterClose() {
  const chosen = useRef<(() => void) | null>(null);
  return {
    after: (run: () => void) => () => {
      chosen.current = run;
    },
    onCloseAutoFocus: () => {
      const run = chosen.current;
      chosen.current = null;
      run?.();
    },
  };
}
