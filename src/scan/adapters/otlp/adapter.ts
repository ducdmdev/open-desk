import { type SourceAdapter, senderAdapter } from '@desk/scan/adapters/adapter.ts';
import { type OriginsSettings, originsKind } from '@desk/scan/adapters/origins.ts';

export const OTLP_KIND = 'otlp';

export const otlpKind: SourceAdapter = senderAdapter<OriginsSettings>({
  ...originsKind,
  kind: OTLP_KIND,
  label: 'OpenTelemetry',
  offer: 'My program uses OpenTelemetry',
  offerHint: 'You get a token and 3 variables to set.',
  protocol: 'otlp',
  heartbeat: false,
  sourceTokens: true,
  environmentByEvent: true,
  payload: () => 'redacted',
});
