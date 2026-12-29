import {
  addressProject,
  matchingProjects,
  resolveScope,
  scopedPath,
  sortedProjects,
  unvalidatedScope,
  withProjectParam,
} from '@web/project-scope-model.ts';
import { describe, expect, test } from 'vitest';

const PROJECTS = [
  { key: 'SHOP', name: 'Web shop' },
  { key: 'KIOSK', name: 'Kiosk' },
  { key: 'BACK', name: 'Back office' },
];

describe('which project a page shows', () => {
  test.each([
    { title: 'the address decides over the last choice', param: 'SHOP', remembered: 'KIOSK', key: 'SHOP' },
    { title: 'without one in the address the last choice applies', param: null, remembered: 'KIOSK', key: 'KIOSK' },
    { title: 'without both it is all projects', param: null, remembered: null, key: null },
    { title: 'the address can ask for all projects', param: 'all', remembered: 'KIOSK', key: null },
    { title: 'the case of a shared link does not matter', param: 'shop', remembered: null, key: 'SHOP' },
  ])('$title', ({ param, remembered, key }) => {
    expect(resolveScope(param, remembered, PROJECTS)).toEqual({ key, unknown: null });
  });

  test('a key nobody knows falls back to all projects and is named', () => {
    expect(resolveScope('GONE', 'KIOSK', PROJECTS)).toEqual({ key: null, unknown: 'GONE' });
    expect(resolveScope(null, 'GONE', PROJECTS)).toEqual({ key: null, unknown: 'GONE' });
  });

  test('before the projects are known nothing is judged', () => {
    expect(unvalidatedScope('GONE', 'KIOSK')).toBe('GONE');
    expect(unvalidatedScope(null, 'KIOSK')).toBe('KIOSK');
    expect(unvalidatedScope('all', 'KIOSK')).toBeNull();
  });

  test('with more than one project the address says what is shown, so a link shows the same to everybody', () => {
    expect(addressProject(null, { key: 'SHOP', unknown: null }, 3)).toBe('SHOP');
    expect(addressProject(null, { key: null, unknown: null }, 3)).toBe('all');
    expect(addressProject('GONE', { key: null, unknown: 'GONE' }, 3)).toBe('all');
  });

  test('with one project the address stays as it is and loses an unknown key', () => {
    expect(addressProject(null, { key: null, unknown: null }, 1)).toBeNull();
    expect(addressProject('GONE', { key: null, unknown: 'GONE' }, 1)).toBeNull();
  });

  test('writing the project keeps the rest of the address', () => {
    expect(withProjectParam('?q=cart&project=SHOP', 'KIOSK')).toBe('?q=cart&project=KIOSK');
    expect(withProjectParam('?q=cart&project=SHOP', null)).toBe('?q=cart');
    expect(scopedPath('/archive', 'SHOP')).toBe('/archive?project=SHOP');
    expect(scopedPath('/board', null)).toBe('/board');
    expect(scopedPath('/today', 'SHOP')).toBe('/today?project=SHOP');
  });
});

describe('the list of the switcher', () => {
  test('projects come sorted by name', () => {
    expect(sortedProjects(PROJECTS).map((project) => project.key)).toEqual(['BACK', 'KIOSK', 'SHOP']);
  });

  test('the filter looks at names and keys', () => {
    expect(matchingProjects(PROJECTS, ' shop ').map((project) => project.key)).toEqual(['SHOP']);
    expect(matchingProjects(PROJECTS, 'office').map((project) => project.key)).toEqual(['BACK']);
    expect(matchingProjects(PROJECTS, 'nothing')).toEqual([]);
  });
});
