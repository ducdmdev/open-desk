import { COLLECTOR_MAX_SOURCE_FAILURES, HEARTBEAT_ERROR_CODE } from '@desk/domain/collector.ts';
import type { ScanTarget } from '@desk/domain/error-sources.ts';
import type { PayloadProfile, SourceFetch } from '@desk/domain/source-kinds.ts';
import type { CentralTransport } from '@desk/resources/central-transport.ts';
import type { ScanTimer } from '@desk/resources/scan-timer.ts';
import type { PullSource } from '@desk/scan/adapters/adapter.ts';
import { createHandshake } from '@desk/scan/collector-handshake.ts';
import type { FileCursorStore } from '@desk/scan/file-cursor-store.ts';
import { createHeartbeatClient, type HeartbeatResult, type HeartbeatSource } from '@desk/scan/heartbeat-client.ts';
import { httpSink } from '@desk/scan/http-sink.ts';
import { createScanLoop, type ScanLoop } from '@desk/scan/scanner.ts';
import type { EventSink } from '@desk/scan/sink.ts';
import { DEFAULT_SCAN_LIMITS, type SourceReader } from '@desk/scan/source.ts';
import { staticScanTargets } from '@desk/scan/targets.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { FingerprintUtility } from '@desk/utilities/fingerprint.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';

const MAX_BACKOFF_MS = 15 * 60_000;
const HANDSHAKE_NOT_ACCEPTED = 'handshake_not_accepted';

export type CollectorSettings = {
  target: ScanTarget<PullSource>;
  environmentTag: string;
  payload: PayloadProfile;
  version: string;
  intervalMs: number;
  backfillMs: number;
};

export type CollectorDeps = {
  settings: CollectorSettings;
  transport: CentralTransport;
  fetch: SourceFetch;
  cursors: FileCursorStore;
  clock: DateUtility;
  redact: RedactUtility;
  fingerprint: FingerprintUtility;
  timer: ScanTimer;
  log: LogUtility;
};

export type Collector = {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
  health(): { healthy: boolean };
};

const readNothing: SourceReader = async function* () {
  yield { status: 'error', error: HANDSHAKE_NOT_ACCEPTED };
};

function readingWhile(isAccepted: () => boolean, target: ScanTarget<PullSource>): ScanTarget<PullSource> {
  const { reader } = target.source;
  if (reader === null) return target;
  return {
    ...target,
    source: { ...target.source, reader: (...args) => (isAccepted() ? reader(...args) : readNothing) },
  };
}

function errorCodeOrNull(error: string | null): string | null {
  if (error === null) return null;
  return HEARTBEAT_ERROR_CODE.test(error) ? error : 'unknown_error';
}

export function createCollector(deps: CollectorDeps): Collector {
  const { settings, log } = deps;
  const { target } = settings;
  const handshake = createHandshake(log);
  const heartbeat = createHeartbeatClient(deps.transport, {
    errorSourceKey: target.key,
    collectorVersion: settings.version,
    environmentTag: settings.environmentTag,
    payload: settings.payload,
    intervalMs: settings.intervalMs,
  });
  const sources = target.source.streams;
  const base = staticScanTargets([readingWhile(() => handshake.isAccepted(), target)]);
  let handshakeTriedThisTick = false;

  const underProfile = (configured: ScanTarget<PullSource>): ScanTarget<PullSource> => {
    const privacy = handshake.privacy();
    return privacy === undefined ? configured : { ...configured, privacy };
  };

  const sourceStates = async (): Promise<HeartbeatSource[]> => {
    const views = await deps.cursors.cursorViews(target.key);
    const state = loop.state(target.key);
    return sources.map((source) => ({
      source,
      watermarkAt: views.find((view) => view.source === source)?.watermarkAt ?? null,
      failures: state?.sources.find((entry) => entry.source === source)?.failures ?? 0,
      lastError: errorCodeOrNull(views.find((view) => view.source === source)?.lastError ?? null),
    }));
  };

  const sendHeartbeat = async (): Promise<void> => {
    let result: HeartbeatResult;
    try {
      result = await heartbeat.send(await sourceStates());
    } catch {
      result = { status: 'failed', reason: 'heartbeat_exception' };
    }
    handshake.record(result);
  };

  const pushing = httpSink({
    transport: deps.transport,
    ...(settings.payload === 'structured'
      ? ({
          payload: 'structured',
          redact: deps.redact,
          fingerprint: deps.fingerprint,
          services: target.services,
          environmentTag: settings.environmentTag,
        } as const)
      : ({ payload: 'redacted' } as const)),
    log,
    onRefused: (httpStatus) => handshake.refuse(httpStatus),
  });
  const sink: EventSink = {
    push: async (errorSourceKey, events) =>
      handshake.isAccepted()
        ? pushing.push(errorSourceKey, events)
        : { status: 'error', reason: HANDSHAKE_NOT_ACCEPTED },
  };

  const loop: ScanLoop = createScanLoop(
    {
      fetch: deps.fetch,
      clock: deps.clock,
      redact: deps.redact,
      cursors: deps.cursors,
      sink,
      limits: { ...DEFAULT_SCAN_LIMITS, backfillMs: settings.backfillMs },
      targets: {
        list: async () => {
          if (!handshake.isAccepted()) {
            handshakeTriedThisTick = true;
            await sendHeartbeat();
          }
          if (!handshake.isAccepted()) return [];
          return (await base.list()).map(underProfile);
        },
        find: async (key) => {
          if (!handshake.isAccepted()) return { status: 'not_found' };
          const found = await base.find(key);
          return found.status === 'ok' ? { status: 'ok', target: underProfile(found.target) } : found;
        },
      },
      timer: deps.timer,
      log,
      afterTick: async () => {
        const alreadyAttempted = handshakeTriedThisTick;
        handshakeTriedThisTick = false;
        if (alreadyAttempted && !handshake.isAccepted()) return;
        await sendHeartbeat();
      },
    },
    { intervalMs: settings.intervalMs, maxBackoffMs: Math.max(settings.intervalMs, MAX_BACKOFF_MS) },
  );

  return {
    start: () => loop.start(),
    stop: () => loop.stop(),
    tick: () => loop.tick(),
    health: () => ({
      healthy:
        handshake.isHealthy() &&
        (loop.state(target.key)?.sources ?? []).every((entry) => entry.failures < COLLECTOR_MAX_SOURCE_FAILURES),
    }),
  };
}
