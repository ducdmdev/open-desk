import { httpUrlInput, parsedUrl, queryTokenInput, type SourceField } from '@desk/domain/source-kinds.ts';
import { ENVIRONMENT_TAG_FIELD, TRACE_VIEWER_FIELD } from '@desk/scan/adapters/fields.ts';
import { z } from 'zod';

const DATASOURCE_UID = /^[A-Za-z0-9][\w.-]{0,99}$/;

export const victoriaUrlInput = httpUrlInput.refine(
  (value) => {
    const url = parsedUrl(value);
    return url === null || (url.search === '' && url.hash === '');
  },
  { message: 'no query or fragment in a Victoria URL' },
);

const httpsUrlInput = victoriaUrlInput.refine((value) => parsedUrl(value)?.protocol === 'https:', {
  message: 'https only',
});

const GrafanaSchema = z
  .object({
    url: httpsUrlInput,
    logsDatasourceUid: z.string().regex(DATASOURCE_UID),
    tracesDatasourceUid: z.string().regex(DATASOURCE_UID),
  })
  .strict();

export const VictoriaSettingsSchema = z
  .object({
    logsUrl: victoriaUrlInput.nullish(),
    tracesUrl: victoriaUrlInput.nullish(),
    tracesUiUrl: httpUrlInput.nullish(),
    environmentTag: queryTokenInput,
    grafana: GrafanaSchema.nullish(),
  })
  .strict()
  .refine((settings) => settings.logsUrl != null || settings.tracesUrl != null, {
    message: 'needs_logs_or_traces_url',
    path: ['logsUrl'],
  });

export type VictoriaSettings = z.output<typeof VictoriaSettingsSchema>;

export type VictoriaTarget = {
  services: readonly string[];
  environmentTag: string;
  logsUrl?: string | null | undefined;
  tracesUrl?: string | null | undefined;
};

export const VICTORIA_FIELDS: readonly SourceField[] = [
  {
    name: 'logsUrl',
    label: 'VictoriaLogs address',
    hint: 'As the desk reaches it. 1 address is enough.',
    placeholder: 'http://victoria-logs:9428',
  },
  {
    name: 'tracesUrl',
    label: 'VictoriaTraces address',
    hint: '1 address is enough.',
    placeholder: 'http://victoria-traces:10428',
  },
  ENVIRONMENT_TAG_FIELD,
  TRACE_VIEWER_FIELD,
  {
    name: 'grafana.url',
    advanced: true,
    label: 'Grafana',
    hint: 'AI clients then get links to Grafana. It needs all 3 fields.',
    placeholder: 'https://grafana.example.com',
  },
  { name: 'grafana.logsDatasourceUid', label: 'Grafana UID of the logs', advanced: true },
  { name: 'grafana.tracesDatasourceUid', label: 'Grafana UID of the traces', advanced: true },
];
