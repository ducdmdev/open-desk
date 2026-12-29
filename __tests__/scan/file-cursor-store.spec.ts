import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CollectorStateStorage, collectorStateStorage } from '@desk/resources/collector-state-storage.ts';
import {
  COLLECTOR_STATE_FILE,
  checkStateDirectoryWritable,
  type FileCursorStore,
  fileCursorStore,
} from '@desk/scan/file-cursor-store.ts';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { createScope } from '@pumped-fn/lite';
import { recordingLog } from '@tests/fixtures/log.ts';
import { describe, expect, test } from 'vitest';

type Harness = {
  directory: string;
  clock: DateUtility;
  storage: CollectorStateStorage;
  open(options?: { storage?: CollectorStateStorage; log?: LogUtility }): FileCursorStore;
};

async function withDirectory(run: (harness: Harness) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'desk-file-cursors-'));
  const scope = createScope();
  try {
    const clock = await scope.resolve(dateUtility);
    const storage = await scope.resolve(collectorStateStorage);
    await run({
      directory,
      clock,
      storage,
      open: (options = {}) =>
        fileCursorStore({
          storage: options.storage ?? storage,
          directory,
          clock,
          ...(options.log === undefined ? {} : { log: options.log }),
        }),
    });
  } finally {
    await scope.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}

const STATE_PATH = (directory: string) => join(directory, COLLECTOR_STATE_FILE);

describe('fileCursorStore', () => {
  test.concurrent('a new store over the same directory resumes where the last one stopped', async () => {
    await withDirectory(async ({ clock, open }) => {
      const at = (iso: string) => clock.parseIso(iso);
      const first = open();
      await first.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a', '2:b'],
        at: at('2026-11-13T08:10:01Z'),
      });
      await first.recordError('dev', 'traces', { error: 'victoria_network_error', at: at('2026-11-13T08:11:00Z') });

      const restarted = open();
      const logs = await restarted.load('dev', 'logs');
      expect(logs.watermarkAt?.toString()).toBe('2026-11-13T08:10:00Z');
      expect(logs.seenKeys).toEqual(['1:a', '2:b']);
      expect(await restarted.cursorViews('dev')).toEqual([
        {
          source: 'logs',
          watermarkAt: '2026-11-13T08:10:00Z',
          lastRunAt: '2026-11-13T08:10:01Z',
          lastError: null,
          seenKeys: 2,
        },
        {
          source: 'traces',
          watermarkAt: null,
          lastRunAt: '2026-11-13T08:11:00Z',
          lastError: 'victoria_network_error',
          seenKeys: 0,
        },
      ]);
    });
  });

  test.concurrent('a missing file is a first scan and logs nothing', async () => {
    await withDirectory(async ({ open }) => {
      const recorded = recordingLog();
      const store = open({ log: recorded.log });

      expect(await store.load('dev', 'logs')).toEqual({ watermarkAt: null, seenKeys: [] });
      expect(await store.cursorViews('dev')).toEqual([]);
      expect(recorded.lines).toEqual([]);
    });
  });

  test.concurrent('two advances started together are both stored', async () => {
    await withDirectory(async ({ clock, open }) => {
      const at = (iso: string) => clock.parseIso(iso);
      const store = open();

      await Promise.all([
        store.advance('dev', 'logs', {
          watermarkAt: at('2026-11-13T08:10:00Z'),
          seenKeys: ['l:1'],
          at: at('2026-11-13T08:10:01Z'),
        }),
        store.advance('dev', 'traces', {
          watermarkAt: at('2026-11-13T08:11:00Z'),
          seenKeys: ['t:1'],
          at: at('2026-11-13T08:11:01Z'),
        }),
      ]);

      const restarted = open();
      expect((await restarted.load('dev', 'logs')).seenKeys).toEqual(['l:1']);
      expect((await restarted.load('dev', 'traces')).seenKeys).toEqual(['t:1']);
    });
  });
});

describe('fileCursorStore atomic write', () => {
  test.concurrent('a rename that fails leaves the previous state readable and the store unchanged', async () => {
    await withDirectory(async ({ directory, clock, storage, open }) => {
      const at = (iso: string) => clock.parseIso(iso);
      await open().advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a'],
        at: at('2026-11-13T08:10:01Z'),
      });
      const before = await readFile(STATE_PATH(directory), 'utf8');

      const crashing = open({
        storage: {
          ...storage,
          rename: async () => {
            throw new Error('killed between write and rename');
          },
        },
      });
      await expect(
        crashing.advance('dev', 'logs', {
          watermarkAt: at('2026-11-13T08:20:00Z'),
          seenKeys: ['2:b'],
          at: at('2026-11-13T08:20:01Z'),
        }),
      ).rejects.toThrow('killed between write and rename');

      expect(await readFile(STATE_PATH(directory), 'utf8')).toBe(before);
      expect((await crashing.load('dev', 'logs')).seenKeys).toEqual(['1:a']);
      const restarted = open();
      const logs = await restarted.load('dev', 'logs');
      expect(logs.watermarkAt?.toString()).toBe('2026-11-13T08:10:00Z');
      expect(logs.seenKeys).toEqual(['1:a']);
      expect(await readdir(directory)).toEqual([COLLECTOR_STATE_FILE]);
    });
  });

  test.concurrent('a partial temporary file left by a killed process is ignored and then replaced', async () => {
    await withDirectory(async ({ directory, clock, open }) => {
      const at = (iso: string) => clock.parseIso(iso);
      await open().advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a'],
        at: at('2026-11-13T08:10:01Z'),
      });
      await writeFile(join(directory, `${COLLECTOR_STATE_FILE}.tmp`), '{"version":1,"entries":[{"errorSourceKey":"de');

      const recorded = recordingLog();
      const restarted = open({ log: recorded.log });
      expect((await restarted.load('dev', 'logs')).seenKeys).toEqual(['1:a']);
      expect(recorded.lines).toEqual([]);

      await restarted.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:20:00Z'),
        seenKeys: ['2:b'],
        at: at('2026-11-13T08:20:01Z'),
      });
      expect((await open().load('dev', 'logs')).seenKeys).toEqual(['2:b']);
      expect(await readdir(directory)).toEqual([COLLECTOR_STATE_FILE]);
    });
  });
});

describe('fileCursorStore with a file it cannot use', () => {
  const unusable: { name: string; code: string; prepare(directory: string): Promise<void> }[] = [
    {
      name: 'text that is not JSON',
      code: 'state_invalid',
      prepare: (directory) => writeFile(STATE_PATH(directory), '{"version":1,"entries":[{"errorSourceK'),
    },
    {
      name: 'JSON of the wrong shape',
      code: 'state_invalid',
      prepare: (directory) =>
        writeFile(
          STATE_PATH(directory),
          JSON.stringify({
            version: 1,
            entries: [
              {
                errorSourceKey: 'dev',
                source: 'logs',
                watermarkAt: 'yesterday',
                lastRunAt: null,
                lastError: null,
                seenKeys: [],
              },
            ],
          }),
        ),
    },
    {
      name: 'a version this code does not know',
      code: 'state_invalid',
      prepare: (directory) => writeFile(STATE_PATH(directory), JSON.stringify({ version: 2, entries: [] })),
    },
    {
      name: 'a path that cannot be read as a file',
      code: 'state_unreadable',
      prepare: (directory) => mkdir(STATE_PATH(directory)),
    },
  ];

  test.each(unusable)('$name is a first scan with exactly one error line', async ({ code, prepare }) => {
    await withDirectory(async ({ directory, open }) => {
      await prepare(directory);
      const recorded = recordingLog();
      const store = open({ log: recorded.log });

      expect(await store.load('dev', 'logs')).toEqual({ watermarkAt: null, seenKeys: [] });
      expect(await store.load('dev', 'traces')).toEqual({ watermarkAt: null, seenKeys: [] });
      expect(await store.cursorViews('dev')).toEqual([]);

      expect(
        recorded.lines.map((line) => [line.level, line.attributes?.['error.source'], line.attributes?.code]),
      ).toEqual([['error', 'collector.state', code]]);
    });
  });

  test.concurrent('the next advance replaces a corrupt file with a valid one', async () => {
    await withDirectory(async ({ directory, clock, open }) => {
      await writeFile(STATE_PATH(directory), 'garbage');
      const recorded = recordingLog();
      const store = open({ log: recorded.log });
      await store.load('dev', 'logs');

      await store.advance('dev', 'logs', {
        watermarkAt: clock.parseIso('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a'],
        at: clock.parseIso('2026-11-13T08:10:01Z'),
      });

      const afterRestart = recordingLog();
      const restarted = open({ log: afterRestart.log });
      const logs = await restarted.load('dev', 'logs');
      expect(logs.watermarkAt?.toString()).toBe('2026-11-13T08:10:00Z');
      expect(logs.seenKeys).toEqual(['1:a']);
      expect(JSON.parse(await readFile(STATE_PATH(directory), 'utf8'))).toMatchObject({ version: 1 });
      expect(recorded.lines).toHaveLength(1);
      expect(afterRestart.lines).toEqual([]);
    });
  });

  test.concurrent('what an error line names never includes the file content', async () => {
    await withDirectory(async ({ directory, open }) => {
      await writeFile(STATE_PATH(directory), 'patient Jane Doe, KVNR A123456789');
      const recorded = recordingLog();

      await open({ log: recorded.log }).load('dev', 'logs');

      expect(JSON.stringify(recorded.lines)).not.toContain('Jane Doe');
      expect(JSON.stringify(recorded.lines)).not.toContain('A123456789');
    });
  });
});

describe('checkStateDirectoryWritable', () => {
  test.concurrent('passes for a writable directory and leaves nothing behind', async () => {
    await withDirectory(async ({ directory, storage }) => {
      expect(await checkStateDirectoryWritable(storage, directory)).toEqual({ status: 'ok' });
      expect(await readdir(directory)).toEqual([]);
    });
  });

  test.concurrent('does not touch an existing state file', async () => {
    await withDirectory(async ({ directory, clock, storage, open }) => {
      await open().advance('dev', 'logs', {
        watermarkAt: clock.parseIso('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a'],
        at: clock.parseIso('2026-11-13T08:10:01Z'),
      });
      const before = await readFile(STATE_PATH(directory), 'utf8');

      expect(await checkStateDirectoryWritable(storage, directory)).toEqual({ status: 'ok' });

      expect(await readFile(STATE_PATH(directory), 'utf8')).toBe(before);
      expect(await readdir(directory)).toEqual([COLLECTOR_STATE_FILE]);
    });
  });

  test.concurrent('fails closed with the system error code for a directory that does not exist', async () => {
    await withDirectory(async ({ directory, storage }) => {
      expect(await checkStateDirectoryWritable(storage, join(directory, 'missing'))).toEqual({
        status: 'failed',
        code: 'ENOENT',
      });
    });
  });

  test.concurrent('fails closed when the storage refuses to write, without echoing its message', async () => {
    await withDirectory(async ({ directory, storage }) => {
      const refusing: CollectorStateStorage = {
        ...storage,
        writeText: async () => {
          throw new Error('disk full for /secret/path');
        },
      };
      expect(await checkStateDirectoryWritable(refusing, directory)).toEqual({
        status: 'failed',
        code: 'write_failed',
      });
    });
  });
});
