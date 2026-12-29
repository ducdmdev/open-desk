import { COLLECTOR_LOG_SERVICE_NAME } from '@desk/utilities/log.ts';
import { Hono } from 'hono';

export type CollectorAppDeps = { version: string; health: () => { healthy: boolean } };

export function createCollectorApp(deps: CollectorAppDeps): Hono {
  const app = new Hono();
  app.get('/health/version', (c) => c.json({ version: deps.version }));
  app.get('/health', (c) => {
    const { healthy } = deps.health();
    return c.json(
      { ok: healthy, name: COLLECTOR_LOG_SERVICE_NAME, version: deps.version, scan: { healthy } },
      healthy ? 200 : 503,
    );
  });
  return app;
}
