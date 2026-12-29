import type { TriageRequest } from '@desk/domain/ingest.ts';

export type TriageJobTrigger = 'new' | 'regression' | 'manual';

export type TriageJob = {
  ticketKey: string;
  fingerprintId: string | null;
  trigger: TriageJobTrigger;
};

export type TriageQueue = {
  readonly enabled: boolean;
  enqueue(jobs: readonly TriageJob[]): number;
  holds(ticketKey: string): boolean;
  drain(): Promise<void>;
};

export type NeedsTriageHook = (requests: readonly TriageRequest[], errorSourceKey: string) => unknown;

export type TriageQueueOptions = {
  run(job: TriageJob): Promise<unknown>;
  onError(error: unknown, job: TriageJob): void;
  onDropped?: (jobs: TriageJob[]) => void;
  maxPending?: number;
};

export const DEFAULT_MAX_PENDING_TRIAGE = 100;

export const DISABLED_TRIAGE_QUEUE: TriageQueue = {
  enabled: false,
  enqueue: () => 0,
  holds: () => false,
  drain: async () => undefined,
};

export function jobsFromIngest(needsTriage: readonly TriageRequest[]): TriageJob[] {
  return needsTriage.map((request) => ({
    ticketKey: request.ticketKey,
    fingerprintId: request.fingerprintId,
    trigger: request.trigger,
  }));
}

export function createTriageQueue(options: TriageQueueOptions): TriageQueue {
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING_TRIAGE;
  const pending: TriageJob[] = [];
  let worker: Promise<void> | null = null;
  let running: TriageJob | null = null;
  const waits = (ticketKey: string): boolean => pending.some((waiting) => waiting.ticketKey === ticketKey);

  const work = async (): Promise<void> => {
    for (let job = pending.shift(); job !== undefined; job = pending.shift()) {
      running = job;
      await Promise.resolve();
      try {
        await options.run(job);
      } catch (error) {
        options.onError(error, job);
      }
      running = null;
    }
  };

  const start = (): void => {
    if (worker !== null || pending.length === 0) return;
    worker = work().finally(() => {
      worker = null;
      start();
    });
  };

  return {
    enabled: true,
    enqueue(jobs) {
      let queued = 0;
      const dropped: TriageJob[] = [];
      for (const job of jobs) {
        if (waits(job.ticketKey)) continue;
        if (job.trigger === 'manual' && running?.ticketKey === job.ticketKey) continue;
        if (pending.length >= maxPending) {
          dropped.push(job);
          continue;
        }
        pending.push(job);
        queued += 1;
      }
      if (dropped.length > 0) options.onDropped?.(dropped);
      start();
      return queued;
    },
    holds(ticketKey) {
      return running?.ticketKey === ticketKey || waits(ticketKey);
    },
    async drain() {
      while (worker !== null) await worker;
    },
  };
}
