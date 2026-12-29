import type { ErrorEvent } from '@desk/domain/ingest.ts';
import { codeFunctionName, readLogRecordFields, stringOrNull } from '@desk/utilities/log-record.ts';

const HEX_ID = /^[0-9a-fA-F]{8,64}$/;
const SERVICE = /^[\w.:/-]{1,120}$/;
const UNKNOWN_SERVICE = 'unknown';
const MAX_TEXT = 16_000;
const MAX_CAUSE = 32_000;
const METHOD_ONLY = /^(?:HTTP )?(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)$/;
const MAX_ANCESTORS = 128;

export type OtelEventIdentity = Pick<ErrorEvent, 'source' | 'naturalKey' | 'rawDigest' | 'occurredAt'>;

export type AttributeReader = (key: string) => string | null;

export type OtelSpan = {
  service: string;
  operation: string | null;
  traceId: string;
  spanId: string;
  resource: AttributeReader;
  attribute: AttributeReader;
  detail: AttributeReader;
  related: readonly AttributeReader[];
};

function serviceName(value: string | null): string {
  return value !== null && SERVICE.test(value) ? value : UNKNOWN_SERVICE;
}

function clip(value: string | null, max: number): string | null {
  return value === null ? null : value.slice(0, max);
}

function firstText(readers: readonly AttributeReader[], ...keys: string[]): string | null {
  for (const read of readers) {
    for (const key of keys) {
      const value = read(key);
      if (value !== null) return value;
    }
  }
  return null;
}

export function otelLogEvent(record: Record<string, unknown>, identity: OtelEventIdentity): ErrorEvent {
  const fields = readLogRecordFields(record);
  return {
    ...identity,
    kind: 'log',
    service: serviceName(fields.service),
    serviceVersion: fields.serviceVersion,
    environment: fields.environment,
    level: fields.level,
    operation: fields.operation,
    errorCode: fields.errorCode,
    exceptionType: fields.exceptionType,
    failureKind: fields.failureKind,
    setupStep: fields.setupStep,
    message: fields.message,
    exceptionMessage: fields.exceptionMessage,
    exceptionCause: fields.exceptionCause,
    stacktrace: fields.stacktrace,
    traceId: fields.traceId,
    spanId: fields.spanId,
  };
}

function spanOperation(span: OtelSpan): string | null {
  const name = stringOrNull(span.operation);
  const route = span.attribute('http.route');
  if (name !== null) return route !== null && METHOD_ONLY.test(name) ? `${name} ${route}` : name;
  return span.attribute('rpc.method') ?? codeFunctionName(span.attribute) ?? route;
}

export type ErroredSpan = { key: string; bare: boolean };

export function* ancestors(id: string, parentOf: (id: string) => string | null): Generator<string> {
  const visited = new Set([id]);
  let parent = parentOf(id);
  while (parent !== null && !visited.has(parent) && visited.size <= MAX_ANCESTORS) {
    yield parent;
    visited.add(parent);
    parent = parentOf(parent);
  }
}

export function collapseErroredSpans(
  spans: ReadonlyMap<string, ErroredSpan>,
  parentOf: (id: string) => string | null,
): Map<string, string[]> {
  const rootOf = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const [id, span] of spans) {
    let root = id;
    for (const ancestor of ancestors(id, parentOf)) {
      if (spans.get(ancestor)?.key === span.key) root = ancestor;
    }
    rootOf.set(id, root);
    const members = groups.get(root);
    if (members === undefined) groups.set(root, [id]);
    else members.push(id);
  }
  const silent = new Set(
    [...groups].flatMap(([root, members]) => (members.every((id) => spans.get(id)?.bare === true) ? [root] : [])),
  );
  const joins = new Map<string, string>();
  const join = (group: string | undefined, target: string | undefined) => {
    if (group !== undefined && target !== undefined && silent.has(group) && !joins.has(group)) {
      joins.set(group, target);
    }
  };
  for (const [id, span] of spans) {
    if (span.bare) continue;
    for (const ancestor of ancestors(id, parentOf)) join(rootOf.get(ancestor), rootOf.get(id));
  }
  for (const root of silent) {
    for (const ancestor of ancestors(root, parentOf)) {
      if (spans.get(ancestor)?.bare === false) join(root, rootOf.get(ancestor));
    }
  }
  for (const [group, target] of joins) {
    const members = groups.get(target);
    for (const id of groups.get(group) ?? []) members?.push(id);
    groups.delete(group);
  }
  return groups;
}

export function otelSpanEvent(span: OtelSpan, identity: OtelEventIdentity): ErrorEvent {
  const related = [span.detail, ...span.related];
  return {
    ...identity,
    kind: 'span',
    service: serviceName(span.service),
    serviceVersion: clip(span.resource('service.version'), 120),
    environment: clip(span.resource('deployment.environment.name') ?? span.resource('deployment.environment'), 120),
    level: 'error',
    operation: clip(spanOperation(span), 300),
    errorCode: clip(span.detail('error.code'), 120),
    exceptionType: clip(firstText(related, 'exception.type'), 200),
    failureKind: clip(span.attribute('error.type'), 120),
    setupStep: clip(span.attribute('servicecall.setup_step'), 120),
    message: clip(firstText(related, 'exception.message', 'otel.status_description'), MAX_TEXT) ?? '',
    exceptionMessage: null,
    exceptionCause: clip(firstText(related, 'exception.cause'), MAX_CAUSE),
    stacktrace: clip(firstText(related, 'exception.stacktrace'), MAX_CAUSE),
    traceId: HEX_ID.test(span.traceId) ? span.traceId : null,
    spanId: HEX_ID.test(span.spanId) ? span.spanId : null,
  };
}
