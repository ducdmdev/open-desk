import { readFileSync } from 'node:fs';
import type { ScanTarget } from '@desk/domain/error-sources.ts';
import type { SourceFetch, SourceKind } from '@desk/domain/source-kinds.ts';
import { createVictoriaHttp, type VictoriaHttp } from '@desk/resources/victoria-http.ts';
import type { PullSource } from '@desk/scan/adapters/adapter.ts';
import { collectorKind } from '@desk/scan/adapters/collector/adapter.ts';
import { victoriaKind } from '@desk/scan/adapters/victoria/adapter.ts';
import type { VictoriaLimits } from '@desk/scan/adapters/victoria/limits.ts';
import type { VictoriaTarget } from '@desk/scan/adapters/victoria/settings.ts';
import type { VictoriaTelemetryClient } from '@desk/scan/adapters/victoria/telemetry.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import { createFakeVictoria, type FakeVictoria, parseLogsJson, parseTracesJson } from '@scripts/fake-victoria.ts';

const FIXTURES = new URL('./victoria/', import.meta.url);

export const FAKE_LOGS_URL = 'http://victoria-logs.test';
export const FAKE_TRACES_URL = 'http://victoria-traces.test';

export function victoriaFixtureData() {
  return {
    logs: parseLogsJson(readFileSync(new URL('logs.ndjson', FIXTURES), 'utf8')),
    traces: parseTracesJson(readFileSync(new URL('traces.json', FIXTURES), 'utf8')),
  };
}

export function victoriaKindsReading(port: VictoriaTelemetryClient): readonly SourceKind<PullSource>[] {
  const notRead = async (): Promise<never> => {
    throw new Error('telemetry never scans');
  };
  return [
    victoriaKind({ client: () => ({ ...port, queryErroredTraces: notRead, listServices: notRead }) }),
    collectorKind,
  ];
}

export function fixtureVictoria(clock: DateUtility): {
  fake: FakeVictoria;
  victoria: VictoriaHttp;
  fetch: SourceFetch;
} {
  const fake = createFakeVictoria(clock, victoriaFixtureData());
  const fetch: SourceFetch = (url, init) => fake.request(url, init);
  return { fake, victoria: createVictoriaHttp(fetch), fetch };
}

export type DevTargetSettings = {
  environmentTag?: string;
  logsUrl?: string | null;
  tracesUrl?: string | null;
};

export type DevTargetOverrides = DevTargetSettings & { key?: string; services?: string[] };

export function devTarget(overrides: DevTargetOverrides = {}): VictoriaTarget & { key: string; services: string[] } {
  return {
    key: 'dev',
    environmentTag: 'development',
    services: ['shop-backend', 'shop-frontend', 'shop-worker'],
    logsUrl: FAKE_LOGS_URL,
    tracesUrl: FAKE_TRACES_URL,
    ...overrides,
  };
}

export function devScanTarget(
  overrides: DevTargetOverrides & { privacy?: PrivacyProfile; limits?: Partial<VictoriaLimits> } = {},
): ScanTarget<PullSource> {
  const { privacy, limits, ...rest } = overrides;
  const { key, services, ...settings } = devTarget(rest);
  const opened = victoriaKind(limits === undefined ? {} : { limits }).open(settings);
  if (opened.status !== 'ok') throw new Error(`invalid test target: ${JSON.stringify(opened.issues)}`);
  return { key, services, ...(privacy === undefined ? {} : { privacy }), source: opened.source };
}
