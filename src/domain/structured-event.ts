import { readsService } from '@desk/domain/error-sources.ts';
import { type SanitizedErrorEvent, strictestForm } from '@desk/domain/ingest.ts';
import type { StructuredErrorEvent } from '@desk/domain/structured-wire.ts';
import { allowStructured } from '@desk/utilities/allowlist-formats.ts';
import type { FingerprintUtility } from '@desk/utilities/fingerprint.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import { textDigest } from '@desk/utilities/storable-text.ts';

export type IngestBatch =
  | { payload: 'redacted'; events: readonly SanitizedErrorEvent[] }
  | { payload: 'structured'; events: readonly StructuredErrorEvent[] };

export type StructuredDeps = {
  redact: RedactUtility;
  fingerprint: Pick<FingerprintUtility, 'keyParts' | 'hash'>;
  services: readonly string[];
  environmentTag: string;
};

export type StructuredRejection = 'not_sanitisable' | 'service_not_configured';

export type StructuredOutcome =
  | { status: 'ok'; event: StructuredErrorEvent }
  | { status: 'rejected'; reason: StructuredRejection };

const NUMBER_IN_A_NAME = /[A-Za-z]\d{2}(?![A-Za-z])|(?<![A-Za-z])\d{2}[A-Za-z]/;

export function toStructuredEvent(deps: StructuredDeps, event: SanitizedErrorEvent): StructuredOutcome {
  const resanitised = strictestForm(deps.redact, event);
  if (resanitised.status !== 'ok') return { status: 'rejected', reason: 'not_sanitisable' };
  const settled = resanitised.event;
  const parts = deps.fingerprint.keyParts(settled);
  const fingerprint = deps.fingerprint.hash(parts);
  if (!readsService(deps.services, settled.service)) return { status: 'rejected', reason: 'service_not_configured' };
  const operation =
    parts.operation === null || NUMBER_IN_A_NAME.test(parts.operation)
      ? null
      : allowStructured('operation', deps.redact.strictest.redactText(parts.operation).trim());
  return {
    status: 'ok',
    event: {
      source: settled.source,
      kind: settled.kind,
      naturalKey: textDigest(settled.naturalKey),
      rawDigest: settled.rawDigest,
      occurredAt: settled.occurredAt,
      service: settled.service,
      serviceVersion: allowStructured('serviceVersion', settled.serviceVersion),
      environment: settled.environment === deps.environmentTag ? deps.environmentTag : null,
      level: allowStructured('level', settled.level),
      operation,
      errorCode: allowStructured('errorCode', settled.errorCode),
      exceptionType: allowStructured('exceptionType', settled.exceptionType),
      failureKind: allowStructured('failureKind', settled.failureKind),
      setupStep: allowStructured('setupStep', settled.setupStep),
      message: '',
      exceptionMessage: null,
      exceptionCause: null,
      stacktrace: null,
      frames: settled.frames,
      traceId: allowStructured('traceId', settled.traceId),
      spanId: allowStructured('spanId', settled.spanId),
      fingerprint,
    },
  };
}
