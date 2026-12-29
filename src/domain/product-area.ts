import { allowValue } from '@desk/utilities/allowlist-formats.ts';
import {
  COLLECTOR_LOG_SERVICE_NAME,
  DESK_LOG_ERROR_SOURCES,
  LOG_SERVICE_NAME,
  WEB_LOG_SERVICE_NAME,
} from '@desk/utilities/log.ts';

const DESK_AREA = 'desk';
const DESK_SERVICES: ReadonlySet<string> = new Set([
  LOG_SERVICE_NAME,
  COLLECTOR_LOG_SERVICE_NAME,
  WEB_LOG_SERVICE_NAME,
]);
const NO_SERVICE: ReadonlySet<string> = new Set(['unknown', 'unknown-service']);
const WORD_SEPARATOR = /[-._/]+/;

function operationArea(operation: string): string | null {
  if (DESK_LOG_ERROR_SOURCES.some((source) => source === operation)) return DESK_AREA;
  return operation.split(WORD_SEPARATOR).find((word) => word !== '') ?? null;
}

function serviceArea(service: string | null): string | null {
  if (service === null || NO_SERVICE.has(service)) return null;
  return service.replace(/[._]+/g, '-');
}

export function productArea(service: string | null, operation: string | null): string | null {
  const desk = service !== null && DESK_SERVICES.has(service) ? DESK_AREA : null;
  const candidates = [desk, operation === null ? null : operationArea(operation), serviceArea(service)];
  for (const candidate of candidates) {
    const allowed = allowValue('productArea', candidate);
    if (allowed !== null) return allowed;
  }
  return null;
}
