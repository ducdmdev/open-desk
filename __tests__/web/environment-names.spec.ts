import { environmentName } from '@web/environment-names.ts';
import { describe, expect, test } from 'vitest';

const PLACES = [
  { key: 'production', name: 'Production', tags: ['prod', 'live'] },
  { key: 'qa', name: 'Test bench', tags: null },
];

describe('the name of a place', () => {
  test.concurrent('is the one of the environment with that key, tag or name, in any letter case', () => {
    for (const written of ['production', 'PROD', 'live', 'Production']) {
      expect(environmentName(PLACES, written)).toBe('Production');
    }
    expect(environmentName(PLACES, 'qa')).toBe('Test bench');
    expect(environmentName(PLACES, 'test bench')).toBe('Test bench');
  });

  test.concurrent('is the text as it came where the project has none', () => {
    expect(environmentName(PLACES, 'Preview-7')).toBe('Preview-7');
    expect(environmentName(undefined, 'prod')).toBe('prod');
  });
});
