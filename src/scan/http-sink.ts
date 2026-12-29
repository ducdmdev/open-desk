import type { SanitizedErrorEvent } from '@desk/domain/ingest.ts';
import {
  type IngestBatch,
  type StructuredDeps,
  type StructuredRejection,
  toStructuredEvent,
} from '@desk/domain/structured-event.ts';
import type { StructuredErrorEvent } from '@desk/domain/structured-wire.ts';
import type { CentralTransport } from '@desk/resources/central-transport.ts';
import type { EventSink, SinkOutcome } from '@desk/scan/sink.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { z } from 'zod';

export const EVENTS_PATH = '/api/ingest/events';
const REFUSAL_STATUSES = [401, 403, 409];

const count = z.number().int().nonnegative();
const IngestAnswerSchema = z.object({
  accepted: count,
  duplicates: count,
  ignored: count,
  failed: count,
  rejected: z.array(z.unknown()),
  results: z.array(z.object({ index: count, status: z.string() })).nullish(),
});

type IngestAnswer = z.infer<typeof IngestAnswerSchema>;
type Counted = Extract<SinkOutcome, { status: 'ok' }>;
type Attempt = SinkOutcome | { status: 'too_large' };

const NOTHING_STORED: IngestAnswer = { accepted: 0, duplicates: 0, ignored: 0, failed: 0, rejected: [] };

export type HttpSinkDeps = {
  transport: CentralTransport;
  log?: LogUtility;
  onRefused?: (httpStatus: number) => void;
} & ({ payload: 'redacted' } | ({ payload: 'structured' } & StructuredDeps));

function withLimited(indices: readonly number[]): Pick<Counted, 'limited'> {
  return indices.length === 0 ? {} : { limited: indices };
}

function limitedIn(answer: IngestAnswer): number[] {
  return (answer.results ?? []).flatMap((item) => (item.status === 'limited' ? [item.index] : []));
}

function counted(answer: IngestAnswer): Counted {
  return {
    ...withLimited(limitedIn(answer)),
    status: 'ok',
    accepted: answer.accepted,
    duplicates: answer.duplicates,
    ignored: answer.ignored,
    rejected: answer.rejected.length,
    failed: answer.failed,
    needsTriage: [],
  };
}

function sum(first: Counted, second: Counted, firstLength: number): Counted {
  return {
    ...withLimited([...(first.limited ?? []), ...(second.limited ?? []).map((index) => index + firstLength)]),
    status: 'ok',
    accepted: first.accepted + second.accepted,
    duplicates: first.duplicates + second.duplicates,
    ignored: first.ignored + second.ignored,
    rejected: first.rejected + second.rejected,
    failed: first.failed + second.failed,
    needsTriage: [],
  };
}

function halves(batch: IngestBatch): [IngestBatch, IngestBatch] {
  const middle = Math.ceil(batch.events.length / 2);
  return batch.payload === 'structured'
    ? [
        { payload: 'structured', events: batch.events.slice(0, middle) },
        { payload: 'structured', events: batch.events.slice(middle) },
      ]
    : [
        { payload: 'redacted', events: batch.events.slice(0, middle) },
        { payload: 'redacted', events: batch.events.slice(middle) },
      ];
}

type Narrowed = { batch: IngestBatch; origins: number[]; notSent: Record<StructuredRejection, number> };

const NOTHING_REFUSED: Record<StructuredRejection, number> = { not_sanitisable: 0, service_not_configured: 0 };

type Tally = { rejectedByDesk: number };

export function httpSink(deps: HttpSinkDeps): EventSink {
  const narrow = (events: readonly SanitizedErrorEvent[]): Narrowed => {
    if (deps.payload === 'redacted') {
      return { batch: { payload: 'redacted', events }, origins: [...events.keys()], notSent: NOTHING_REFUSED };
    }
    const sendable: StructuredErrorEvent[] = [];
    const origins: number[] = [];
    const notSent = { ...NOTHING_REFUSED };
    for (const [index, event] of events.entries()) {
      const outcome = toStructuredEvent(deps, event);
      if (outcome.status === 'ok') {
        sendable.push(outcome.event);
        origins.push(index);
      } else notSent[outcome.reason] += 1;
    }
    return { batch: { payload: 'structured', events: sendable }, origins, notSent };
  };

  const attempt = async (errorSourceKey: string, batch: IngestBatch, tally: Tally): Promise<Attempt> => {
    const result = await deps.transport.post(EVENTS_PATH, { errorSourceKey, ...batch }, IngestAnswerSchema);
    if (result.status === 'failed') return { status: 'error', reason: result.reason };
    const { httpStatus, data } = result;
    if (httpStatus === 200 || httpStatus === 207) {
      if (data === null) return { status: 'error', reason: 'invalid_response' };
      tally.rejectedByDesk += data.rejected.length;
      return counted(data);
    }
    if (httpStatus === 503) {
      const answer = data ?? { ...NOTHING_STORED, failed: batch.events.length };
      tally.rejectedByDesk += answer.rejected.length;
      return counted({ ...answer, failed: Math.max(answer.failed, 1) });
    }
    if (httpStatus === 429 && data !== null && limitedIn(data).length > 0) {
      tally.rejectedByDesk += data.rejected.length;
      return counted(data);
    }
    if (httpStatus === 413) return { status: 'too_large' };
    if (REFUSAL_STATUSES.includes(httpStatus)) deps.onRefused?.(httpStatus);
    return { status: 'error', reason: `http_${httpStatus}` };
  };

  const push = async (errorSourceKey: string, batch: IngestBatch, tally: Tally): Promise<SinkOutcome> => {
    const outcome = await attempt(errorSourceKey, batch, tally);
    if (outcome.status === 'error') {
      deps.log?.error('desk collector could not push events', {
        'error.source': 'collector.push',
        code: outcome.reason,
        events: batch.events.length,
      });
      return outcome;
    }
    if (outcome.status === 'ok') {
      if (outcome.failed > 0) {
        deps.log?.warn('desk central could not store part of a batch; it is sent again', {
          failed: outcome.failed,
          events: batch.events.length,
        });
      }
      return outcome;
    }
    if (batch.events.length <= 1) {
      deps.log?.warn('desk central refused an event as too large; it is dropped', {
        code: 'event_too_large',
      });
      return { ...counted(NOTHING_STORED), rejected: batch.events.length };
    }
    const [firstHalf, secondHalf] = halves(batch);
    const first = await push(errorSourceKey, firstHalf, tally);
    if (first.status === 'error') return first;
    const second = await push(errorSourceKey, secondHalf, tally);
    if (second.status === 'error') return second;
    return sum(first, second, firstHalf.events.length);
  };

  return {
    push: async (errorSourceKey, events) => {
      const { batch, origins, notSent } = narrow(events);
      const refused = notSent.not_sanitisable + notSent.service_not_configured;
      if (refused > 0) {
        deps.log?.warn('desk collector did not send events that cannot be narrowed to the structured wire', {
          code: 'structured_event_not_sent',
          ...notSent,
        });
      }
      if (batch.events.length === 0) return { ...counted(NOTHING_STORED), rejected: refused };
      const tally: Tally = { rejectedByDesk: 0 };
      const outcome = await push(errorSourceKey, batch, tally);
      if (tally.rejectedByDesk > 0) {
        deps.log?.warn('desk central rejected events as invalid; they are not stored', {
          errorSourceKey,
          rejected: tally.rejectedByDesk,
        });
      }
      if (outcome.status !== 'ok') return outcome;
      const limited = (outcome.limited ?? []).flatMap((index) => origins[index] ?? []);
      return { ...outcome, ...withLimited(limited), rejected: outcome.rejected + refused };
    },
  };
}
