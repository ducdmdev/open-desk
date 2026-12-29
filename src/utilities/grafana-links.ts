const LOGS_DATASOURCE_TYPE = 'victoriametrics-logs-datasource';
const TRACES_DATASOURCE_TYPE = 'jaeger';

export type GrafanaLinkSettings = {
  url: string;
  logsDatasourceUid: string;
  tracesDatasourceUid: string;
};

export type GrafanaRange = { fromMs: number; toMs: number };

function exploreUrl(baseUrl: string, pane: Record<string, unknown>): string {
  const panes = encodeURIComponent(JSON.stringify({ a: pane })).replace(
    /[()'*!]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${baseUrl.replace(/\/+$/, '')}/explore?schemaVersion=1&panes=${panes}&orgId=1`;
}

function exploreRange(range: GrafanaRange): { from: string; to: string } {
  return { from: String(range.fromMs), to: String(range.toMs) };
}

export function grafanaLogsUrl(settings: GrafanaLinkSettings, expr: string, range: GrafanaRange): string {
  return exploreUrl(settings.url, {
    datasource: settings.logsDatasourceUid,
    queries: [
      {
        refId: 'A',
        datasource: { type: LOGS_DATASOURCE_TYPE, uid: settings.logsDatasourceUid },
        editorMode: 'code',
        queryType: 'instant',
        expr,
      },
    ],
    range: exploreRange(range),
  });
}

export function grafanaTraceUrl(settings: GrafanaLinkSettings, traceId: string, range: GrafanaRange): string {
  return exploreUrl(settings.url, {
    datasource: settings.tracesDatasourceUid,
    queries: [
      {
        refId: 'A',
        datasource: { type: TRACES_DATASOURCE_TYPE, uid: settings.tracesDatasourceUid },
        query: traceId,
      },
    ],
    range: exploreRange(range),
  });
}
