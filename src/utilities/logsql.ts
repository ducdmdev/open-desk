export const LOGS_ERROR_FILTER = '(level:in(error,fatal,ERROR,FATAL) OR severity:in(ERROR,FATAL))';

export const LOGS_LEVELS = ['error', 'warn', 'info'] as const;
export type LogsLevel = (typeof LOGS_LEVELS)[number];

const LEVEL_FILTERS: Record<LogsLevel, string> = {
  error: LOGS_ERROR_FILTER,
  warn: '(level:in(warn,warning,WARN,WARNING) OR severity:in(WARN,WARNING))',
  info: '(level:in(info,INFO) OR severity:in(INFO))',
};

export function logsqlString(value: string): string {
  return JSON.stringify(value);
}

export function logsScope(target: { services: readonly string[]; environmentTag: string }): string {
  const environment = `deployment.environment:=${logsqlString(target.environmentTag)}`;
  if (target.services.length === 0) return environment;
  return `service.name:in(${target.services.map(logsqlString).join(',')}) ${environment}`;
}

export function logsLevelFilter(levels: readonly LogsLevel[]): string {
  const filters = LOGS_LEVELS.filter((level) => levels.includes(level)).map((level) => LEVEL_FILTERS[level]);
  return filters.length > 1 ? `(${filters.join(' OR ')})` : filters.join('');
}
