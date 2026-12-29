import { projectOfIssue, type RepoSetting } from '@desk/domain/repo-routing.ts';
import { describe, expect, test } from 'vitest';

const repo = (issues: RepoSetting['issues'], name = 'acme/shop'): RepoSetting => ({ repo: name, issues });

const PROJECTS = [
  { key: 'SHOP', repos: [repo('all')], issueLabels: ['shop'] },
  { key: 'KIOSK', repos: [repo('labelled')], issueLabels: ['kiosk', 'screen'] },
  { key: 'BACK', repos: [repo('labelled')], issueLabels: ['back office'] },
  { key: 'MUTE', repos: [repo('off')], issueLabels: ['mute'] },
  { key: 'ELSE', repos: [repo('all', 'acme/else')], issueLabels: ['else'] },
];

const LABELLED_ONLY = PROJECTS.filter((project) => project.key !== 'SHOP');

const routed = (projects: typeof PROJECTS, labels: string[], name = 'acme/shop') =>
  projectOfIssue(projects, { repo: name, labels })?.key ?? null;

describe('which project takes an issue', () => {
  test.concurrent.each([
    ['no label goes to the project that takes all', [], 'SHOP'],
    ['a label no project names too', ['bug'], 'SHOP'],
    ['an issue label of a labelled project', ['kiosk'], 'KIOSK'],
    ['any letter case', ['Kiosk'], 'KIOSK'],
    ['a label with a space', ['Back Office'], 'BACK'],
    ['the label of the project that takes all', ['shop'], 'SHOP'],
    ['two labels: the first key wins', ['screen', 'back office'], 'BACK'],
    ['a labelled project and the one that takes all: the key decides', ['shop', 'kiosk'], 'KIOSK'],
    ['a project that takes no issue of the repository is never picked', ['mute'], 'SHOP'],
    ['a project that does not list the repository neither', ['else'], 'SHOP'],
  ])('%s', (_name, labels, key) => {
    expect(routed(PROJECTS, labels)).toBe(key);
  });

  test.concurrent.each([
    ['no label', []],
    ['an unknown label', ['bug']],
    ['the label of a project that is off for the repository', ['mute']],
    ['the label of a project of another repository', ['else']],
  ])('without a project that takes all, %s is not imported', (_name, labels) => {
    expect(routed(LABELLED_ONLY, labels)).toBeNull();
  });

  test.concurrent('a repository nobody lists takes no issue, and the letter case of its name does not matter', () => {
    expect(routed(PROJECTS, ['kiosk'], 'acme/other')).toBeNull();
    expect(routed(PROJECTS, ['kiosk'], 'Acme/Shop')).toBe('KIOSK');
  });
});
