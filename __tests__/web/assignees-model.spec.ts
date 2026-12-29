import type { ApiError } from '@web/api.ts';
import { assigneeProblemMessage, describeAssignError } from '@web/assignees-model.ts';
import { describe, expect, test } from 'vitest';

describe('what a refused assignee list says', () => {
  test.concurrent.each([
    ['unknown', 'Somebody you chose is gone or locked out. Choose again.'],
    ['ambiguous', 'A name you chose matches 2 people. Choose from the list.'],
    ['too_many', 'At most 10 people.'],
    ['both_fields', 'The people you chose cannot take it. Choose again.'],
    ['something_new', 'Choose again.'],
  ])('a %s problem reads as a message containing "%s"', (reason, text) => {
    expect(assigneeProblemMessage([{ reason }])).toContain(text);
  });

  test.concurrent('no problem at all falls back to the generic message', () => {
    expect(assigneeProblemMessage(undefined)).toContain('Choose again.');
    expect(assigneeProblemMessage([])).toContain('Choose again.');
  });

  test.concurrent(
    'only an assignee_invalid refusal uses the problems, anything else reads as any other failure',
    () => {
      const invalid: ApiError = {
        kind: 'request_failed',
        status: 400,
        code: 'assignee_invalid',
        detail: { problems: [{ reason: 'too_many', index: null }] },
      };

      expect(describeAssignError(invalid)).toBe('At most 10 people.');
      expect(describeAssignError({ kind: 'network' })).toContain('The desk does not answer.');
      expect(describeAssignError({ kind: 'unauthorized' })).toBe('You are signed out.');
    },
  );
});
