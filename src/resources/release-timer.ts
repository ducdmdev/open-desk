import { atom } from '@pumped-fn/lite';

export type ReleaseTimer = { after(ms: number, run: () => void): () => void };

export const releaseTimer = atom({
  factory: (): ReleaseTimer => ({
    after: (ms, run) => {
      const handle = setTimeout(run, ms);
      return () => clearTimeout(handle);
    },
  }),
});
