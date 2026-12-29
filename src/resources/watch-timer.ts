import { atom } from '@pumped-fn/lite';

export type WatchTimer = { after(ms: number, run: () => void): () => void };

export const watchTimer = atom({
  factory: (): WatchTimer => ({
    after: (ms, run) => {
      const handle = setTimeout(run, ms);
      return () => clearTimeout(handle);
    },
  }),
});
