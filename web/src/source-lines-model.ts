import { splitList } from '@web/release-tracking-model.ts';

export type Way = 'curl' | 'javascript' | 'python';

export const WAYS: readonly { way: Way; name: string }[] = [
  { way: 'curl', name: 'curl' },
  { way: 'javascript', name: 'JavaScript' },
  { way: 'python', name: 'Python' },
];

export function pushUrl(origin: string): string {
  return new URL('/api/ingest/errors', origin).toString();
}

export function pushAddress(curl: string): string | null {
  return /'(https?:\/\/[^']+)'/.exec(curl)?.[1] ?? null;
}

const curlBody = JSON.stringify({ message: 'Test error sent with curl', type: 'TestError', operation: 'desk.setup' });

const WRITERS: Record<Way, (address: string, token: string) => string> = {
  curl: (address, token) =>
    [
      `curl -sS -X POST '${address}'`,
      `  -H 'Authorization: Bearer ${token}'`,
      "  -H 'Content-Type: application/json'",
      `  -d '${curlBody}'`,
    ].join(' \\\n'),
  javascript: (address, token) =>
    [
      'export const report = (error, operation) =>',
      `  fetch('${address}', {`,
      "    method: 'POST',",
      `    headers: { Authorization: 'Bearer ${token}', 'Content-Type': 'application/json' },`,
      '    body: JSON.stringify({',
      '      message: error.message, type: error.name,',
      '      stacktrace: error.stack, operation,',
      '    }),',
      '  });',
    ].join('\n'),
  python: (address, token) =>
    [
      'import json, traceback, urllib.request',
      '',
      'def report(error, operation=None):',
      '    body = {"message": str(error), "type": type(error).__name__, "operation": operation,',
      '            "stacktrace": "".join(traceback.format_exception(error))}',
      '    urllib.request.urlopen(urllib.request.Request(',
      `        "${address}", data=json.dumps(body).encode(),`,
      `        headers={"Authorization": "Bearer ${token}", "Content-Type": "application/json"}))`,
    ].join('\n'),
};

export function linesOf(way: Way, address: string, token: string): string {
  return WRITERS[way](address, token);
}

export const COLLECTOR_START = 'cd deploy && docker compose -f compose.collector.yml up -d';

export const COLLECTOR_LOG = 'cd deploy && docker compose -f compose.collector.yml logs collector';

export function collectorEnv(
  desk: string,
  sourceKey: string,
  settings: Readonly<Record<string, string>>,
  token: string,
  services = '',
): string {
  const names = [...new Set(splitList(services))];
  const values = [
    ['DESK_CENTRAL_URL', desk],
    ['DESK_COLLECTOR_TOKEN', token],
    ['DESK_ERROR_SOURCE', sourceKey],
    ['DESK_COLLECTOR_ENVIRONMENT_TAG', settings.environmentTag ?? 'production'],
    ['DESK_COLLECTOR_PAYLOAD', settings.payload ?? 'redacted'],
    ['DESK_COLLECTOR_LOGS_URL', '<http://victoria-logs:9428>'],
    ['DESK_COLLECTOR_TRACES_URL', '<http://victoria-traces:10428>'],
    ['DESK_SCAN_INTERVAL', '60s'],
    ['DESK_SCAN_BACKFILL', '24h'],
    ...(names.length === 0 ? [] : [['DESK_COLLECTOR_SERVICES', names.join(',')]]),
  ];
  return values.map(([key, value]) => `${key}='${value}'`).join('\n');
}

export function collectorSettings(values: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) =>
      key.startsWith('settings.') && value !== '' ? [[key.slice('settings.'.length), value]] : [],
    ),
  );
}

export function testErrorMessage(name: string): string {
  return `A test error for ${name}`;
}
