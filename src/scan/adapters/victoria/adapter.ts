import type { AdapterDeps } from '@desk/domain/source-kinds.ts';
import { createVictoriaHttp, type VictoriaHttp } from '@desk/resources/victoria-http.ts';
import { pullAdapter, type SourceAdapter } from '@desk/scan/adapters/adapter.ts';
import { DEFAULT_VICTORIA_LIMITS, type VictoriaLimits } from '@desk/scan/adapters/victoria/limits.ts';
import { createLogsReader } from '@desk/scan/adapters/victoria/logs.ts';
import {
  VICTORIA_FIELDS,
  type VictoriaSettings,
  VictoriaSettingsSchema,
} from '@desk/scan/adapters/victoria/settings.ts';
import { type VictoriaTelemetryClient, victoriaTelemetry } from '@desk/scan/adapters/victoria/telemetry.ts';
import { createTracesReader } from '@desk/scan/adapters/victoria/traces.ts';

export type VictoriaClient = VictoriaTelemetryClient & Pick<VictoriaHttp, 'queryErroredTraces' | 'listServices'>;

export type VictoriaOptions = {
  client?: (fetch: AdapterDeps['fetch']) => VictoriaClient;
  limits?: Partial<VictoriaLimits>;
};

const LOGS = 'logs';
const TRACES = 'traces';
const STORE_NAMES: Record<string, string> = { [LOGS]: 'VictoriaLogs', [TRACES]: 'VictoriaTraces' };

function configuredStreams(settings: VictoriaSettings): string[] {
  return [...(settings.logsUrl == null ? [] : [LOGS]), ...(settings.tracesUrl == null ? [] : [TRACES])];
}

export function victoriaKind(options: VictoriaOptions = {}): SourceAdapter {
  const client = options.client ?? createVictoriaHttp;
  const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, ...options.limits };
  return pullAdapter<VictoriaSettings>({
    kind: 'victoria',
    label: 'VictoriaLogs and VictoriaTraces',
    labelOf: (settings) =>
      configuredStreams(settings)
        .map((stream) => STORE_NAMES[stream])
        .join(' and '),
    offer: 'I have VictoriaLogs or VictoriaTraces',
    offerHint: 'The desk reads them every minute.',
    fields: VICTORIA_FIELDS,
    settings: VictoriaSettingsSchema,
    summary: ({ environmentTag }) => ({ environmentTag }),
    environmentTag: (settings) => settings.environmentTag,
    traceViewerUrl: (settings) => settings.tracesUiUrl ?? null,
    streams: configuredStreams,
    reader: (deps, target, stream) => {
      const ports = { victoria: client(deps.fetch), clock: deps.clock };
      const victoria = { ...target.settings, services: target.services };
      const create = stream === TRACES ? createTracesReader : createLogsReader;
      const reader = create(ports, victoria, limits);
      if (reader === null) throw new Error(`victoria has no URL for stream ${stream}`);
      return reader;
    },
    telemetry: (deps, settings) => victoriaTelemetry(client, deps, settings),
  });
}
