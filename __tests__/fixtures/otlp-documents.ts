export type Attributes = Record<string, string>;

export type ExceptionSpec = { type: string; message: string; stack?: string };

export type SpanSpec = {
  trace: number;
  span: number;
  parent?: number;
  name: string;
  exception?: ExceptionSpec;
  status?: string;
  failed?: boolean;
  attributes?: Attributes;
  nanos: bigint;
};

export type LogSpec = {
  trace?: number;
  span?: number;
  body: unknown;
  severity?: number;
  severityText?: string;
  exception?: ExceptionSpec;
  attributes?: Attributes;
  nanos: bigint;
};

export const SHOP: Attributes = {
  'service.name': 'shop-api',
  'service.version': '2.4.1',
  'deployment.environment.name': 'staging',
};

export const stackOf = (...functions: string[]): string =>
  ['Error', ...functions.map((name, index) => `    at ${name} (/app/src/orders.ts:${10 + index}:5)`)].join('\n');

export const traceHex = (value: number): string => value.toString(16).padStart(32, '0');

export const spanHex = (value: number): string => value.toString(16).padStart(16, '0');

export const keyValues = (attributes: Attributes) =>
  Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } }));

function exceptionAttributes(exception: ExceptionSpec): Attributes {
  return {
    'exception.type': exception.type,
    'exception.message': exception.message,
    ...(exception.stack === undefined ? {} : { 'exception.stacktrace': exception.stack }),
  };
}

export function jsonSpan(spec: SpanSpec) {
  const { exception } = spec;
  return {
    traceId: traceHex(spec.trace),
    spanId: spanHex(spec.span),
    ...(spec.parent === undefined ? {} : { parentSpanId: spanHex(spec.parent) }),
    name: spec.name,
    startTimeUnixNano: String(spec.nanos),
    attributes: keyValues(spec.attributes ?? {}),
    status: spec.failed === false ? {} : { code: 2, ...(spec.status === undefined ? {} : { message: spec.status }) },
    events:
      exception === undefined ? [] : [{ name: 'exception', attributes: keyValues(exceptionAttributes(exception)) }],
  };
}

export function jsonLog(spec: LogSpec) {
  const exception = spec.exception === undefined ? {} : exceptionAttributes(spec.exception);
  return {
    timeUnixNano: String(spec.nanos),
    severityNumber: spec.severity ?? 17,
    ...(spec.severityText === undefined ? {} : { severityText: spec.severityText }),
    body: typeof spec.body === 'string' ? { stringValue: spec.body } : spec.body,
    attributes: keyValues({ ...exception, ...spec.attributes }),
    ...(spec.trace === undefined ? {} : { traceId: traceHex(spec.trace) }),
    ...(spec.span === undefined ? {} : { spanId: spanHex(spec.span) }),
  };
}

export const tracesDocument = (spans: readonly unknown[], resource: Attributes = SHOP) => ({
  resourceSpans: [{ resource: { attributes: keyValues(resource) }, scopeSpans: [{ spans }] }],
});

export const logsDocument = (logRecords: readonly unknown[], resource: Attributes = SHOP) => ({
  resourceLogs: [{ resource: { attributes: keyValues(resource) }, scopeLogs: [{ logRecords }] }],
});
