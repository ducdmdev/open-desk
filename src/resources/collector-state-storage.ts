import { open, readFile, rename as renameFile, rm } from 'node:fs/promises';
import { atom } from '@pumped-fn/lite';

export type CollectorStateStorage = {
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
};

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export const collectorStateStorage = atom({
  factory: (): CollectorStateStorage => ({
    readText: async (path) => {
      try {
        return await readFile(path, 'utf8');
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    writeText: async (path, content) => {
      const handle = await open(path, 'w', 0o600);
      try {
        await handle.writeFile(content, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    rename: (from, to) => renameFile(from, to),
    remove: (path) => rm(path, { force: true }),
  }),
});
