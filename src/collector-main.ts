import { loadCollectorConfig } from '@desk/collector-config.ts';
import { createCollectorApp } from '@desk/http/collector-app.ts';
import { centralSettings, centralTransport } from '@desk/resources/central-transport.ts';
import { collectorStateStorage } from '@desk/resources/collector-state-storage.ts';
import { scanTimer } from '@desk/resources/scan-timer.ts';
import { sourceHttp } from '@desk/resources/source-http.ts';
import { createCollector } from '@desk/scan/collector.ts';
import { checkStateDirectoryWritable, fileCursorStore } from '@desk/scan/file-cursor-store.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { COLLECTOR_LOG_SERVICE_NAME, logContext, logUtility } from '@desk/utilities/log.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';

const loaded = loadCollectorConfig(process.env);
if (loaded.status === 'invalid') {
  const deployment = process.env.DESK_DEPLOYMENT?.trim() ?? '';
  const scope = createScope({
    tags: [logContext({ service: COLLECTOR_LOG_SERVICE_NAME, deployment: deployment === '' ? null : deployment })],
  });
  (await scope.resolve(logUtility)).error('desk collector configuration is invalid', {
    'error.source': 'startup.collector',
    code: 'invalid_collector_config',
    issues: loaded.issues.map((issue) => `${issue.key} ${issue.code}`),
  });
  process.exit(1);
}

const { config } = loaded;
const scope = createScope({
  tags: [
    logContext({ service: COLLECTOR_LOG_SERVICE_NAME, deployment: config.deployment }),
    centralSettings({ baseUrl: config.centralUrl, token: config.token, version: config.version }),
  ],
});
const log = await scope.resolve(logUtility);
const storage = await scope.resolve(collectorStateStorage);

const writable = await checkStateDirectoryWritable(storage, config.stateDir);
if (writable.status === 'failed') {
  log.error('desk collector state directory is not writable', {
    'error.source': 'startup.collector',
    code: 'state_dir_not_writable',
    errno: writable.code,
  });
  process.exit(1);
}

const clock = await scope.resolve(dateUtility);
const collector = createCollector({
  settings: {
    target: config.target,
    environmentTag: config.environmentTag,
    payload: config.payload,
    version: config.version,
    intervalMs: config.intervalMs,
    backfillMs: config.backfillMs,
  },
  transport: await scope.resolve(centralTransport),
  fetch: await scope.resolve(sourceHttp),
  cursors: fileCursorStore({ storage, directory: config.stateDir, clock, log }),
  clock,
  redact: await scope.resolve(redactUtility),
  fingerprint: await scope.resolve(fingerprintUtility),
  timer: await scope.resolve(scanTimer),
  log,
});

const server = Bun.serve({
  port: config.port,
  fetch: createCollectorApp({ version: config.version, health: collector.health }).fetch,
});
log.info(`desk collector listening on :${server.port}`);
collector.start();
log.info(
  `desk collector pushing error source ${config.errorSourceKey} (${config.payload}) to ${config.centralUrl} every ${config.intervalMs / 1000}s`,
);

const shutdown = async (): Promise<void> => {
  await collector.stop();
  await server.stop();
  await scope.dispose();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
