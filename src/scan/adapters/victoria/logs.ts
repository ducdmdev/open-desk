import type { ErrorEvent } from '@desk/domain/ingest.ts';
import { otelLogEvent } from '@desk/domain/otel-events.ts';
import type { VictoriaHttp, VictoriaLogRecord } from '@desk/resources/victoria-http.ts';
import { victoriaError } from '@desk/scan/adapters/victoria/failure.ts';
import type { VictoriaLimits } from '@desk/scan/adapters/victoria/limits.ts';
import type { VictoriaTarget } from '@desk/scan/adapters/victoria/settings.ts';
import { floorToMillisecond, type Instant, rawDigest, type SourceReader } from '@desk/scan/source.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { logField } from '@desk/utilities/log-record.ts';
import { LOGS_ERROR_FILTER, logsScope } from '@desk/utilities/logsql.ts';
import { textDigest } from '@desk/utilities/storable-text.ts';
import { z } from 'zod';

const IsoTime = z.iso.datetime({ offset: true });

export function logsFilter(target: VictoriaTarget): string {
  return `${logsScope(target)} ${LOGS_ERROR_FILTER}`;
}

function streamOf(record: VictoriaLogRecord): string {
  return logField(record, '_stream_id') ?? textDigest(logField(record, '_stream') ?? '').slice(0, 40);
}

function recordTime(record: VictoriaLogRecord): string | null {
  const time = logField(record, '_time');
  return time !== null && IsoTime.safeParse(time).success ? time : null;
}

export function logRecordsToEvents(
  records: readonly VictoriaLogRecord[],
  ordinals: Map<string, number> = new Map(),
): { events: ErrorEvent[]; skipped: number } {
  const events: ErrorEvent[] = [];
  let skipped = 0;
  for (const record of records) {
    const time = recordTime(record);
    if (time === null) {
      skipped += 1;
      continue;
    }
    const digest = rawDigest(record);
    const identity = `logs|${streamOf(record)}|${time}|${digest.slice(0, 16)}`;
    const ordinal = (ordinals.get(identity) ?? 0) + 1;
    ordinals.set(identity, ordinal);
    events.push(
      otelLogEvent(record, {
        source: 'logs',
        naturalKey: `${identity}|${ordinal}`,
        rawDigest: digest,
        occurredAt: time,
      }),
    );
  }
  return { events, skipped };
}

type PageTail = { last: Instant; atLast: number };

function pageTail(clock: DateUtility, records: readonly VictoriaLogRecord[]): PageTail | null {
  let last: Instant | null = null;
  let atLast = 0;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    const time = record === undefined ? null : recordTime(record);
    if (time === null) continue;
    const instant = clock.parseIso(time);
    if (last === null) last = instant;
    if (!instant.equals(last)) break;
    atLast += 1;
  }
  return last === null ? null : { last, atLast };
}

export function createLogsReader(
  deps: { victoria: Pick<VictoriaHttp, 'queryLogs'>; clock: DateUtility },
  target: VictoriaTarget,
  limits: VictoriaLimits,
): SourceReader | null {
  const baseUrl = target.logsUrl ?? null;
  if (baseUrl === null) return null;
  const query = logsFilter(target);
  return async function* readLogs(window) {
    const end = window.to.toString();
    const forwardFrom = window.from.epochNanoseconds;
    const ordinals = new Map<string, number>();
    let start = window.replayFrom;
    let offset = 0;
    let replayPages = 0;
    let forwardPages = 0;
    let replayCut = false;
    while (true) {
      if (start.epochNanoseconds >= window.to.epochNanoseconds) {
        yield { status: 'page', events: [], skipped: 0, truncated: replayCut, coveredUntil: window.to };
        return;
      }
      const replaying = start.epochNanoseconds < forwardFrom;
      if (replaying && replayPages >= limits.logReplayMaxPages) {
        start = window.from;
        offset = 0;
        replayCut = true;
        continue;
      }
      if (!replaying && forwardPages >= limits.logMaxPages) return;
      if (replaying) replayPages += 1;
      else forwardPages += 1;

      const result = await deps.victoria.queryLogs({
        baseUrl,
        query,
        start: start.toString(),
        end,
        offset,
        limit: limits.logPageLimit,
      });
      if (result.status === 'error') {
        yield { status: 'error', error: victoriaError(result) };
        return;
      }
      const { events, skipped } = logRecordsToEvents(result.data, ordinals);
      if (result.data.length < limits.logPageLimit) {
        yield { status: 'page', events, skipped, truncated: replayCut, coveredUntil: window.to };
        return;
      }
      const tail = pageTail(deps.clock, result.data);
      if (tail === null) {
        yield { status: 'error', error: 'victoria_invalid_response' };
        return;
      }
      const coveredUntil = tail.last.epochNanoseconds >= forwardFrom ? floorToMillisecond(deps.clock, tail.last) : null;
      yield { status: 'page', events, skipped, truncated: true, coveredUntil };
      offset = tail.last.equals(start) ? offset + tail.atLast : tail.atLast;
      start = tail.last;
    }
  };
}
