import type { ApiError } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { REFUSED_BY_PRIVACY, ruleMessage } from '@web/new-ticket-model.ts';

export type WriteRefusal = { message: string; refused: boolean };

const NOT_SAVED = 'Not saved.';

export function writeRefusal(error: ApiError): WriteRefusal {
  if (error.kind !== 'request_failed' || error.code !== 'text_refused') {
    return { message: describeApiError(error), refused: false };
  }
  const reasons = [...new Set((error.detail?.gate ?? []).map((failure) => ruleMessage(failure.rule)))];
  const why = reasons.length === 0 ? REFUSED_BY_PRIVACY : reasons.join(' ');
  return { message: `${NOT_SAVED} ${why}`, refused: true };
}

export function unsentReason(error: ApiError): string | null {
  if (error.kind === 'unauthorized') return null;
  const { message, refused } = writeRefusal(error);
  return refused ? message.slice(NOT_SAVED.length + 1) : message;
}
