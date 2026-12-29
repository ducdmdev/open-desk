import type { ErrorEvent } from '@desk/domain/ingest.ts';
import { type AttributeReader, collapseErroredSpans, otelSpanEvent } from '@desk/domain/otel-events.ts';
import type { JaegerTag, JaegerTrace, VictoriaHttp } from '@desk/resources/victoria-http.ts';
import { victoriaError } from '@desk/scan/adapters/victoria/failure.ts';
import type { VictoriaLimits } from '@desk/scan/adapters/victoria/limits.ts';
import type { VictoriaTarget } from '@desk/scan/adapters/victoria/settings.ts';
import { compareOrdered, type Instant, rawDigest, type SourceReader } from '@desk/scan/source.ts';
import { allowValue } from '@desk/utilities/allowlist-formats.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { stringOrNull } from '@desk/utilities/log-record.ts';

type Span = JaegerTrace['spans'][number];

export function jaegerMicros(instant: Instant): number {
  return Number(instant.epochNanoseconds / 1_000n);
}

export function instantFromJaegerMicros(clock: DateUtility, micros: number): Instant {
  return clock.fromEpochNs(BigInt(Math.trunc(micros)) * 1_000n);
}

function tagText(tags: readonly JaegerTag[] | null | undefined, key: string): string | null {
  const tag = (tags ?? []).find((candidate) => candidate.key === key);
  if (tag === undefined) return null;
  if (typeof tag.value === 'number' || typeof tag.value === 'boolean') return String(tag.value);
  return stringOrNull(tag.value);
}

function spanText(span: Span, key: string): string | null {
  const fromTags = tagText(span.tags, key);
  if (fromTags !== null) return fromTags;
  for (const log of span.logs ?? []) {
    const value = tagText(log.fields, key);
    if (value !== null) return value;
  }
  return null;
}

function isErrored(span: Span): boolean {
  return tagText(span.tags, 'error') === 'true' || tagText(span.tags, 'otel.status_code')?.toUpperCase() === 'ERROR';
}

function parentOf(span: Span): string | null {
  const references = span.references ?? [];
  const parent = references.find((reference) => reference.refType === 'CHILD_OF') ?? references[0];
  return parent?.spanID ?? null;
}

function errorKey(span: Span): string {
  return spanText(span, 'error.code') ?? spanText(span, 'exception.type') ?? '';
}

function isBare(span: Span): boolean {
  return errorKey(span) === '' && spanText(span, 'exception.message') === null;
}

function environmentOf(process: JaegerTrace['processes'][string] | undefined): string | null {
  return tagText(process?.tags, 'deployment.environment.name') ?? tagText(process?.tags, 'deployment.environment');
}

function readerOf(span: Span): AttributeReader {
  return (key) => spanText(span, key);
}

export type TraceFilter = { service: string; environment: string | null };

export function traceToEvents(
  clock: DateUtility,
  trace: JaegerTrace,
  filter: TraceFilter,
): { events: ErrorEvent[]; skipped: number } {
  const processIds = new Set(
    Object.entries(trace.processes)
      .filter(([, process]) => process.serviceName === filter.service)
      .map(([id]) => id),
  );
  const byId = new Map(trace.spans.map((span) => [span.spanID, span]));
  let skipped = 0;
  const candidates = new Map<string, Span>();
  for (const span of trace.spans) {
    if (!processIds.has(span.processID) || !isErrored(span)) continue;
    const environment = environmentOf(trace.processes[span.processID]);
    if (environment !== null && filter.environment !== null && environment !== filter.environment) {
      skipped += 1;
      continue;
    }
    candidates.set(span.spanID, span);
  }

  const groups = collapseErroredSpans(
    new Map([...candidates].map(([id, span]) => [id, { key: errorKey(span), bare: isBare(span) }])),
    (id) => {
      const span = byId.get(id);
      return span === undefined ? null : parentOf(span);
    },
  );

  const events: ErrorEvent[] = [];
  for (const [rootId, members] of groups) {
    const root = candidates.get(rootId);
    if (root === undefined) continue;
    const process = trace.processes[root.processID];
    events.push(
      otelSpanEvent(
        {
          service: filter.service,
          operation: root.operationName,
          traceId: trace.traceID,
          spanId: root.spanID,
          resource: (key) => tagText(process?.tags, key),
          attribute: (key) => tagText(root.tags, key),
          detail: readerOf(root),
          related: members
            .filter((id) => id !== rootId)
            .flatMap((id) => candidates.get(id) ?? [])
            .map(readerOf),
        },
        {
          source: 'traces',
          naturalKey: `${trace.traceID}|${root.spanID}`.slice(0, 512),
          rawDigest: rawDigest({ span: root, process }),
          occurredAt: instantFromJaegerMicros(clock, root.startTime).toString(),
        },
      ),
    );
  }
  return { events, skipped };
}

function byOccurrence(clock: DateUtility, events: ErrorEvent[]): ErrorEvent[] {
  return events
    .map((event, index) => ({ event, index, at: clock.parseIso(event.occurredAt).epochNanoseconds }))
    .sort((a, b) => compareOrdered(a.at, b.at) || a.index - b.index)
    .map((entry) => entry.event);
}

const SHRINK_FACTOR = 8;

export function createTracesReader(
  deps: { victoria: Pick<VictoriaHttp, 'queryErroredTraces' | 'listServices'>; clock: DateUtility },
  target: VictoriaTarget,
  limits: VictoriaLimits,
): SourceReader | null {
  const baseUrl = target.tracesUrl ?? null;
  if (baseUrl === null) return null;
  return async function* readTraces(window) {
    const replayFromUs = jaegerMicros(window.replayFrom);
    const fromUs = jaegerMicros(window.from);
    const toUs = jaegerMicros(window.to);
    const minWindowUs = Math.max(1, limits.traceMinWindowMs * 1_000);
    let coveredUs = toUs;
    let truncatedAny = false;
    let saturated = false;
    let services = target.services;
    if (services.length === 0) {
      const listed = await deps.victoria.listServices({ baseUrl });
      if (listed.status === 'error') {
        yield { status: 'error', error: victoriaError(listed) };
        return;
      }
      services = listed.data.filter((service) => allowValue('service', service) !== null);
    }
    for (const service of services) {
      let from = replayFromUs;
      let span = Math.max(toUs - from, 1);
      let replayBudget = limits.traceReplayMaxRequests;
      let budget = limits.traceMaxRequests;
      while (from < toUs) {
        const replaying = from < fromUs;
        if (replaying && replayBudget <= 0) {
          from = fromUs;
          span = Math.max(toUs - fromUs, 1);
          truncatedAny = true;
          continue;
        }
        if (!replaying && budget <= 0) {
          truncatedAny = true;
          break;
        }
        if (replaying) replayBudget -= 1;
        else budget -= 1;
        const end = Math.min(toUs, from + span);
        const result = await deps.victoria.queryErroredTraces({
          baseUrl,
          service,
          environment: target.environmentTag,
          startUs: from,
          endUs: end,
          limit: limits.traceLimit,
        });
        if (result.status === 'error') {
          yield { status: 'error', error: victoriaError(result) };
          return;
        }
        const full = result.data.length >= limits.traceLimit;
        if (full && end - from > minWindowUs) {
          span = Math.max(minWindowUs, Math.floor((end - from) / SHRINK_FACTOR));
          continue;
        }
        let skipped = 0;
        const events: ErrorEvent[] = [];
        for (const trace of result.data) {
          const mapped = traceToEvents(deps.clock, trace, {
            service,
            environment: target.environmentTag,
          });
          skipped += mapped.skipped;
          events.push(...mapped.events);
        }
        yield {
          status: 'page',
          events: byOccurrence(deps.clock, events),
          skipped,
          truncated: full,
          coveredUntil: null,
        };
        if (full && replaying) {
          truncatedAny = true;
          from = fromUs;
          span = Math.max(toUs - fromUs, 1);
          continue;
        }
        if (full) {
          truncatedAny = true;
          saturated = true;
          break;
        }
        from = end;
        span *= 2;
      }
      coveredUs = Math.min(coveredUs, Math.max(from, fromUs));
    }
    yield {
      status: 'page',
      events: [],
      skipped: 0,
      truncated: truncatedAny,
      coveredUntil: coveredUs >= toUs ? window.to : instantFromJaegerMicros(deps.clock, coveredUs),
    };
    if (saturated) yield { status: 'error', error: 'traces_window_saturated' };
  };
}
