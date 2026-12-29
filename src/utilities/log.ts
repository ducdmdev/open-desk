import { dateUtility } from '@desk/utilities/date.ts';
import { atom, tag, tags } from '@pumped-fn/lite';

export const LOG_SERVICE_NAME = 'desk';
export const COLLECTOR_LOG_SERVICE_NAME = 'desk-collector';
export const WEB_LOG_SERVICE_NAME = 'desk-web';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogAttributes = Record<string, unknown>;
export type LogContext = { service: string; deployment: string | null };

export const DESK_LOG_ERROR_SOURCES = [
  'startup.bootstrap-admin',
  'startup.error-sources',
  'startup.config',
  'startup.collector',
  'startup.web',
  'repo.sync',
  'agent.run',
  'agent.apply-output',
  'mcp.tool',
  'attachments.sweep',
  'attachments.boundary',
  'issue.sync',
  'issue.publisher-tick',
  'github.mirror',
  'github.pull-evidence',
  'lessons.harvest',
  'http.login',
  'http.request',
  'tickets.status-listener',
  'tickets.tracking-listener',
  'ingest.store',
  'scan.logs',
  'scan.traces',
  'scan.stream',
  'scan.needs-triage-hook',
  'scan.after-tick-hook',
  'scan.list-error-sources',
  'scan.error-source',
  'collector.heartbeat',
  'collector.push',
  'collector.watch',
  'collector.state',
  'release.watch',
  'release.tracking-sweep',
  'tickets.correlation',
] as const;

export type DeskLogErrorSource = (typeof DESK_LOG_ERROR_SOURCES)[number];

export type DeskErrorAttributes = LogAttributes & { 'error.source': DeskLogErrorSource } & (
    | { code: string }
    | { 'exception.type': string }
  );

export type LogUtility = {
  info(msg: string, attributes?: LogAttributes): void;
  warn(msg: string, attributes?: LogAttributes): void;
  error(msg: string, attributes: DeskErrorAttributes): void;
};

export const logContext = tag<LogContext>({ label: 'desk.log' });

export function withLogAttributes(log: LogUtility, attributes: LogAttributes): LogUtility {
  return {
    info: (msg, extra) => log.info(msg, { ...attributes, ...extra }),
    warn: (msg, extra) => log.warn(msg, { ...attributes, ...extra }),
    error: (msg, extra) => log.error(msg, { ...attributes, ...extra }),
  };
}

const RESERVED_KEYS = new Set(['level', 'time', 'service.name', 'deployment.environment', 'msg']);

function reduceErrors(_key: string, value: unknown): unknown {
  return value instanceof Error ? value.name : value;
}

function normalisedEntries(key: string, value: unknown): [string, unknown][] {
  try {
    return Object.entries(JSON.parse(JSON.stringify({ [key]: value }, reduceErrors)));
  } catch {
    return [];
  }
}

function serialize(base: Record<string, string>, attributes: LogAttributes): string {
  try {
    return JSON.stringify({ ...base, ...attributes }, reduceErrors);
  } catch {
    const kept = Object.fromEntries(
      Object.entries(attributes).flatMap(([key, value]) => normalisedEntries(key, value)),
    );
    return JSON.stringify({ ...base, ...kept, log_error: 'unserializable_attributes' });
  }
}

export const logUtility = atom({
  deps: { clock: dateUtility, context: tags.optional(logContext) },
  factory: (_ctx, { clock, context }): LogUtility => {
    const deployment = context?.deployment ?? null;
    const service = context?.service ?? LOG_SERVICE_NAME;
    const write = (level: LogLevel, msg: string, attributes: LogAttributes = {}): void => {
      const base = {
        level,
        time: clock.nowIso(),
        'service.name': service,
        ...(deployment === null ? {} : { 'deployment.environment': deployment }),
        msg,
      };
      const caller = Object.fromEntries(Object.entries(attributes).filter(([key]) => !RESERVED_KEYS.has(key)));
      process.stdout.write(`${serialize(base, caller)}\n`);
    };
    return {
      info: (msg, attributes) => write('info', msg, attributes),
      warn: (msg, attributes) => write('warn', msg, attributes),
      error: (msg, attributes) => write('error', msg, attributes),
    };
  },
});
