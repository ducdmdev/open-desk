import { fileURLToPath } from 'node:url';
import { diskWebSource } from '@desk/http/static.ts';
import { createWebApp } from '@desk/http/web-app.ts';
import { logContext, logUtility, WEB_LOG_SERVICE_NAME } from '@desk/utilities/log.ts';
import { loadWebConfig } from '@desk/web-config.ts';
import { createScope } from '@pumped-fn/lite';

const scope = createScope({ tags: [logContext({ service: WEB_LOG_SERVICE_NAME, deployment: null })] });
const log = await scope.resolve(logUtility);

const loaded = loadWebConfig(process.env);
if (loaded.status === 'invalid') {
  log.error('desk web configuration is invalid', {
    'error.source': 'startup.web',
    code: 'invalid_web_config',
    issues: loaded.issues.map((issue) => `${issue.key} ${issue.code}`),
  });
  process.exit(1);
}

const { config } = loaded;
const server = Bun.serve({
  port: config.port,
  fetch: createWebApp({
    version: config.version,
    source: diskWebSource(fileURLToPath(new URL('../dist/web', import.meta.url))),
  }).fetch,
});
log.info(`desk web listening on :${server.port}`);

const shutdown = async (): Promise<void> => {
  await server.stop();
  await scope.dispose();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
