import { backendLogEvent, type ErrorEventFixture, erroredSpanEvent } from '@tests/fixtures/error-events.ts';

export function traceIds(prefix: string, count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `${prefix}${index.toString(16).padStart(32 - prefix.length, '0')}`,
  );
}

function stamp(index: number): string {
  return `2026-11-13T09:${(10 + index).toString().padStart(2, '0')}:00.000Z`;
}

export function logCaptures(ids: readonly string[], overrides: ErrorEventFixture = {}, tag = ''): ErrorEventFixture[] {
  return ids.map((traceId, index) =>
    backendLogEvent({
      naturalKey: `logs|capture${tag}|${traceId}`,
      rawDigest: index.toString(16).padStart(64, '0'),
      occurredAt: stamp(index),
      traceId,
      spanId: null,
      ...overrides,
    }),
  );
}

export function spanCaptures(ids: readonly string[], overrides: ErrorEventFixture = {}): ErrorEventFixture[] {
  return ids.map((traceId, index) =>
    erroredSpanEvent({
      naturalKey: `${traceId}|span`,
      rawDigest: (index + 100).toString(16).padStart(64, '0'),
      occurredAt: stamp(index),
      traceId,
      spanId: index.toString(16).padStart(16, '1'),
      ...overrides,
    }),
  );
}
