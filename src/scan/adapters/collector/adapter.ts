import { httpUrlInput, PAYLOAD_PROFILES, queryTokenInput, type SourceField } from '@desk/domain/source-kinds.ts';
import { type SourceAdapter, senderAdapter } from '@desk/scan/adapters/adapter.ts';
import { ENVIRONMENT_TAG_FIELD, TRACE_VIEWER_FIELD } from '@desk/scan/adapters/fields.ts';
import { z } from 'zod';

const CollectorSettingsSchema = z
  .object({
    environmentTag: queryTokenInput,
    payload: z.enum(PAYLOAD_PROFILES),
    tracesUiUrl: httpUrlInput.nullish(),
  })
  .strict();

type CollectorKindSettings = z.output<typeof CollectorSettingsSchema>;

const FIELDS: readonly SourceField[] = [
  ENVIRONMENT_TAG_FIELD,
  {
    name: 'payload',
    label: 'What it sends',
    choices: [
      { value: 'redacted', label: 'Messages', hint: 'Personal data is hidden before they leave your network.' },
      { value: 'structured', label: 'No messages', hint: 'Only fields, such as service, error code and version.' },
    ],
  },
  TRACE_VIEWER_FIELD,
];

export const collectorKind: SourceAdapter = senderAdapter<CollectorKindSettings>({
  kind: 'collector',
  label: 'Collector',
  offer: 'A collector runs next to my logs',
  offerHint: 'For logs that the desk cannot reach.',
  heartbeat: true,
  sourceTokens: false,
  environmentByEvent: false,
  fields: FIELDS,
  settings: CollectorSettingsSchema,
  summary: ({ environmentTag, payload }) => ({ environmentTag, payload }),
  environmentTag: (settings) => settings.environmentTag,
  traceViewerUrl: (settings) => settings.tracesUiUrl ?? null,
  payload: (settings) => settings.payload,
});
