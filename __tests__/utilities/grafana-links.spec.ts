import { grafanaLogsUrl, grafanaTraceUrl } from '@desk/utilities/grafana-links.ts';
import { describe, expect, test } from 'vitest';

const SETTINGS = {
  url: 'https://grafana.example.com',
  logsDatasourceUid: 'victoria-logs',
  tracesDatasourceUid: 'victoria-traces',
};
const RANGE = { fromMs: 1_797_000_000_000, toMs: 1_797_003_600_000 };
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const EXPR =
  'service.name:in("shop-backend") AND deployment.environment:="development" AND (level:in(error,fatal,ERROR,FATAL) OR severity:in(ERROR,FATAL)) AND errorCode:="it\'s*!"';

function decoded(link: string) {
  const url = new URL(link);
  return {
    base: `${url.origin}${url.pathname}`,
    schemaVersion: url.searchParams.get('schemaVersion'),
    orgId: url.searchParams.get('orgId'),
    panes: JSON.parse(url.searchParams.get('panes') ?? 'null'),
  };
}

describe('grafanaLogsUrl', () => {
  test.concurrent('opens the logs datasource in Explore on the query and the range', () => {
    expect(decoded(grafanaLogsUrl(SETTINGS, EXPR, RANGE))).toEqual({
      base: 'https://grafana.example.com/explore',
      schemaVersion: '1',
      orgId: '1',
      panes: {
        a: {
          datasource: 'victoria-logs',
          queries: [
            {
              refId: 'A',
              datasource: { type: 'victoriametrics-logs-datasource', uid: 'victoria-logs' },
              editorMode: 'code',
              queryType: 'instant',
              expr: EXPR,
            },
          ],
          range: { from: '1797000000000', to: '1797003600000' },
        },
      },
    });
  });

  test.concurrent('percent-encodes the characters encodeURIComponent leaves bare, and keeps a base path', () => {
    const link = grafanaLogsUrl({ ...SETTINGS, url: 'https://grafana.example.test/grafana//' }, EXPR, RANGE);

    expect(link).toMatch(/^https:\/\/grafana\.example\.test\/grafana\/explore\?schemaVersion=1&panes=[^&]+&orgId=1$/);
    expect(link).not.toMatch(/panes=[^&]*[()'*!]/);
    expect(decoded(link).panes.a.queries[0].expr).toBe(EXPR);
  });
});

describe('grafanaTraceUrl', () => {
  test.concurrent('opens the traces datasource in Explore on the trace id and the range', () => {
    expect(decoded(grafanaTraceUrl(SETTINGS, TRACE_ID, RANGE))).toEqual({
      base: 'https://grafana.example.com/explore',
      schemaVersion: '1',
      orgId: '1',
      panes: {
        a: {
          datasource: 'victoria-traces',
          queries: [
            {
              refId: 'A',
              datasource: { type: 'jaeger', uid: 'victoria-traces' },
              query: TRACE_ID,
            },
          ],
          range: { from: '1797000000000', to: '1797003600000' },
        },
      },
    });
  });
});
