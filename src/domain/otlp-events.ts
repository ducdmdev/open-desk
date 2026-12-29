import { occurrenceTimeIssue, PUSHED_ENVIRONMENT, PUSHED_SERVICE } from '@desk/domain/http-push.ts';
import { type ErrorEvent, MAX_SPAN_LINKS } from '@desk/domain/ingest.ts';
import {
  type AttributeReader,
  ancestors,
  collapseErroredSpans,
  type ErroredSpan,
  otelLogEvent,
  otelSpanEvent,
} from '@desk/domain/otel-events.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { OtlpAttributes, OtlpKeys, OtlpLogRecord, OtlpSpan } from '@desk/utilities/otlp.ts';
import { textDigest } from '@desk/utilities/storable-text.ts';

export const OTLP_PATH = '/otlp';

export function otlpEnvExample(publicUrl: string, token: string): string {
  const endpoint = new URL(OTLP_PATH, publicUrl).toString();
  return [
    `OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}`,
    `OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20${token}`,
    'OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
  ].join('\n');
}

export const OTLP_KEYS: OtlpKeys = {
  resource: new Set(['service.name', 'service.version', 'deployment.environment.name', 'deployment.environment']),
  record: new Set([
    'exception.type',
    'exception.message',
    'exception.stacktrace',
    'error.type',
    'error.code',
    'http.route',
    'rpc.method',
    'code.function.name',
    'code.function',
    'code.namespace',
  ]),
};

const ERROR_SEVERITY = 17;
const FATAL_SEVERITY = 21;
const ERROR_TEXT = /^(?:error|err|severe)[2-4]?$/i;
const FATAL_TEXT = /^(?:fatal|critical|crit|emergency|emerg|alert|panic)[2-4]?$/i;
const UNNAMED_SERVICE = /^unknown_service(?::|$)/;

export type OtlpContext = { clock: DateUtility; errorSourceKey: string };

export type OtlpMapped = {
  events: ErrorEvent[];
  dropped: number;
  rejected: number;
  reasons: string[];
};

function reader(attributes: OtlpAttributes): AttributeReader {
  return (key) => {
    const value = attributes.get(key)?.trim();
    return value === undefined || value === '' ? null : value;
  };
}

type Origin = { service: string; version: string | null; environment: string | null };

function originOf(context: OtlpContext, resource: OtlpAttributes): Origin {
  const read = reader(resource);
  const name = read('service.name');
  const named = name !== null && PUSHED_SERVICE.test(name) && !UNNAMED_SERVICE.test(name);
  const environment = read('deployment.environment.name') ?? read('deployment.environment');
  return {
    service: named ? name : context.errorSourceKey,
    version: read('service.version'),
    environment: environment !== null && PUSHED_ENVIRONMENT.test(environment) ? environment : null,
  };
}

type Timed = { occurredAt: string; late: string | null };

function timed(clock: DateUtility, nanos: bigint): Timed {
  if (nanos === 0n) return { occurredAt: clock.nowIso(), late: null };
  const occurredAt = clock.fromEpochNs(nanos).toString();
  return { occurredAt, late: occurrenceTimeIssue(clock, occurredAt) };
}

type Unkeyed = Omit<ErrorEvent, 'naturalKey' | 'rawDigest'>;

type Keying = (event: Unkeyed, traceId: string, spanId: string, nanos: bigint) => ErrorEvent;

function keying(kind: 'log' | 'span'): Keying {
  const seen = new Map<string, number>();
  return (event, traceId, spanId, nanos) => {
    const { occurredAt: _received, ...content } = event;
    const rawDigest = textDigest(JSON.stringify(content));
    const identity = `otlp|${kind}|${traceId}|${spanId}|${nanos}|${rawDigest.slice(0, 32)}`;
    const ordinal = (seen.get(identity) ?? 0) + 1;
    seen.set(identity, ordinal);
    return { ...event, naturalKey: `${identity}|${ordinal}`, rawDigest };
  };
}

const UNSET_IDENTITY = { naturalKey: '', rawDigest: '' };

function levelOf(record: OtlpLogRecord): 'error' | 'fatal' | null {
  const { severityNumber, severityText } = record;
  if (severityNumber > 0) {
    if (severityNumber < ERROR_SEVERITY) return null;
    return severityNumber < FATAL_SEVERITY ? 'error' : 'fatal';
  }
  const text = severityText.trim();
  if (ERROR_TEXT.test(text)) return 'error';
  return FATAL_TEXT.test(text) ? 'fatal' : null;
}

export function otlpLogMapper(context: OtlpContext) {
  const keyed = keying('log');
  return (record: OtlpLogRecord): ErrorEvent | { dropped: true } | { late: string } => {
    const level = levelOf(record);
    if (level === null) return { dropped: true };
    const nanos = record.timeUnixNano === 0n ? record.observedTimeUnixNano : record.timeUnixNano;
    const time = timed(context.clock, nanos);
    if (time.late !== null) return { late: time.late };
    const origin = originOf(context, record.resource);
    const flat = {
      ...Object.fromEntries(record.attributes),
      'service.name': origin.service,
      'service.version': origin.version,
      'deployment.environment.name': origin.environment,
      level,
      _msg: record.body,
      trace_id: record.traceId,
      span_id: record.spanId,
    };
    const {
      naturalKey: _key,
      rawDigest: _digest,
      ...event
    } = otelLogEvent(flat, { source: 'logs', occurredAt: time.occurredAt, ...UNSET_IDENTITY });
    return keyed(event, record.traceId, record.spanId, nanos);
  };
}

function detailReader(span: OtlpSpan): AttributeReader {
  const readers = [...span.exceptions].reverse().map(reader);
  readers.push(reader(span.attributes));
  const status = span.statusMessage.trim();
  return (key) => {
    for (const read of readers) {
      const value = read(key);
      if (value !== null) return value;
    }
    return key === 'otel.status_description' && status !== '' ? status : null;
  };
}

type Failed = { id: string; span: OtlpSpan; origin: Origin; detail: AttributeReader };

function erroredSpan(failed: Failed): ErroredSpan {
  const key = failed.detail('error.code') ?? failed.detail('exception.type') ?? '';
  return { key, bare: key === '' && failed.detail('exception.message') === null };
}

function spanId(span: OtlpSpan, id: string): string {
  return `${span.traceId}:${id}`;
}

const bare = (ids: ReadonlySet<string>) => [...ids].slice(0, MAX_SPAN_LINKS).map((id) => id.slice(id.indexOf(':') + 1));

function lineageOf(members: readonly Failed[], below: readonly string[], parentOf: (id: string) => string | null) {
  const covered = new Set([...members.map((member) => member.id), ...below]);
  const above = new Set<string>();
  for (const member of members) {
    for (const id of ancestors(member.id, parentOf)) {
      if (!covered.has(id) && above.size < MAX_SPAN_LINKS) above.add(id);
    }
  }
  return { coveredSpanIds: bare(covered), ancestorSpanIds: bare(above) };
}

function spanEvent(
  context: OtlpContext,
  root: Failed,
  related: Failed[],
  keyed: Keying,
): ErrorEvent | { late: string } {
  const { span, origin, detail } = root;
  const time = timed(context.clock, span.startTimeUnixNano);
  if (time.late !== null) return { late: time.late };
  const resource = new Map([
    ['service.version', origin.version ?? ''],
    ['deployment.environment.name', origin.environment ?? ''],
  ]);
  const {
    naturalKey: _key,
    rawDigest: _digest,
    ...event
  } = otelSpanEvent(
    {
      service: origin.service,
      operation: span.name,
      traceId: span.traceId,
      spanId: span.spanId,
      resource: reader(resource),
      attribute: reader(span.attributes),
      detail,
      related: related.map((member) => member.detail),
    },
    { source: 'traces', occurredAt: time.occurredAt, ...UNSET_IDENTITY },
  );
  return keyed(event, span.traceId, span.spanId, span.startTimeUnixNano);
}

function passedBelow(
  passed: readonly string[],
  groups: ReadonlyMap<string, string[]>,
  parentOf: (id: string) => string | null,
): Map<string, string[]> {
  const groupOf = new Map([...groups].flatMap(([root, members]) => members.map((id) => [id, root] as const)));
  const below = new Map<string, string[]>();
  for (const id of passed) {
    for (const ancestor of ancestors(id, parentOf)) {
      const root = groupOf.get(ancestor);
      if (root === undefined) continue;
      const found = below.get(root);
      if (found === undefined) below.set(root, [id]);
      else if (found.length < MAX_SPAN_LINKS) found.push(id);
      break;
    }
  }
  return below;
}

export function otlpSpanEvents(context: OtlpContext, spans: readonly OtlpSpan[]): OtlpMapped {
  const parents = new Map<string, string>();
  const failed = new Map<string, Failed>();
  const services = new Map<string, Map<string, ErroredSpan>>();
  const passed: string[] = [];
  let dropped = 0;
  for (const [index, span] of spans.entries()) {
    const id = span.spanId === '' ? `#${index}` : spanId(span, span.spanId);
    if (span.parentSpanId !== '') parents.set(id, spanId(span, span.parentSpanId));
    if (!span.failed) {
      passed.push(id);
      dropped += 1;
      continue;
    }
    const origin = originOf(context, span.resource);
    const found = { id, span, origin, detail: detailReader(span) };
    failed.set(id, found);
    const group = services.get(origin.service) ?? new Map<string, ErroredSpan>();
    services.set(origin.service, group.set(id, erroredSpan(found)));
  }
  const keyed = keying('span');
  const mapped: OtlpMapped = { events: [], dropped, rejected: 0, reasons: [] };
  const parentOf = (id: string) => parents.get(id) ?? null;
  for (const errored of services.values()) {
    const groups = collapseErroredSpans(errored, parentOf);
    const below = passedBelow(passed, groups, parentOf);
    for (const [rootId, members] of groups) {
      const root = failed.get(rootId);
      if (root === undefined) continue;
      const related = members.flatMap((id) => (id === rootId ? [] : (failed.get(id) ?? [])));
      const event = spanEvent(context, root, related, keyed);
      if ('late' in event) {
        mapped.rejected += members.length;
        mapped.reasons.push(`a span ${event.late}`);
      } else mapped.events.push({ ...event, ...lineageOf([root, ...related], below.get(rootId) ?? [], parentOf) });
    }
  }
  return mapped;
}
