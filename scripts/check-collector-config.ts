import { loadCollectorConfig } from '@desk/collector-config.ts';

export type CollectorConfigCheck = { status: 'ok' } | { status: 'invalid'; issues: string[] };

export function checkCollectorConfig(env: Record<string, string | undefined>): CollectorConfigCheck {
  const result = loadCollectorConfig(env);
  if (result.status === 'ok') return { status: 'ok' };
  return { status: 'invalid', issues: result.issues.map((issue) => `${issue.key}: ${issue.code}`) };
}

if (import.meta.main) {
  const result = checkCollectorConfig(process.env);
  if (result.status === 'invalid') {
    for (const issue of result.issues) console.error(`[config] ${issue}`);
    process.exit(1);
  }
  console.log('desk collector config ok');
}
