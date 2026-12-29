import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';

export const MAX_OTLP_RECORDS = 100_000;
export const MAX_OTLP_JSON_CONTAINERS = 1_000_000;
export const MAX_OTLP_FIELDS = 2_000_000;
export const MAX_OTLP_GROUPS = 10_000;

export type OtlpEncoding = 'protobuf' | 'json';
export type OtlpSignal = 'logs' | 'traces';

export type OtlpAttributes = ReadonlyMap<string, string>;

export type OtlpKeys = { resource: ReadonlySet<string>; record: ReadonlySet<string> };

export type OtlpLogRecord = {
  resource: OtlpAttributes;
  timeUnixNano: bigint;
  observedTimeUnixNano: bigint;
  severityNumber: number;
  severityText: string;
  body: string;
  attributes: OtlpAttributes;
  traceId: string;
  spanId: string;
};

export type OtlpSpan = {
  resource: OtlpAttributes;
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  startTimeUnixNano: bigint;
  failed: boolean;
  statusMessage: string;
  attributes: OtlpAttributes;
  exceptions: OtlpAttributes[];
};

export type OtlpBatch<T> = { records: (() => T)[]; broken: number; overflow: number };

export type OtlpDecoded<T> =
  | { status: 'ok'; batch: OtlpBatch<T> }
  | { status: 'undecodable' }
  | { status: 'too_large' };

const TRACE_ID_BYTES = 16;
const SPAN_ID_BYTES = 8;
const STATUS_CODE_ERROR = 2;
const EXCEPTION_EVENT = 'exception';
const BODY_TEXT_KEYS: ReadonlySet<string> = new Set(['message', 'msg']);
const NO_ATTRIBUTES: OtlpAttributes = new Map();

type Visit = (field: number, wire: WireType, reader: BinaryReader) => boolean;

class TooMuch extends Error {}

type Budget = { fields: number };

function walk(budget: Budget, bytes: Uint8Array, visit: Visit): void {
  const reader = new BinaryReader(bytes);
  while (reader.pos < reader.len) {
    budget.fields -= 1;
    if (budget.fields < 0) throw new TooMuch();
    const [field, wire] = reader.tag();
    if (!visit(field, wire, reader)) reader.skip(wire, field);
    if (reader.pos > reader.len) throw new RangeError('premature end of a message');
  }
}

function slices(budget: Budget, bytes: Uint8Array, wanted: number): Uint8Array[] {
  const found: Uint8Array[] = [];
  walk(budget, bytes, (field, wire, reader) => {
    if (field !== wanted || wire !== WireType.LengthDelimited) return false;
    found.push(reader.bytes());
    return true;
  });
  return found;
}

type AnyValue = { text: string | null; map: Uint8Array | null };

function anyValue(budget: Budget, bytes: Uint8Array): AnyValue {
  let value: AnyValue = { text: null, map: null };
  const text = (read: string): true => {
    value = { text: read, map: null };
    return true;
  };
  walk(budget, bytes, (field, wire, reader) => {
    if (field === 1 && wire === WireType.LengthDelimited) return text(reader.string());
    if (field === 2 && wire === WireType.Varint) return text(String(reader.bool()));
    if (field === 3 && wire === WireType.Varint) return text(String(reader.int64()));
    if (field === 4 && wire === WireType.Bit64) return text(String(reader.double()));
    if (field === 6 && wire === WireType.LengthDelimited) {
      value = { text: null, map: reader.bytes() };
      return true;
    }
    return false;
  });
  return value;
}

type KeyValue = { key: string; value: Uint8Array | null };

function keyValue(budget: Budget, bytes: Uint8Array): KeyValue {
  const found: KeyValue = { key: '', value: null };
  walk(budget, bytes, (field, wire, reader) => {
    if (wire !== WireType.LengthDelimited) return false;
    if (field === 1) {
      found.key = reader.string();
      return true;
    }
    if (field !== 2) return false;
    found.value = reader.bytes();
    return true;
  });
  return found;
}

function takeAttribute(budget: Budget, into: Map<string, string>, keys: ReadonlySet<string>, bytes: Uint8Array): void {
  const { key, value } = keyValue(budget, bytes);
  if (!keys.has(key) || value === null) return;
  const { text } = anyValue(budget, value);
  if (text !== null) into.set(key, text);
}

function bodyText(budget: Budget, bytes: Uint8Array): string {
  const { text, map } = anyValue(budget, bytes);
  if (text !== null) return text;
  if (map === null) return '';
  const fields = new Map<string, string>();
  for (const entry of slices(budget, map, 1)) takeAttribute(budget, fields, BODY_TEXT_KEYS, entry);
  return fields.get('message') ?? fields.get('msg') ?? '';
}

function hexId(bytes: Uint8Array, length: number): string {
  if (bytes.length !== length || bytes.every((byte) => byte === 0)) return '';
  return Buffer.from(bytes).toString('hex');
}

function logRecordFromProtobuf(budget: Budget, bytes: Uint8Array, at: RecordContext): OtlpLogRecord {
  const { resource, keys } = at;
  const attributes = new Map<string, string>();
  const record: OtlpLogRecord = {
    resource,
    timeUnixNano: 0n,
    observedTimeUnixNano: 0n,
    severityNumber: 0,
    severityText: '',
    body: '',
    attributes,
    traceId: '',
    spanId: '',
  };
  walk(budget, bytes, (field, wire, reader) => {
    if (wire === WireType.Bit64 && (field === 1 || field === 11)) {
      const nanos = BigInt(reader.fixed64());
      if (field === 1) record.timeUnixNano = nanos;
      else record.observedTimeUnixNano = nanos;
      return true;
    }
    if (field === 2 && wire === WireType.Varint) {
      record.severityNumber = reader.int32();
      return true;
    }
    if (wire !== WireType.LengthDelimited) return false;
    switch (field) {
      case 3:
        record.severityText = reader.string();
        return true;
      case 5:
        record.body = bodyText(budget, reader.bytes());
        return true;
      case 6:
        takeAttribute(budget, attributes, keys, reader.bytes());
        return true;
      case 9:
        record.traceId = hexId(reader.bytes(), TRACE_ID_BYTES);
        return true;
      case 10:
        record.spanId = hexId(reader.bytes(), SPAN_ID_BYTES);
        return true;
      default:
        return false;
    }
  });
  return record;
}

function exceptionFromProtobuf(budget: Budget, bytes: Uint8Array, keys: ReadonlySet<string>): OtlpAttributes | null {
  let name = '';
  const entries: Uint8Array[] = [];
  walk(budget, bytes, (field, wire, reader) => {
    if (wire !== WireType.LengthDelimited) return false;
    if (field === 2) {
      name = reader.string();
      return true;
    }
    if (field !== 3) return false;
    entries.push(reader.bytes());
    return true;
  });
  if (name !== EXCEPTION_EVENT) return null;
  const attributes = new Map<string, string>();
  for (const entry of entries) takeAttribute(budget, attributes, keys, entry);
  return attributes;
}

function statusFromProtobuf(budget: Budget, bytes: Uint8Array, span: OtlpSpan): void {
  walk(budget, bytes, (field, wire, reader) => {
    if (field === 2 && wire === WireType.LengthDelimited) {
      span.statusMessage = reader.string();
      return true;
    }
    if (field !== 3 || wire !== WireType.Varint) return false;
    span.failed = reader.int32() === STATUS_CODE_ERROR;
    return true;
  });
}

function spanFromProtobuf(budget: Budget, bytes: Uint8Array, at: RecordContext): OtlpSpan {
  const { resource, keys } = at;
  const attributes = new Map<string, string>();
  const span: OtlpSpan = {
    resource,
    traceId: '',
    spanId: '',
    parentSpanId: '',
    name: '',
    startTimeUnixNano: 0n,
    failed: false,
    statusMessage: '',
    attributes,
    exceptions: [],
  };
  walk(budget, bytes, (field, wire, reader) => {
    if (field === 7 && wire === WireType.Bit64) {
      span.startTimeUnixNano = BigInt(reader.fixed64());
      return true;
    }
    if (wire !== WireType.LengthDelimited) return false;
    switch (field) {
      case 1:
        span.traceId = hexId(reader.bytes(), TRACE_ID_BYTES);
        return true;
      case 2:
        span.spanId = hexId(reader.bytes(), SPAN_ID_BYTES);
        return true;
      case 4:
        span.parentSpanId = hexId(reader.bytes(), SPAN_ID_BYTES);
        return true;
      case 5:
        span.name = reader.string();
        return true;
      case 9:
        takeAttribute(budget, attributes, keys, reader.bytes());
        return true;
      case 11: {
        const exception = exceptionFromProtobuf(budget, reader.bytes(), keys);
        if (exception !== null) span.exceptions.push(exception);
        return true;
      }
      case 15:
        statusFromProtobuf(budget, reader.bytes(), span);
        return true;
      default:
        return false;
    }
  });
  return span;
}

function collector<T>() {
  const batch: OtlpBatch<T> = { records: [], broken: 0, overflow: 0 };
  return {
    batch,
    add(read: () => T): void {
      if (batch.records.length < MAX_OTLP_RECORDS) batch.records.push(read);
      else batch.overflow += 1;
    },
    attempt(container: () => void): void {
      try {
        container();
      } catch (error) {
        if (error instanceof TooMuch) throw error;
        batch.broken += 1;
      }
    },
  };
}

type RecordContext = { resource: OtlpAttributes; keys: ReadonlySet<string> };

type FromProtobuf<T> = (budget: Budget, bytes: Uint8Array, at: RecordContext) => T;

function protobufBatch<T>(bytes: Uint8Array, keys: OtlpKeys, read: FromProtobuf<T>): OtlpBatch<T> {
  const found = collector<T>();
  const budget: Budget = { fields: MAX_OTLP_FIELDS };
  let containers = 0;
  const contained = (items: Uint8Array[]): Uint8Array[] => {
    containers += items.length;
    if (containers > MAX_OTLP_GROUPS) throw new TooMuch();
    return items;
  };
  for (const group of contained(slices(budget, bytes, 1))) {
    found.attempt(() => {
      const resource = new Map<string, string>();
      for (const slice of slices(budget, group, 1)) {
        for (const entry of slices(budget, slice, 1)) takeAttribute(budget, resource, keys.resource, entry);
      }
      const at = { resource, keys: keys.record };
      for (const scope of contained(slices(budget, group, 2))) {
        found.attempt(() => {
          for (const record of slices(budget, scope, 2)) found.add(() => read(budget, record, at));
        });
      }
    });
  }
  return found.batch;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectOf(value: unknown): Json {
  if (!isObject(value)) throw new TypeError('an object is expected');
  return value;
}

function optionalObject(value: unknown): Json {
  return value === undefined || value === null ? {} : objectOf(value);
}

function listOf(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError('a list is expected');
  return value;
}

function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TypeError('a text is expected');
  return value;
}

function integerOf(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError('an integer is expected');
  return value;
}

const UNSIGNED = /^\d{1,20}$/;

function nanosOf(value: unknown): bigint {
  if (value === undefined || value === null) return 0n;
  if (typeof value === 'string' && UNSIGNED.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return BigInt(Math.trunc(value));
  throw new TypeError('a time in nanoseconds is expected');
}

const HEX = /^[0-9a-fA-F]+$/;
const ONLY_ZEROS = /^0+$/;

function jsonHexId(value: unknown, length: number): string {
  const text = textOf(value);
  if (text.length !== length * 2 || !HEX.test(text) || ONLY_ZEROS.test(text)) return '';
  return text.toLowerCase();
}

function jsonScalar(value: Json): string | null {
  const { stringValue, intValue, doubleValue, boolValue } = value;
  if (typeof stringValue === 'string') return stringValue;
  if (typeof intValue === 'string' || typeof intValue === 'number') return String(intValue);
  if (typeof doubleValue === 'number') return String(doubleValue);
  return typeof boolValue === 'boolean' ? String(boolValue) : null;
}

function jsonAttributes(value: unknown, keys: ReadonlySet<string>): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const entry of listOf(value)) {
    const { key, value: held } = objectOf(entry);
    if (typeof key !== 'string' || !keys.has(key) || !isObject(held)) continue;
    const text = jsonScalar(held);
    if (text !== null) attributes.set(key, text);
  }
  return attributes;
}

function jsonBody(value: unknown): string {
  const body = optionalObject(value);
  const text = jsonScalar(body);
  if (text !== null) return text;
  const { kvlistValue } = body;
  if (!isObject(kvlistValue)) return '';
  const fields = jsonAttributes(kvlistValue.values, BODY_TEXT_KEYS);
  return fields.get('message') ?? fields.get('msg') ?? '';
}

function logRecordFromJson(value: unknown, resource: OtlpAttributes, keys: ReadonlySet<string>): OtlpLogRecord {
  const record = objectOf(value);
  return {
    resource,
    timeUnixNano: nanosOf(record.timeUnixNano),
    observedTimeUnixNano: nanosOf(record.observedTimeUnixNano),
    severityNumber: integerOf(record.severityNumber),
    severityText: textOf(record.severityText),
    body: jsonBody(record.body),
    attributes: jsonAttributes(record.attributes, keys),
    traceId: jsonHexId(record.traceId, TRACE_ID_BYTES),
    spanId: jsonHexId(record.spanId, SPAN_ID_BYTES),
  };
}

function spanFromJson(value: unknown, resource: OtlpAttributes, keys: ReadonlySet<string>): OtlpSpan {
  const span = objectOf(value);
  const status = optionalObject(span.status);
  const exceptions = listOf(span.events).flatMap((item) => {
    const event = objectOf(item);
    return event.name === EXCEPTION_EVENT ? [jsonAttributes(event.attributes, keys)] : [];
  });
  return {
    resource,
    traceId: jsonHexId(span.traceId, TRACE_ID_BYTES),
    spanId: jsonHexId(span.spanId, SPAN_ID_BYTES),
    parentSpanId: jsonHexId(span.parentSpanId, SPAN_ID_BYTES),
    name: textOf(span.name),
    startTimeUnixNano: nanosOf(span.startTimeUnixNano),
    failed: status.code === STATUS_CODE_ERROR || status.code === 'STATUS_CODE_ERROR',
    statusMessage: textOf(status.message),
    attributes: jsonAttributes(span.attributes, keys),
    exceptions,
  };
}

type JsonNames = { groups: string; scopes: string; records: string };

type FromJson<T> = (value: unknown, resource: OtlpAttributes, keys: ReadonlySet<string>) => T;

function jsonBatch<T>(document: unknown, names: JsonNames, keys: OtlpKeys, read: FromJson<T>): OtlpBatch<T> {
  const found = collector<T>();
  for (const item of listOf(objectOf(document)[names.groups])) {
    found.attempt(() => {
      const group = objectOf(item);
      const attributes = optionalObject(group.resource).attributes;
      const resource = attributes === undefined ? NO_ATTRIBUTES : jsonAttributes(attributes, keys.resource);
      for (const scope of listOf(group[names.scopes])) {
        found.attempt(() => {
          for (const record of listOf(objectOf(scope)[names.records])) {
            found.add(() => read(record, resource, keys.record));
          }
        });
      }
    });
  }
  return found.batch;
}

const OPENING = /[{[]/g;

function holdsTooMuch(text: string): boolean {
  OPENING.lastIndex = 0;
  for (let count = 0; OPENING.test(text); count += 1) {
    if (count >= MAX_OTLP_JSON_CONTAINERS) return true;
  }
  return false;
}

type Readers<T> = { names: JsonNames; fromJson: FromJson<T>; fromProtobuf: FromProtobuf<T> };

function decode<T>(encoding: OtlpEncoding, bytes: Uint8Array, keys: OtlpKeys, readers: Readers<T>): OtlpDecoded<T> {
  try {
    if (encoding === 'protobuf') return { status: 'ok', batch: protobufBatch(bytes, keys, readers.fromProtobuf) };
    const text = new TextDecoder().decode(bytes);
    if (holdsTooMuch(text)) return { status: 'too_large' };
    return { status: 'ok', batch: jsonBatch(JSON.parse(text), readers.names, keys, readers.fromJson) };
  } catch (error) {
    return { status: error instanceof TooMuch ? 'too_large' : 'undecodable' };
  }
}

export function decodeOtlpLogs(encoding: OtlpEncoding, bytes: Uint8Array, keys: OtlpKeys): OtlpDecoded<OtlpLogRecord> {
  return decode(encoding, bytes, keys, {
    names: { groups: 'resourceLogs', scopes: 'scopeLogs', records: 'logRecords' },
    fromJson: logRecordFromJson,
    fromProtobuf: logRecordFromProtobuf,
  });
}

export function decodeOtlpSpans(encoding: OtlpEncoding, bytes: Uint8Array, keys: OtlpKeys): OtlpDecoded<OtlpSpan> {
  return decode(encoding, bytes, keys, {
    names: { groups: 'resourceSpans', scopes: 'scopeSpans', records: 'spans' },
    fromJson: spanFromJson,
    fromProtobuf: spanFromProtobuf,
  });
}

export type OtlpPartialSuccess = { rejected: number; message: string };

const REJECTED_FIELD: Record<OtlpSignal, string> = { logs: 'rejectedLogRecords', traces: 'rejectedSpans' };

export function encodeOtlpResponse(
  encoding: OtlpEncoding,
  signal: OtlpSignal,
  partial: OtlpPartialSuccess | null,
): Uint8Array<ArrayBuffer> {
  if (encoding === 'json') {
    const body =
      partial === null
        ? {}
        : { partialSuccess: { [REJECTED_FIELD[signal]]: String(partial.rejected), errorMessage: partial.message } };
    return new TextEncoder().encode(JSON.stringify(body));
  }
  if (partial === null) return new Uint8Array(0);
  const written = new BinaryWriter()
    .tag(1, WireType.LengthDelimited)
    .fork()
    .tag(1, WireType.Varint)
    .int64(partial.rejected)
    .tag(2, WireType.LengthDelimited)
    .string(partial.message)
    .join()
    .finish();
  return new Uint8Array(written);
}

export function encodeOtlpStatus(encoding: OtlpEncoding, code: number, message: string): Uint8Array<ArrayBuffer> {
  if (encoding === 'json') return new TextEncoder().encode(JSON.stringify({ code, message }));
  const written = new BinaryWriter()
    .tag(1, WireType.Varint)
    .int32(code)
    .tag(2, WireType.LengthDelimited)
    .string(message)
    .finish();
  return new Uint8Array(written);
}
