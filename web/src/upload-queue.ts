import { type AttachmentLimits, checkUpload } from '@web/attachments-model.ts';
import { count, number } from '@web/say.ts';
import { Temporal } from 'temporal-polyfill';

type QueuedFile = { name: string; size: number; type: string };

type UploadRules<F> = { limits: AttachmentLimits; count: number; wrong?: ReadonlyMap<F, string> };

export type Refused<F = File> = { file: F; why: string };

export function sortUploads<F extends QueuedFile>(
  files: readonly F[],
  { limits, count: held, wrong }: UploadRules<F>,
): { fits: F[]; refused: Refused<F>[] } {
  const fits: F[] = [];
  const refused: Refused<F>[] = [];
  for (const file of files) {
    const why = checkUpload(file, limits, held + fits.length) ?? wrong?.get(file) ?? null;
    if (why === null) fits.push(file);
    else refused.push({ file, why });
  }
  return { fits, refused };
}

export function patientQuestion(names: readonly string[]): string {
  return names.length === 1 ? `Does ${names[0]} show patient data?` : 'Do these files show patient data?';
}

export function leftQuestion(files: number): string {
  return `${count(files, 'file')} ${files === 1 ? 'is' : 'are'} not added. Leave?`;
}

export function notConfirmed<F>(file: F): Left<F> {
  return { file, confirmed: false, problem: 'Not confirmed.', again: true };
}

export type Upload<F> = {
  id: number;
  file: F;
  confirmed: boolean;
  state: 'waiting' | 'sending' | 'failed';
  problem: string | null;
  again: boolean;
};

export type Failure = { problem: string; again: boolean };

export type Left<F> = { file: F; confirmed: boolean; problem: string; again: boolean };

export type Finished = { added: readonly string[]; refused: number; failed: number };

function counted(amount: number, rest: string, first: boolean): string {
  return `${first ? count(amount, 'file') : number(amount)} ${rest}`;
}

export function uploadSentence({ added, refused, failed }: Finished): string {
  if (refused === 0 && failed === 0) {
    return added.length === 1 ? `${added[0]} added.` : `${count(added.length, 'file')} added.`;
  }
  const parts: [number, string][] = [
    [added.length, 'added'],
    [refused, 'refused'],
    [failed, 'not added'],
  ];
  const said = parts.filter(([amount]) => amount > 0).map(([amount, rest], at) => counted(amount, rest, at === 0));
  return `${said.join(', ')}.`;
}

type UploadQueue<F> = {
  add(files: readonly F[], confirmed: boolean): void;
  refuse(files: readonly Refused<F>[]): () => void;
  fail(files: readonly Left<F>[]): void;
  retry(id: number): void;
  cancel(id: number): void;
  forget(said: (problem: string | null) => boolean): void;
  state(): readonly Upload<F>[];
  subscribe(listener: () => void): () => void;
};

type Send<F> = (file: F, confirmed: boolean, signal: AbortSignal) => Promise<Failure | null>;

export function createUploadQueue<F extends QueuedFile>(
  send: Send<F>,
  finished: (batch: Finished) => void,
): UploadQueue<F> {
  const listeners = new Set<() => void>();
  let items: readonly Upload<F>[] = [];
  let added: string[] = [];
  let refused = 0;
  let failed = 0;
  let next = 0;
  let running: { id: number; abort: AbortController } | null = null;

  const publish = (changed: readonly Upload<F>[]): void => {
    items = changed;
    for (const listener of [...listeners]) listener();
  };

  const change = (id: number, over: Partial<Upload<F>>) =>
    publish(items.map((item) => (item.id === id ? { ...item, ...over } : item)));

  const report = (): void => {
    if (added.length + refused + failed === 0 || items.some((item) => item.state !== 'failed')) return;
    const batch = { added, refused, failed };
    added = [];
    refused = 0;
    failed = 0;
    finished(batch);
  };

  const held = (entries: readonly Omit<Upload<F>, 'id' | 'state'>[]): Upload<F>[] =>
    entries.map((entry) => {
      next += 1;
      return { ...entry, id: next, state: 'failed' as const };
    });

  const settle = (id: number, failure: Failure | null): void => {
    if (running?.id !== id) return;
    running = null;
    const item = items.find((found) => found.id === id);
    if (item !== undefined && failure === null) {
      added.push(item.file.name);
      publish(items.filter((found) => found.id !== id));
    } else if (item !== undefined && failure !== null) {
      if (failure.again) failed += 1;
      else refused += 1;
      change(id, { state: 'failed', ...failure });
    }
    pump();
    report();
  };

  function pump(): void {
    if (running !== null) return;
    const item = items.find((found) => found.state === 'waiting');
    if (item === undefined) return;
    const abort = new AbortController();
    running = { id: item.id, abort };
    change(item.id, { state: 'sending', problem: null });
    void send(item.file, item.confirmed, abort.signal).then((failure) => settle(item.id, failure));
  }

  return {
    add(files, confirmed) {
      const queued = files.map((file) => {
        next += 1;
        return { id: next, file, confirmed, state: 'waiting' as const, problem: null, again: false };
      });
      publish([...items, ...queued]);
      pump();
    },
    refuse(files) {
      const lines = files.map(({ file, why }) => ({ file, confirmed: false, problem: why, again: false }));
      if (lines.length > 0) publish([...items, ...held(lines)]);
      return () => {
        refused += files.length;
        report();
      };
    },
    fail(files) {
      if (files.length === 0) return;
      publish([...items, ...held(files)]);
    },
    retry(id) {
      change(id, { state: 'waiting', problem: null });
      pump();
    },
    cancel(id) {
      publish(items.filter((item) => item.id !== id));
      if (running?.id === id) {
        running.abort.abort();
        running = null;
      }
      pump();
      report();
    },
    forget(said) {
      publish(items.map((item) => (said(item.problem) ? { ...item, problem: null } : item)));
    },
    state: () => items,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function pastedFiles<F>(data: { files: ArrayLike<F>; types: readonly string[] } | null, intoText: boolean): F[] {
  if (data === null) return [];
  const files = Array.from(data.files);
  return intoText && data.types.includes('text/plain') ? [] : files;
}

function two(value: number): string {
  return String(value).padStart(2, '0');
}

export function screenshotName(name: string, iso: string, timeZone: string): string {
  const pasted = /^image\.(?<extension>png|jpe?g|gif|webp)$/i.exec(name)?.groups?.extension;
  if (pasted === undefined) return name;
  const at = Temporal.Instant.from(iso).toZonedDateTimeISO(timeZone);
  const clock = `${two(at.hour)}.${two(at.minute)}.${two(at.second)}`;
  return `screenshot ${at.toPlainDate()} ${clock}.${pasted.toLowerCase()}`;
}
