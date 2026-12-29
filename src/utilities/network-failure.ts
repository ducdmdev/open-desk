export type NetworkFailure =
  | 'connection_refused'
  | 'name_not_found'
  | 'timeout'
  | 'certificate_invalid'
  | 'network_error';

const REFUSED = new Set(['ECONNREFUSED', 'ConnectionRefused']);
const UNKNOWN_NAME = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const TIMED_OUT = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ConnectionTimeout']);
const CERTIFICATE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|HOSTNAME_MISMATCH/;

function textOf(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null || !(key in value)) return null;
  const found: unknown = Reflect.get(value, key);
  return typeof found === 'string' ? found : null;
}

function causeOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'cause' in value ? value.cause : null;
}

export function networkFailureOf(error: unknown): NetworkFailure {
  const name = textOf(error, 'name');
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  const code = textOf(error, 'code') ?? textOf(causeOf(error), 'code');
  if (code === null) return 'network_error';
  if (REFUSED.has(code)) return 'connection_refused';
  if (UNKNOWN_NAME.has(code)) return 'name_not_found';
  if (TIMED_OUT.has(code)) return 'timeout';
  return CERTIFICATE.test(code) ? 'certificate_invalid' : 'network_error';
}
