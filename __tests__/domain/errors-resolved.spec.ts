import { getErrorDetail, searchErrors } from '@desk/domain/errors.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { withRelease } from '@tests/fixtures/release-harness.ts';
import { describe, expect, test } from 'vitest';

describe('the error API state follows the ticket status', () => {
  test.concurrent.each([
    ['backlog', 'open'],
    ['fix-merged', 'closed'],
    ['ready-on-dev', 'closed'],
    ['closed', 'closed'],
  ] as const)('a ticket in %s is %s in the row, the detail and the state filter', async (status, state) => {
    await withRelease(async (h) => {
      await h.addErrorSource('dev-source', { environmentTag: 'dev' });
      const { key } = await h.ingestOccurrence('dev-source', '2026-11-25T06:00:00.000Z', 'seed');
      await h.adopt(key, { status });
      const deps = { db: h.db, clock: h.clock, access: SYSTEM_ACCESS, sourceKinds: h.auth.sourceKinds };

      const [row] = await searchErrors(deps, { state: 'all', limit: 10 });
      const open = await searchErrors(deps, { state: 'open', limit: 10 });
      const closed = await searchErrors(deps, { state: 'closed', limit: 10 });
      const detail = await getErrorDetail(deps, key);

      expect(row).toMatchObject({ key, state });
      expect(row).not.toHaveProperty('issue');
      expect(open.map((error) => error.key)).toEqual(state === 'open' ? [key] : []);
      expect(closed.map((error) => error.key)).toEqual(state === 'closed' ? [key] : []);
      expect(detail).toMatchObject({ kind: 'found', value: { state } });
      expect(detail).not.toHaveProperty('value.issue');
    });
  });
});
