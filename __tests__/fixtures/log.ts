import type { LogAttributes, LogLevel, LogUtility } from '@desk/utilities/log.ts';

export type LoggedLine = { level: LogLevel; msg: string; attributes: LogAttributes | undefined };

export const CALL_EVENT = 'desk mcp tool call';

export function withoutCallEvents(lines: readonly LoggedLine[]): LoggedLine[] {
  return lines.filter((line) => line.msg !== CALL_EVENT);
}

export function recordingLog(): { log: LogUtility; lines: LoggedLine[] } {
  const lines: LoggedLine[] = [];
  const record = (level: LogLevel) => (msg: string, attributes?: LogAttributes) => {
    lines.push({ level, msg, attributes });
  };
  return { lines, log: { info: record('info'), warn: record('warn'), error: record('error') } };
}

export const silentLog: LogUtility = { info: () => undefined, warn: () => undefined, error: () => undefined };
