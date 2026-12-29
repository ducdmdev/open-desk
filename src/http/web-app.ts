import { type WebSource, webRoutes } from '@desk/http/static.ts';
import { WEB_LOG_SERVICE_NAME } from '@desk/utilities/log.ts';
import { Hono } from 'hono';

export type WebAppDeps = { version: string; source: WebSource };

const INDEX_FILE = 'index.html';

export function createWebApp(deps: WebAppDeps): Hono {
  const app = new Hono();
  app.get('/health/version', (c) => c.json({ version: deps.version }));
  app.get('/health', async (c) => {
    const ok = (await deps.source.read(INDEX_FILE)) !== null;
    return c.json({ ok, name: WEB_LOG_SERVICE_NAME, version: deps.version }, ok ? 200 : 503);
  });
  app.route('/', webRoutes(deps.source));
  return app;
}
