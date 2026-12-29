import { sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { logRecordsToEvents } from '@desk/scan/adapters/victoria/logs.ts';
import { allowValue } from '@desk/utilities/allowlist-formats.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { describe, expect, test } from 'vitest';

const PASSWORD_RESET = '/auth/login/password-reset';
const CREDENTIALS = '/auth/login/credentials';

function wireBoundaryRecord(topic: string): Record<string, unknown> {
  return {
    _time: '2026-11-19T10:00:00Z',
    _msg: 'http request rejected at wire boundary',
    'service.name': 'shop-backend',
    'deployment.environment': 'development',
    level: 'error',
    topic,
    step: 'validate',
    code: 'VALIDATION_ERROR',
  };
}

describe('an HTTP wire-boundary log record, from Victoria line to issue text', () => {
  test.concurrent('keeps its route through the event, the key parts and the hash', async () => {
    const scope = createScope();
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');
      const fingerprint = await scope.resolve(fingerprintUtility);
      const keyPartsOf = (topic: string) => {
        const sanitized = sanitizeErrorEvent(redact, logRecordsToEvents([wireBoundaryRecord(topic)]).events[0]);
        if (sanitized.status !== 'ok') throw new Error('record did not sanitize');
        return { event: sanitized.event, parts: fingerprint.keyParts(sanitized.event) };
      };
      const reset = keyPartsOf(PASSWORD_RESET);
      const credentials = keyPartsOf(CREDENTIALS);

      expect({
        eventOperation: reset.event.operation,
        keyPartsOperation: reset.parts.operation,
        code: reset.parts.codeOrType,
        sameHash: fingerprint.hash(reset.parts) === fingerprint.hash(credentials.parts),
      }).toEqual({
        eventOperation: PASSWORD_RESET,
        keyPartsOperation: PASSWORD_RESET,
        code: 'VALIDATION_ERROR',
        sameHash: false,
      });
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('keeps the route through the operation format the agent reads', async () => {
    const scope = createScope();
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');
      const fingerprint = await scope.resolve(fingerprintUtility);
      const sanitized = sanitizeErrorEvent(redact, logRecordsToEvents([wireBoundaryRecord(PASSWORD_RESET)]).events[0]);
      if (sanitized.status !== 'ok') throw new Error('record did not sanitize');
      const parts = fingerprint.keyParts(sanitized.event);

      expect(allowValue('operation', parts.operation)).toBe(PASSWORD_RESET);
    } finally {
      void scope.dispose();
    }
  });
});
