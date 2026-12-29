import { readFileSync } from 'node:fs';
import { type ErrorEvent, type SanitizeResult, sanitizeErrorEvent, strictestForm } from '@desk/domain/ingest.ts';
import { createVictoriaHttp } from '@desk/resources/victoria-http.ts';
import { DEFAULT_VICTORIA_LIMITS } from '@desk/scan/adapters/victoria/limits.ts';
import { createLogsReader } from '@desk/scan/adapters/victoria/logs.ts';
import { createTracesReader } from '@desk/scan/adapters/victoria/traces.ts';
import type { SourceReader } from '@desk/scan/source.ts';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { type FingerprintUtility, fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { PRIVACY_PROFILES, type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { createFakeVictoria, parseLogsJson } from '@scripts/fake-victoria.ts';
import {
  backendLogEvent,
  type ErrorEventFixture,
  erroredSpanEvent,
  frontendOtlpEvent,
} from '@tests/fixtures/error-events.ts';
import { CORPUS_TEXTS } from '@tests/fixtures/external-prose.ts';
import { PHI_CORPUS, phiLadenEvent, phiMessageEvent } from '@tests/fixtures/phi-corpus.ts';
import { HIDDEN_MESSAGES, ORDINARY_MESSAGES } from '@tests/fixtures/privacy-corpus.ts';
import { devTarget, victoriaFixtureData } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';

type Utilities = { redact: RedactUtility; fingerprint: FingerprintUtility; clock: DateUtility };

async function withUtilities(run: (utilities: Utilities) => void | Promise<void>): Promise<void> {
  const scope = createScope({});
  try {
    await run({
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      clock: await scope.resolve(dateUtility),
    });
  } finally {
    void scope.dispose();
  }
}

function hashOf({ fingerprint }: Utilities, result: SanitizeResult): string {
  return result.status === 'ok' ? fingerprint.hash(fingerprint.keyParts(result.event)) : 'invalid';
}

function expectSameHashes(utilities: Utilities, raws: readonly unknown[]): void {
  for (const raw of raws) {
    const expected = hashOf(utilities, strictestForm(utilities.redact, raw));
    for (const profile of PRIVACY_PROFILES) {
      const sent = sanitizeErrorEvent(utilities.redact.forProfile(profile), raw);
      const arrived = sent.status === 'ok' ? strictestForm(utilities.redact, sent.event) : sent;

      expect(hashOf(utilities, arrived), `${profile}: ${JSON.stringify(raw).slice(0, 400)}`).toBe(expected);
    }
  }
}

function eventsWith(text: string): ErrorEventFixture[] {
  return [
    erroredSpanEvent({ message: text }),
    erroredSpanEvent({ message: 'request failed', exceptionMessage: text }),
    erroredSpanEvent({ message: `KV read failed: ${text}`, errorCode: null, exceptionType: null, operation: text }),
    erroredSpanEvent({ errorCode: text, exceptionType: 'TraceError' }),
    erroredSpanEvent({ errorCode: null, exceptionType: text }),
    backendLogEvent({ message: `"${text}" was rejected for name=${text}` }),
  ];
}

async function drain(clock: DateUtility, reader: SourceReader | null, from: string, to: string) {
  if (reader === null) throw new Error('the fixture target has no reader');
  const events: ErrorEvent[] = [];
  const start = clock.parseIso(from);
  for await (const page of reader({ replayFrom: start, from: start, to: clock.parseIso(to) })) {
    if (page.status === 'page') events.push(...page.events);
  }
  return events;
}

async function victoriaEvents(clock: DateUtility): Promise<ErrorEvent[]> {
  const live = new URL('../fixtures/victoria/live-shapes.ndjson', import.meta.url);
  const sets = [
    { data: victoriaFixtureData(), from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' },
    {
      data: { logs: parseLogsJson(readFileSync(live, 'utf8')), traces: [] },
      from: '2026-11-17T08:59:00Z',
      to: '2026-11-17T09:10:00Z',
    },
  ];
  const events: ErrorEvent[] = [];
  for (const { data, from, to } of sets) {
    const fake = createFakeVictoria(clock, data);
    const victoria = createVictoriaHttp((url, init) => fake.request(url, init));
    const target = devTarget({ services: ['shop-backend', 'shop-frontend', 'shop-worker', 'kiosk'] });
    for (const create of [createLogsReader, createTracesReader]) {
      const reader = create({ victoria, clock }, target, DEFAULT_VICTORIA_LIMITS);
      events.push(...(await drain(clock, reader, from, to)));
    }
  }
  return events;
}

const TEXTS = [...ORDINARY_MESSAGES, ...HIDDEN_MESSAGES.map((fixture) => fixture.input)];
const PATIENT_TEXTS = [...PHI_CORPUS, ...CORPUS_TEXTS];

describe('fingerprints under the privacy profiles', () => {
  test.concurrent('an event cleaned before by any profile hashes like the raw one, over both new corpora', async () => {
    await withUtilities((utilities) => {
      expectSameHashes(utilities, TEXTS.flatMap(eventsWith));
    });
  });

  test.concurrent('the same holds over the patient data corpus', async () => {
    await withUtilities((utilities) => {
      expectSameHashes(utilities, [
        ...PATIENT_TEXTS.flatMap(eventsWith),
        ...PATIENT_TEXTS.map((_, index) => phiLadenEvent(index)),
        phiMessageEvent(1),
        backendLogEvent(),
        frontendOtlpEvent(),
        erroredSpanEvent(),
      ]);
    });
  });

  test.concurrent('the same holds over the Victoria fixtures', async () => {
    await withUtilities(async (utilities) => {
      const events = await victoriaEvents(utilities.clock);

      expect(events.length).toBeGreaterThan(5);
      expectSameHashes(utilities, events);
    });
  });

  test.concurrent.each([
    ['customer Miller not found', 'customer Smith not found'],
    ['no basket for miller@example.com', 'no basket for smith@example.com'],
    ['payout to DE89370400440532013000 rejected', 'payout to GB29NWBK60161331926819 rejected'],
  ])('"%s" and "%s" are one ticket, whatever profile cleaned them first', async (first, second) => {
    await withUtilities((utilities) => {
      const hashes = [first, second].flatMap((message) =>
        PRIVACY_PROFILES.map((profile) => {
          const sent = sanitizeErrorEvent(utilities.redact.forProfile(profile), erroredSpanEvent({ message }));
          return hashOf(utilities, sent.status === 'ok' ? strictestForm(utilities.redact, sent.event) : sent);
        }),
      );

      expect(new Set(hashes).size).toBe(1);
      expect(hashes[0]).not.toBe('invalid');
    });
  });
});
