import { placeholderKeys, portNumber, scanBackfill, scanInterval, unsetWhenEmpty } from '@desk/config.ts';
import { TOKEN_PATTERN } from '@desk/domain/auth.ts';
import { HeartbeatSchema } from '@desk/domain/collector.ts';
import { ErrorSourceFields, ErrorSourceInputSchema, type ScanTarget } from '@desk/domain/error-sources.ts';
import { PAYLOAD_PROFILES, type PayloadProfile, queryTokenInput } from '@desk/domain/source-kinds.ts';
import type { PullSource } from '@desk/scan/adapters/adapter.ts';
import { victoriaKind } from '@desk/scan/adapters/victoria/adapter.ts';
import { victoriaUrlInput } from '@desk/scan/adapters/victoria/settings.ts';
import { z } from 'zod';

type Env = Record<string, string | undefined>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CODE = /^[a-z][a-z_]{2,39}$/;
const LOGS_URL_KEY = 'DESK_COLLECTOR_LOGS_URL';
const TRACES_URL_KEY = 'DESK_COLLECTOR_TRACES_URL';
const PAYLOAD_KEY = 'DESK_COLLECTOR_PAYLOAD';

const present = <T extends z.ZodType>(schema: T) => z.preprocess(unsetWhenEmpty, schema);

const nameList = z.preprocess(
  (value) =>
    typeof value === 'string' && value !== ''
      ? value
          .split(',')
          .map((name) => name.trim())
          .filter((name) => name !== '')
      : undefined,
  ErrorSourceFields.services,
);

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const centralUrl = z.string().transform((value, ctx): string => {
  const url = parseUrl(value);
  if (url === null || !['http:', 'https:'].includes(url.protocol)) {
    ctx.addIssue({ code: 'custom', message: 'invalid' });
    return z.NEVER;
  }
  const bare =
    url.username === '' && url.password === '' && url.pathname === '/' && url.search === '' && url.hash === '';
  if (!bare) ctx.addIssue({ code: 'custom', message: 'central_url_not_origin' });
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    ctx.addIssue({ code: 'custom', message: 'central_url_insecure' });
  }
  return url.origin;
});

const shape = {
  DESK_CENTRAL_URL: present(centralUrl),
  DESK_COLLECTOR_TOKEN: present(z.string().regex(TOKEN_PATTERN)),
  DESK_ERROR_SOURCE: present(ErrorSourceInputSchema.shape.key),
  DESK_COLLECTOR_ENVIRONMENT_TAG: present(queryTokenInput),
  [PAYLOAD_KEY]: present(z.enum(PAYLOAD_PROFILES)),
  [LOGS_URL_KEY]: present(victoriaUrlInput.nullish()),
  [TRACES_URL_KEY]: present(victoriaUrlInput.nullish()),
  DESK_COLLECTOR_SERVICES: nameList,
  DESK_COLLECTOR_STATE_DIR: present(z.string().nonempty()),
  DESK_SCAN_INTERVAL: present(scanInterval),
  DESK_SCAN_BACKFILL: present(scanBackfill),
  DESK_PORT: present(portNumber),
  DESK_DEPLOYMENT: z.preprocess(unsetWhenEmpty, z.string().trim().nonempty().max(120).nullish()),
  APP_VERSION: z.preprocess(unsetWhenEmpty, HeartbeatSchema.shape.collectorVersion.nullish()),
};

const CollectorEnvSchema = z.object(shape);

export const COLLECTOR_ENV_KEYS: readonly string[] = Object.keys(shape);

export type CollectorConfig = {
  centralUrl: string;
  token: string;
  errorSourceKey: string;
  environmentTag: string;
  payload: PayloadProfile;
  target: ScanTarget<PullSource>;
  stateDir: string;
  intervalMs: number;
  backfillMs: number;
  port: number;
  deployment: string | null;
  version: string;
};

export type CollectorConfigIssue = { key: string; code: string };

export type CollectorConfigResult =
  | { status: 'ok'; config: CollectorConfig }
  | { status: 'invalid'; issues: CollectorConfigIssue[] };

function issueOf(issue: z.core.$ZodIssue, env: Env): CollectorConfigIssue {
  const key = String(issue.path[0] ?? '(env)');
  if (unsetWhenEmpty(env[key]) === undefined) return { key, code: 'missing' };
  if (issue.code === 'custom' && CODE.test(issue.message)) return { key, code: issue.message };
  return { key, code: 'invalid' };
}

function uniqueIssues(issues: CollectorConfigIssue[]): CollectorConfigIssue[] {
  return issues.filter(
    (issue, index) => issues.findIndex((other) => other.key === issue.key && other.code === issue.code) === index,
  );
}

export function loadCollectorConfig(env: Env): CollectorConfigResult {
  const raw = Object.fromEntries(COLLECTOR_ENV_KEYS.map((key) => [key, env[key]]));
  const parsed = CollectorEnvSchema.safeParse(raw);
  const placeholders = placeholderKeys(raw);
  const refused = parsed.success ? [] : uniqueIssues(parsed.error.issues.map((issue) => issueOf(issue, env)));
  const issues = [
    ...placeholders.map((key) => ({ key, code: 'placeholder' })),
    ...refused.filter((issue) => !placeholders.includes(issue.key)),
  ];
  if (unsetWhenEmpty(env[LOGS_URL_KEY]) === undefined && unsetWhenEmpty(env[TRACES_URL_KEY]) === undefined) {
    issues.push({ key: LOGS_URL_KEY, code: 'needs_logs_or_traces_url' });
    issues.push({ key: TRACES_URL_KEY, code: 'needs_logs_or_traces_url' });
  }
  if (!parsed.success || issues.length > 0) return { status: 'invalid', issues };
  const values = parsed.data;
  const environmentTag = values.DESK_COLLECTOR_ENVIRONMENT_TAG;
  const opened = victoriaKind().open({
    environmentTag,
    logsUrl: values[LOGS_URL_KEY],
    tracesUrl: values[TRACES_URL_KEY],
  });
  if (opened.status === 'broken') return { status: 'invalid', issues: [{ key: LOGS_URL_KEY, code: 'invalid' }] };
  return {
    status: 'ok',
    config: {
      centralUrl: values.DESK_CENTRAL_URL,
      token: values.DESK_COLLECTOR_TOKEN,
      errorSourceKey: values.DESK_ERROR_SOURCE,
      environmentTag,
      payload: values[PAYLOAD_KEY],
      target: {
        key: values.DESK_ERROR_SOURCE,
        services: values.DESK_COLLECTOR_SERVICES ?? [],
        source: opened.source,
      },
      stateDir: values.DESK_COLLECTOR_STATE_DIR,
      intervalMs: values.DESK_SCAN_INTERVAL,
      backfillMs: values.DESK_SCAN_BACKFILL,
      port: values.DESK_PORT,
      deployment: values.DESK_DEPLOYMENT ?? null,
      version: values.APP_VERSION ?? 'local',
    },
  };
}
