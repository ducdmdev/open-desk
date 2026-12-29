import { type SourceAdapter, senderAdapter } from '@desk/scan/adapters/adapter.ts';
import { type OriginsSettings, originsKind } from '@desk/scan/adapters/origins.ts';

export const HTTP_KIND = 'http';

export const httpKind: SourceAdapter = senderAdapter<OriginsSettings>({
  ...originsKind,
  kind: HTTP_KIND,
  label: 'HTTP request',
  offer: 'My program can send an HTTP request',
  offerHint: 'You get a token and a line to paste. No library needed.',
  heartbeat: false,
  sourceTokens: true,
  environmentByEvent: true,
  payload: () => 'redacted',
});
