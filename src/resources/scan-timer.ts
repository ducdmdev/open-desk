import { atom } from '@pumped-fn/lite';

export type ScanTimer = { after(ms: number, run: () => void): () => void };

export const scanTimer = atom({
  factory: (): ScanTimer => ({
    after: (ms, run) => {
      const handle = setTimeout(run, ms);
      return () => clearTimeout(handle);
    },
  }),
});
