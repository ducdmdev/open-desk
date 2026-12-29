import type { SanitizedErrorEvent } from '@desk/domain/ingest.ts';
import { MAX_OPERATION_LENGTH } from '@desk/utilities/allowlist-formats.ts';
import type { FingerprintParts } from '@desk/utilities/fingerprint.ts';

export const STRUCTURED_MAX_OPERATION = MAX_OPERATION_LENGTH;

export type StructuredErrorEvent = Omit<SanitizedErrorEvent, 'message'> & {
  message: '';
  fingerprint: string;
};

export function structuredKeyParts(event: StructuredErrorEvent): FingerprintParts {
  return {
    service: event.service,
    kind: event.kind,
    codeOrType: event.errorCode ?? event.exceptionType,
    operation: event.operation,
    failureKind: event.failureKind,
    messageTemplate: '',
  };
}
