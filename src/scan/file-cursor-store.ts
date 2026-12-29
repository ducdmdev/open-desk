import { join } from 'node:path';
import type { CursorView } from '@desk/domain/error-sources.ts';
import { streamNameInput } from '@desk/domain/source-kinds.ts';
import type { CollectorStateStorage } from '@desk/resources/collector-state-storage.ts';
import type { CursorStore } from '@desk/scan/cursor.ts';
import { compareOrdered, floorToMillisecond, type Instant } from '@desk/scan/source.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { z } from 'zod';

export const COLLECTOR_STATE_FILE = 'collector-state.json';

const TEMPORARY_SUFFIX = '.tmp';
const PROBE_FILE = '.collector-state-probe';
const STATE_VERSION = 1;
const MAX_ERROR_LENGTH = 200;

const EntrySchema = z.object({
  errorSourceKey: z.string().nonempty(),
  source: streamNameInput,
  watermarkAt: z.iso.datetime().nullable(),
  lastRunAt: z.iso.datetime().nullable(),
  lastError: z.string().max(MAX_ERROR_LENGTH).nullable(),
  seenKeys: z.array(z.string()),
});

const StateFileSchema = z.object({ version: z.literal(STATE_VERSION), entries: z.array(EntrySchema) });

type Entry = z.infer<typeof EntrySchema>;

export type FileCursorStoreDeps = {
  storage: CollectorStateStorage;
  directory: string;
  clock: DateUtility;
  log?: LogUtility;
};

export type FileCursorStore = CursorStore & { cursorViews(errorSourceKey: string): Promise<CursorView[]> };

export type StateDirectoryCheck = { status: 'ok' } | { status: 'failed'; code: string };

function parseState(text: string): Entry[] | null {
  try {
    const parsed = StateFileSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.entries : null;
  } catch {
    return null;
  }
}

function systemCode(error: unknown): string | null {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code;
  return null;
}

function laterInstant(a: Instant | null, b: Instant | null): Instant | null {
  if (a === null) return b;
  if (b === null) return a;
  return a.epochNanoseconds >= b.epochNanoseconds ? a : b;
}

function isEntryOf(errorSourceKey: string, source: Entry['source']): (entry: Entry) => boolean {
  return (entry) => entry.errorSourceKey === errorSourceKey && entry.source === source;
}

function compareEntries(a: Entry, b: Entry): number {
  const byErrorSource = compareOrdered(a.errorSourceKey, b.errorSourceKey);
  return byErrorSource !== 0 ? byErrorSource : compareOrdered(a.source, b.source);
}

function withEntry(entries: readonly Entry[], next: Entry): Entry[] {
  return [...entries.filter((entry) => !isEntryOf(next.errorSourceKey, next.source)(entry)), next].sort(compareEntries);
}

async function replaceFile(storage: CollectorStateStorage, target: string, content: string): Promise<void> {
  const temporary = `${target}${TEMPORARY_SUFFIX}`;
  try {
    await storage.writeText(temporary, content);
    await storage.rename(temporary, target);
  } catch (error) {
    await storage.remove(temporary).catch(() => undefined);
    throw error;
  }
}

export async function checkStateDirectoryWritable(
  storage: CollectorStateStorage,
  directory: string,
): Promise<StateDirectoryCheck> {
  const probe = join(directory, PROBE_FILE);
  try {
    await replaceFile(storage, probe, '{}');
    await storage.remove(probe);
    return { status: 'ok' };
  } catch (error) {
    return { status: 'failed', code: systemCode(error) ?? 'write_failed' };
  }
}

export function fileCursorStore(deps: FileCursorStoreDeps): FileCursorStore {
  const file = join(deps.directory, COLLECTOR_STATE_FILE);
  let cached: Entry[] | null = null;
  let tail: Promise<unknown> = Promise.resolve();

  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = tail.then(operation);
    tail = run.catch(() => undefined);
    return run;
  };

  const readFromDisk = async (): Promise<Entry[]> => {
    let text: string | null;
    try {
      text = await deps.storage.readText(file);
    } catch (error) {
      deps.log?.error('desk collector state file is unusable', {
        'error.source': 'collector.state',
        code: 'state_unreadable',
        errno: systemCode(error) ?? 'read_failed',
      });
      return [];
    }
    if (text === null) return [];
    const entries = parseState(text);
    if (entries === null) {
      deps.log?.error('desk collector state file is unusable', {
        'error.source': 'collector.state',
        code: 'state_invalid',
      });
      return [];
    }
    return entries;
  };

  const entries = async (): Promise<Entry[]> => {
    cached ??= await readFromDisk();
    return cached;
  };

  const commit = async (next: Entry[]): Promise<void> => {
    await replaceFile(deps.storage, file, JSON.stringify({ version: STATE_VERSION, entries: next }));
    cached = next;
  };

  const stamp = (at: Instant): string => floorToMillisecond(deps.clock, at).toString();

  return {
    load: (errorSourceKey, source) =>
      serial(async () => {
        const current = (await entries()).find(isEntryOf(errorSourceKey, source));
        if (current === undefined) return { watermarkAt: null, seenKeys: [] };
        return {
          watermarkAt: current.watermarkAt === null ? null : deps.clock.parseIso(current.watermarkAt),
          seenKeys: [...current.seenKeys],
        };
      }),
    advance: (errorSourceKey, source, input) =>
      serial(async () => {
        const all = await entries();
        const current = all.find(isEntryOf(errorSourceKey, source));
        const stored =
          current === undefined || current.watermarkAt === null ? null : deps.clock.parseIso(current.watermarkAt);
        const incoming = input.watermarkAt === null ? null : floorToMillisecond(deps.clock, input.watermarkAt);
        await commit(
          withEntry(all, {
            errorSourceKey,
            source,
            watermarkAt: laterInstant(stored, incoming)?.toString() ?? null,
            lastRunAt: stamp(input.at),
            lastError: null,
            seenKeys: [...input.seenKeys],
          }),
        );
      }),
    recordError: (errorSourceKey, source, input) =>
      serial(async () => {
        const all = await entries();
        const current = all.find(isEntryOf(errorSourceKey, source));
        await commit(
          withEntry(all, {
            errorSourceKey,
            source,
            watermarkAt: current?.watermarkAt ?? null,
            lastRunAt: stamp(input.at),
            lastError: input.error.slice(0, MAX_ERROR_LENGTH),
            seenKeys: current?.seenKeys ?? [],
          }),
        );
      }),
    cursorViews: (errorSourceKey) =>
      serial(async () =>
        (await entries())
          .filter((entry) => entry.errorSourceKey === errorSourceKey)
          .map((entry) => ({
            source: entry.source,
            watermarkAt: entry.watermarkAt,
            lastRunAt: entry.lastRunAt,
            lastError: entry.lastError,
            seenKeys: entry.seenKeys.length,
          })),
      ),
  };
}
