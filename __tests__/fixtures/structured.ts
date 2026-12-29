import type { SanitizedErrorEvent } from '@desk/domain/ingest.ts';
import { type StructuredDeps, toStructuredEvent } from '@desk/domain/structured-event.ts';
import type { StructuredErrorEvent } from '@desk/domain/structured-wire.ts';

export const STRUCTURED_SERVICES = ['shop-backend', 'shop-frontend', 'shop-worker'];

type Utilities = Pick<StructuredDeps, 'redact' | 'fingerprint'>;

export function structuredDeps(
  utilities: Utilities,
  overrides: Partial<Pick<StructuredDeps, 'services' | 'environmentTag'>> = {},
): StructuredDeps {
  return {
    redact: utilities.redact,
    fingerprint: utilities.fingerprint,
    services: STRUCTURED_SERVICES,
    environmentTag: 'development',
    ...overrides,
  };
}

export function emitStructured(
  utilities: Utilities,
  event: SanitizedErrorEvent,
  overrides: Partial<Pick<StructuredDeps, 'services' | 'environmentTag'>> = {},
): StructuredErrorEvent {
  const outcome = toStructuredEvent(structuredDeps(utilities, overrides), event);
  if (outcome.status !== 'ok') throw new Error(`fixture is not sendable: ${outcome.reason}`);
  return outcome.event;
}
