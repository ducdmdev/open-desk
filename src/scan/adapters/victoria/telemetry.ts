import type { AdapterDeps, LogsRequest, SourceTelemetry, TelemetryTrace } from '@desk/domain/source-kinds.ts';
import type { TraceByIdInput, TraceSearchInput, VictoriaHttp, VictoriaResult } from '@desk/resources/victoria-http.ts';
import type { VictoriaSettings } from '@desk/scan/adapters/victoria/settings.ts';
import { grafanaLogsUrl, grafanaTraceUrl } from '@desk/utilities/grafana-links.ts';
import { logField } from '@desk/utilities/log-record.ts';
import { logsLevelFilter, logsqlString, logsScope } from '@desk/utilities/logsql.ts';

const LOG_TRACE_ID_FIELDS = ['trace_id', 'traceId', 'trace.id'] as const;
const LOG_ERROR_CODE_FIELDS = ['error.code', 'code', 'errorCode'] as const;
const LOG_OPERATION_FIELDS = ['nats.topic', 'topic', 'error.source', 'source'] as const;

export type VictoriaTelemetryClient = Pick<VictoriaHttp, 'queryLogs'> & {
  searchTraces(input: TraceSearchInput): Promise<VictoriaResult<TelemetryTrace[]>>;
  getTrace(input: TraceByIdInput): Promise<VictoriaResult<TelemetryTrace | null>>;
};

function equalsAny(fields: readonly string[], value: string): string {
  const quoted = logsqlString(value);
  return `(${fields.map((field) => `${field}:=${quoted}`).join(' OR ')})`;
}

function logsQuery(environmentTag: string, request: LogsRequest): string {
  const parts = [logsScope({ services: request.services, environmentTag }), logsLevelFilter(request.levels)];
  if (request.traceId !== null) parts.push(equalsAny(LOG_TRACE_ID_FIELDS, request.traceId));
  if (request.service !== null) parts.push(`service.name:=${logsqlString(request.service)}`);
  if (request.errorCode !== null) parts.push(equalsAny(LOG_ERROR_CODE_FIELDS, request.errorCode));
  if (request.operation !== null) parts.push(equalsAny(LOG_OPERATION_FIELDS, request.operation));
  return parts.join(' ');
}

export function victoriaTelemetry(
  client: (fetch: AdapterDeps['fetch']) => VictoriaTelemetryClient,
  deps: AdapterDeps,
  settings: VictoriaSettings,
): SourceTelemetry {
  const http = client(deps.fetch);
  const { logsUrl, tracesUrl, environmentTag } = settings;
  const grafana = settings.grafana ?? null;
  return {
    logs:
      logsUrl == null
        ? null
        : {
            read: async (request) => {
              const query = logsQuery(environmentTag, request);
              const result = await http.queryLogs({
                baseUrl: logsUrl,
                query,
                start: request.from,
                end: request.to,
                offset: 0,
                limit: request.limit,
                order: request.order,
              });
              if (result.status === 'error') return result;
              const lines = result.data.map((record) => ({ time: logField(record, '_time'), attributes: record }));
              return { status: 'ok', query, lines };
            },
            link: (query, range) => (grafana === null ? null : grafanaLogsUrl(grafana, query, range)),
          },
    traces:
      tracesUrl == null
        ? null
        : {
            search: async (request) => {
              const result = await http.searchTraces({
                baseUrl: tracesUrl,
                service: request.service,
                operation: request.operation,
                tags: {
                  ...(request.errorsOnly ? { error: 'true' } : {}),
                  'resource_attr:deployment.environment': environmentTag,
                },
                startUs: request.startUs,
                endUs: request.endUs,
                limit: request.limit,
                minDurationUs: request.minDurationUs,
              });
              return result.status === 'error' ? result : { status: 'ok', traces: result.data };
            },
            get: async (traceId) => {
              const result = await http.getTrace({ baseUrl: tracesUrl, traceId });
              return result.status === 'error' ? result : { status: 'ok', trace: result.data };
            },
            link: (traceId, range) => (grafana === null ? null : grafanaTraceUrl(grafana, traceId, range)),
          },
  };
}
