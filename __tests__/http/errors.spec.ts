import { getErrorDetail, getEvidence } from '@desk/domain/errors.ts';
import { sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { errorAttributes } from '@desk/http/errors.ts';
import { logRecordsToEvents } from '@desk/scan/adapters/victoria/logs.ts';
import { withWatcher } from '@tests/github/harness.ts';
import { describe, expect, test } from 'vitest';

describe('errorAttributes', () => {
  test.concurrent.each([
    ['ECONNRESET', 'TypeError', new TypeError('synthetic', { cause: { code: 'ECONNRESET' } })],
    ['ConnectionRefused', 'Error', Object.assign(new Error('synthetic'), { code: 'ConnectionRefused' })],
    ['42P01', 'Error', new Error('synthetic', { cause: { code: '42P01' } })],
  ])('a request failed with %s is stored on the ticket with that code and %s', async (code, type, error) => {
    await withWatcher(async (h) => {
      const [event] = logRecordsToEvents([
        {
          _time: '2026-11-18T10:00:00Z',
          _stream_id: 'desk-stream',
          _msg: 'desk request failed',
          level: 'error',
          'service.name': 'desk',
          'deployment.environment': 'development',
          'error.source': 'http.request',
          ...errorAttributes(error),
        },
      ]).events;
      if (event === undefined) throw new Error('no event for the desk log line');
      const sanitized = sanitizeErrorEvent(h.ingestDeps.redact.forProfile('healthcare-de'), event);
      if (sanitized.status !== 'ok') throw new Error('desk record did not sanitize');
      expect(sanitized.event).toMatchObject({ errorCode: code, exceptionType: type, operation: 'http.request' });

      const [key] = await h.ingest([event]);
      const deps = { db: h.db, clock: h.clock, access: SYSTEM_ACCESS, sourceKinds: h.auth.sourceKinds };
      const detail = await getErrorDetail(deps, key ?? 'missing');
      const evidence = await getEvidence(deps, key ?? 'missing');

      expect(detail).toMatchObject({
        kind: 'found',
        value: { facts: { service: 'desk', operation: 'http.request', errorCode: code } },
      });
      expect(evidence).toMatchObject({ kind: 'found', value: { errorCode: code, exceptionType: type } });
      expect(h.issueCreates()).toEqual([]);
    });
  });

  test.concurrent('takes the code an error carries itself, as a failed fetch in Bun does', () => {
    const refused = Object.assign(new Error('synthetic'), { code: 'ConnectionRefused' });

    expect(errorAttributes(refused)).toEqual({ 'exception.type': 'Error', code: 'ConnectionRefused' });
  });

  test.concurrent('classifies a thrown value that is not an Error without a code', () => {
    expect(errorAttributes('boom')).toEqual({ 'exception.type': 'non-error' });
  });
});
