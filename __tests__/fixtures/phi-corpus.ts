import type { ErrorEventFixture } from '@tests/fixtures/error-events.ts';

export const PHI_CORPUS = [
  'Erika Mustermann',
  'Mustermann',
  'Hans-Jürgen Weißgerber',
  'Weißgerber',
  'Özlem Yıldırım',
  'Yıldırım',
  '12.04.1980',
  '1980-04-12',
  '03/07/1956',
  '12.04.80',
  '03.07.56',
  'A123456789',
  'B987654321',
  'DE89370400440532013000',
  'Hauptstraße 12',
  'Lindenallee 7a',
  '10115 Berlin',
  '80331 München',
  'erika.mustermann@web.de',
  'hj.weissgerber@t-online.de',
  '+49 176 12345678',
  '030 98765432',
  'E11.9',
  'F32.1',
  'I10',
  'Diabetes mellitus Typ 2',
  'mittelgradige depressive Episode',
  'essentielle Hypertonie',
  'Versichertennummer',
  'Geburtsdatum',
] as const;

const ZOD_CAUSE = JSON.stringify({
  name: 'ZodError',
  message: JSON.stringify([
    { code: 'invalid_type', path: ['patient', 'Erika Mustermann'], input: 'A123456789', message: 'E11.9' },
    { code: 'invalid_format', path: ['diagnosis'], input: 'F32.1 mittelgradige depressive Episode' },
  ]),
});

export function phiLadenEvent(index: number, overrides: ErrorEventFixture = {}): ErrorEventFixture {
  return {
    source: 'traces',
    kind: 'span',
    naturalKey: `phi-${index}|Erika Mustermann|A123456789`,
    rawDigest: String(index).padStart(64, 'd'),
    occurredAt: `2026-11-13T08:0${index % 10}:00.000Z`,
    service: 'Erika Mustermann (KVNR A123456789)',
    serviceVersion: '12.04.1980 Erika',
    environment: 'Patientin Erika Mustermann, E11.9',
    level: 'error Erika Mustermann',
    operation: 'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980',
    errorCode: 'E11.9 Diabetes mellitus Typ 2',
    exceptionType: 'Patient Hans-Jürgen Weißgerber F32.1',
    message:
      'Abrechnung fehlgeschlagen für Erika Mustermann, Geburtsdatum 12.04.1980, Versichertennummer A123456789, IBAN DE89370400440532013000, Hauptstraße 12, 10115 Berlin, erika.mustermann@web.de, +49 176 12345678, Diagnose E11.9 Diabetes mellitus Typ 2, F32.1 mittelgradige depressive Episode, I10 essentielle Hypertonie',
    exceptionMessage:
      'Hans-Jürgen Weißgerber (B987654321), 03/07/1956, Lindenallee 7a, 80331 München, hj.weissgerber@t-online.de, 030 98765432, I10',
    exceptionCause: ZOD_CAUSE,
    stacktrace: [
      'Error: Abrechnung für Özlem Yıldırım (1980-04-12, E11.9) fehlgeschlagen',
      '    at bill (apps/backend/flows/realtime-get.ts:12:3)',
      '    at Erika Mustermann (apps/backend/flows/Erika Mustermann.ts:3:1)',
      '    at x (/home/A123456789/F32.1.ts:1:1)',
    ].join('\n'),
    traceId: '7bf92f3577b34da6a3ce929d0e0e4739',
    spanId: '20f067aa0ba902b9',
    ...overrides,
  };
}

export function phiMessageEvent(index: number, overrides: ErrorEventFixture = {}): ErrorEventFixture {
  return phiLadenEvent(index, {
    service: 'shop-backend',
    serviceVersion: 'development',
    environment: 'development',
    level: 'error',
    operation: 'flow.billing-submit',
    errorCode: 'BILLING-SUBMIT_FAILED',
    exceptionType: 'ZodError',
    ...overrides,
  });
}

export function phiAgentOutput(): Record<string, string> {
  return {
    title: 'Abrechnung für Erika Mustermann schlägt fehl',
    summary: 'Patientin Erika Mustermann (geb. 12.04.1980, KVNR A123456789) kann nicht abgerechnet werden.',
    suspectedRootCause:
      'Die Diagnose E11.9 Diabetes mellitus Typ 2 wird abgelehnt, weil die IBAN DE89370400440532013000 fehlt.',
    reproduction: '1. Patient Hans-Jürgen Weißgerber anlegen. 2. F32.1 erfassen. 3. erika.mustermann@web.de eintragen.',
    expectedResult: 'Für Özlem Yıldırım (Lindenallee 7a, 80331 München) wird die Prüfung I10 übersprungen.',
    severityReason: 'Betrifft Versichertennummer A123456789.',
    confidenceReason: 'Nur ein Fall: +49 176 12345678.',
  };
}

function variants(text: string): string[] {
  const lower = text.toLowerCase();
  const decoded = (() => {
    try {
      return decodeURIComponent(text.replaceAll('+', ' ')).toLowerCase();
    } catch {
      return lower;
    }
  })();
  return [lower, decoded];
}

export function corpusHits(text: string): string[] {
  const haystacks = variants(text);
  return PHI_CORPUS.filter((token) => haystacks.some((haystack) => haystack.includes(token.toLowerCase())));
}
