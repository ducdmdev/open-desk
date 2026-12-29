import { type IngestDeps, ingestEvents, type SanitizedErrorEvent, type TriageRequest } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';

export type SinkOutcome =
  | {
      status: 'ok';
      accepted: number;
      duplicates: number;
      ignored: number;
      rejected: number;
      failed: number;
      needsTriage: TriageRequest[];
      limited?: readonly number[];
    }
  | { status: 'error'; reason: string };

export type EventSink = {
  push(errorSourceKey: string, events: readonly SanitizedErrorEvent[]): Promise<SinkOutcome>;
};

export function dbSink(ports: Omit<IngestDeps, 'access'>): EventSink {
  const deps = { ...ports, access: SYSTEM_ACCESS };
  return {
    push: async (errorSourceKey, events) => {
      const result = await ingestEvents(deps, { errorSourceKey, events });
      if (result.status !== 'ok') return { status: 'error', reason: result.status };
      const limited = result.results.flatMap((item) => (item.status === 'limited' ? [item.index] : []));
      return {
        ...(limited.length === 0 ? {} : { limited }),
        status: 'ok',
        accepted: result.accepted,
        duplicates: result.duplicates,
        ignored: result.ignored,
        rejected: result.rejected.length,
        failed: result.failed,
        needsTriage: result.needsTriage,
      };
    },
  };
}
