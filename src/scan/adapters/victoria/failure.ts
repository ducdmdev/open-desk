import type { VictoriaFailure } from '@desk/resources/victoria-http.ts';

export function victoriaError(failure: VictoriaFailure): string {
  return failure.httpStatus === null || failure.code !== 'http_error'
    ? `victoria_${failure.code}`
    : `victoria_${failure.code}_${failure.httpStatus}`;
}
