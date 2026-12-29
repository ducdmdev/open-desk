import { atom } from '@pumped-fn/lite';

export type IssueTimer = { after(ms: number, run: () => void): () => void };

export const issueTimer = atom({
  factory: (): IssueTimer => ({
    after: (ms, run) => {
      const handle = setTimeout(run, ms);
      return () => clearTimeout(handle);
    },
  }),
});
