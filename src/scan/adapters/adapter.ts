import {
  type AdapterDeps,
  type KindTraits,
  type OpenSource,
  type PayloadProfile,
  type SenderProtocol,
  type SettingsRecord,
  type SourceField,
  type SourceKind,
  type SourceTelemetry,
  settingsIssues,
  withoutEmpty,
} from '@desk/domain/source-kinds.ts';
import type { ScanLimits, SourceReader } from '@desk/scan/source.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import type { z } from 'zod';

export type ReaderDeps = AdapterDeps & { signal: AbortSignal };

export type ReaderTarget = { key: string; services: readonly string[]; privacy?: PrivacyProfile };

export type Target<S> = ReaderTarget & { settings: S };

export type PullSource = OpenSource & {
  reader: ((deps: ReaderDeps, target: ReaderTarget, stream: string, limits: ScanLimits) => SourceReader) | null;
};

export type SourceAdapter = SourceKind<PullSource>;

type SharedAdapter<S> = {
  kind: string;
  label: string;
  offer?: string;
  offerHint?: string;
  fields: readonly SourceField[];
  settings: z.ZodType<S>;
  labelOf?: (settings: S) => string;
  summary(settings: S): SettingsRecord;
  environmentTag(settings: S): string | null;
  traceViewerUrl(settings: S): string | null;
};

export type PullAdapter<S> = SharedAdapter<S> & {
  streams(settings: S): readonly string[];
  reader(deps: ReaderDeps, target: Target<S>, stream: string, limits: ScanLimits): SourceReader;
  telemetry?: (deps: AdapterDeps, settings: S) => SourceTelemetry;
};

export type SenderAdapter<S> = SharedAdapter<S> &
  KindTraits & {
    protocol?: SenderProtocol;
    payload(settings: S): PayloadProfile;
    allowedOrigins?: (settings: S) => readonly string[];
  };

function sourceKind<S>(
  adapter: SharedAdapter<S>,
  traits: KindTraits & { pulls: boolean; protocol: SenderProtocol },
  facets: (settings: S) => Pick<PullSource, 'payload' | 'allowedOrigins' | 'streams' | 'telemetry' | 'reader'>,
): SourceAdapter {
  return {
    kind: adapter.kind,
    label: adapter.label,
    offer: adapter.offer,
    offerHint: adapter.offerHint,
    ...traits,
    fields: adapter.fields,
    open: (raw) => {
      const parsed = adapter.settings.safeParse(raw);
      if (!parsed.success) return { status: 'broken', issues: settingsIssues(parsed.error) };
      const settings = parsed.data;
      return {
        status: 'ok',
        source: {
          label: adapter.labelOf?.(settings) ?? adapter.label,
          settings: withoutEmpty(settings),
          summary: withoutEmpty(adapter.summary(settings)),
          environmentTag: adapter.environmentTag(settings),
          traceViewerUrl: adapter.traceViewerUrl(settings),
          ...facets(settings),
        },
      };
    },
  };
}

export function pullAdapter<S>(adapter: PullAdapter<S>): SourceAdapter {
  const { telemetry } = adapter;
  const traits = {
    pulls: true,
    protocol: 'http',
    heartbeat: false,
    sourceTokens: false,
    environmentByEvent: false,
  } as const;
  return sourceKind(adapter, traits, (settings) => ({
    payload: null,
    allowedOrigins: [],
    streams: adapter.streams(settings),
    telemetry: telemetry === undefined ? null : (deps) => telemetry(deps, settings),
    reader: (deps, target, stream, limits) => adapter.reader(deps, { ...target, settings }, stream, limits),
  }));
}

export function senderAdapter<S>(adapter: SenderAdapter<S>): SourceAdapter {
  const { heartbeat, sourceTokens, environmentByEvent, protocol = 'http' } = adapter;
  const traits = { pulls: false, protocol, heartbeat, sourceTokens, environmentByEvent };
  return sourceKind(adapter, traits, (settings) => ({
    payload: adapter.payload(settings),
    allowedOrigins: adapter.allowedOrigins?.(settings) ?? [],
    streams: [],
    telemetry: null,
    reader: null,
  }));
}
