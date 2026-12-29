import { parseVersion } from '@desk/domain/version.ts';
import { expect, test } from 'vitest';

test.concurrent('only strict x.y.z is a version', () => {
  expect(parseVersion('1.117.0')).toEqual({ major: 1, minor: 117, patch: 0 });
  expect(['1.117', '01.2.3', '1.2.3-rc.1', 'v1.2.3', 'local', '1.2.3 '].map((text) => parseVersion(text))).toEqual([
    null,
    null,
    null,
    null,
    null,
    null,
  ]);
});
