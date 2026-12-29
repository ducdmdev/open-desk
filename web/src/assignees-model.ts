import type { ApiError } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';

const PROBLEM_TEXTS = new Map<string, string>([
  ['unknown', 'Somebody you chose is gone or locked out. Choose again.'],
  ['ambiguous', 'A name you chose matches 2 people. Choose from the list.'],
  ['too_many', 'At most 10 people.'],
]);

export function assigneeProblemMessage(problems: readonly { reason: string }[] | undefined): string {
  const first = problems?.[0];
  return (
    (first === undefined ? undefined : PROBLEM_TEXTS.get(first.reason)) ??
    'The people you chose cannot take it. Choose again.'
  );
}

export function describeAssignError(error: ApiError): string {
  if (error.kind === 'request_failed' && error.code === 'assignee_invalid') {
    return assigneeProblemMessage(error.detail?.problems);
  }
  return describeApiError(error);
}
