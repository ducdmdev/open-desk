import { readDeskConfig } from '@desk/config.ts';

export type ConfigCheck = { status: 'ok' } | { status: 'invalid'; issues: string[] };

export function checkDeskConfig(env: Record<string, string | undefined>): ConfigCheck {
  const loaded = readDeskConfig(env);
  return loaded.status === 'ok' ? { status: 'ok' } : loaded;
}

if (import.meta.main) {
  const result = checkDeskConfig(process.env);
  if (result.status === 'invalid') {
    for (const issue of result.issues) console.error(`[config] ${issue}`);
    process.exit(1);
  }
  console.log('desk config ok');
}
