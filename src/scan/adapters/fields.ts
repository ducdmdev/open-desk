import type { SourceField } from '@desk/domain/source-kinds.ts';

export const ENVIRONMENT_TAG_FIELD: SourceField = {
  name: 'environmentTag',
  advanced: true,
  label: 'Environment tag',
  hint: 'Change it if your logs use another name.',
  placeholder: 'production',
};

export const TRACE_VIEWER_FIELD: SourceField = {
  name: 'tracesUiUrl',
  advanced: true,
  label: 'Trace viewer',
  hint: 'Tickets then link to the trace.',
  placeholder: 'https://traces.example.com',
};
