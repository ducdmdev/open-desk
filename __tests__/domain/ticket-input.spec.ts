import { TicketPatchInput, toTicketPatch } from '@desk/domain/ticket-input.ts';
import { describe, expect, test } from 'vitest';

describe('the releaseTracking field of a ticket patch', () => {
  test.concurrent('accepts auto, tracked and untracked and maps each into the domain patch', () => {
    for (const value of ['auto', 'tracked', 'untracked'] as const) {
      const parsed = TicketPatchInput.parse({ releaseTracking: value });

      expect(toTicketPatch(parsed)).toEqual({ releaseTracking: value });
    }
  });

  test.concurrent('refuses null and unknown values, and an omitted field leaves the patch without it', () => {
    expect(TicketPatchInput.safeParse({ releaseTracking: null }).success).toBe(false);
    expect(TicketPatchInput.safeParse({ releaseTracking: 'maybe' }).success).toBe(false);
    expect(toTicketPatch(TicketPatchInput.parse({ title: 'Renamed' }))).toEqual({ title: 'Renamed' });
  });
});
