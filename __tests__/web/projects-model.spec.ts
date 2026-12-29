import {
  MAX_PROJECT_AREA_LABELS,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_REFS,
  MAX_PROJECT_WORK_RULES_LENGTH,
  MAX_PROJECTS,
  PROJECT_KEY_PATTERN,
} from '@desk/domain/projects.ts';
import type { ApiError, ProjectView } from '@web/api.ts';
import {
  checkProject,
  createRequest,
  currentProject,
  describeProjectError,
  draftOf,
  NEW_PROJECT_DRAFT,
  PROJECT_LIMITS,
  type ProjectDraft,
  projectInput,
} from '@web/projects-model.ts';
import { describe, expect, test } from 'vitest';

function project(overrides: Partial<ProjectView> = {}): ProjectView {
  return {
    key: 'SHOP',
    name: 'Shop',
    description: null,
    isDefault: false,
    repos: [],
    areaLabels: [],
    issueLabels: [],
    workRules: null,
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
    ...overrides,
  };
}

function draft(overrides: Partial<ProjectDraft> = {}): ProjectDraft {
  return { ...NEW_PROJECT_DRAFT, key: 'SHOP', name: 'Shop', ...overrides };
}

function failed(status: number, code: string, detail?: Record<string, unknown>): ApiError {
  return { kind: 'request_failed', status, code, ...(detail === undefined ? {} : { detail }) };
}

const many = (count: number, one: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => one(index)).join(', ');

describe('the form of a project', () => {
  test.concurrent('a project reads as editable text, with nothing where it has no text', () => {
    expect(
      draftOf(
        project({
          isDefault: true,
          repos: [
            { repo: 'acme/shop', issues: 'all' },
            { repo: 'acme/web', issues: 'all' },
          ],
          areaLabels: ['cart'],
        }),
      ),
    ).toEqual({
      key: 'SHOP',
      name: 'Shop',
      description: '',
      isDefault: true,
      repos: 'acme/shop, acme/web',
      areaLabels: 'cart',
      workRules: '',
      privacy: 'standard',
      agentEnabled: true,
      agentDailyUsdCap: '',
    });
    expect(draftOf(project({ description: 'The shop', workRules: 'Test first.' }))).toMatchObject({
      description: 'The shop',
      workRules: 'Test first.',
    });
  });

  test.concurrent('what is sent is trimmed, without repeats, repositories in lower case and blank text as null', () => {
    const input = projectInput(
      draft({
        name: '  Shop ',
        description: '   ',
        isDefault: true,
        repos: 'Acme/Shop, acme/web, acme/shop, ,',
        areaLabels: 'cart, search, cart',
        workRules: '  Branch from main.\nAdd a test. ',
      }),
    );

    expect(input).toEqual({
      name: 'Shop',
      description: null,
      isDefault: true,
      repos: ['acme/shop', 'acme/web'],
      areaLabels: ['cart', 'search'],
      workRules: 'Branch from main.\nAdd a test.',
      privacy: 'standard',
      agentEnabled: true,
      agentDailyUsdCap: null,
    });
    expect(createRequest(draft({ key: ' SHOP ' }))).toMatchObject({ key: 'SHOP', name: 'Shop' });
  });

  test.concurrent.each(['-1', 'five', '1,5', '100001', '1e3'])('refuses the daily limit %j before saving', (value) => {
    const typed = { ...draftOf(project()), agentDailyUsdCap: value };

    expect(checkProject(typed, false)).toEqual({
      message: 'An amount from 0 to 100,000, such as 2.50.',
      fields: ['agentDailyUsdCap'],
    });
  });
});

describe('checking a project before it is sent', () => {
  test.concurrent('the limits and the shape of a key are those of the server', () => {
    expect(PROJECT_LIMITS).toMatchObject({
      projects: MAX_PROJECTS,
      name: MAX_PROJECT_NAME_LENGTH,
      description: MAX_PROJECT_DESCRIPTION_LENGTH,
      workRules: MAX_PROJECT_WORK_RULES_LENGTH,
      refs: MAX_PROJECT_REFS,
      areaLabels: MAX_PROJECT_AREA_LABELS,
    });
    for (const key of ['SHOP', 'A1', 'ABCDEFGHIJ', 'A', 'ABCDEFGHIJK', 'shop', '1AB', 'A-B', '']) {
      expect([key, checkProject(draft({ key }), true) === null]).toEqual([key, PROJECT_KEY_PATTERN.test(key)]);
    }
  });

  test.concurrent('a project at every limit passes, and the key is checked only when it is set', () => {
    const atEdges = draft({
      name: 'n'.repeat(PROJECT_LIMITS.name),
      description: 'd'.repeat(PROJECT_LIMITS.description),
      workRules: 'w'.repeat(PROJECT_LIMITS.workRules),
      repos: many(PROJECT_LIMITS.refs, (index) => `o/r${index}`),
      areaLabels: many(PROJECT_LIMITS.areaLabels, (index) => `area-${index}`),
    });

    expect(checkProject(atEdges, true)).toBeNull();
    expect(checkProject(draft({ key: '' }), false)).toBeNull();
    expect(checkProject(draft({ key: 'shop' }), true)).toEqual({
      message: 'A key has 2 to 10 capitals and digits. It starts with a letter.',
      fields: ['key'],
    });
  });

  test.concurrent.for<[string, Partial<ProjectDraft>, string]>([
    ['name', { name: ' ' }, 'A name has 1 to 64 characters.'],
    ['name', { name: 'n'.repeat(PROJECT_LIMITS.name + 1) }, 'A name has 1 to 64 characters.'],
    ['description', { description: 'd'.repeat(PROJECT_LIMITS.description + 1) }, 'At most 1,000 characters.'],
    ['workRules', { workRules: 'w'.repeat(PROJECT_LIMITS.workRules + 1) }, 'At most 4,000 characters.'],
    ['repos', { repos: 'shop' }, 'owner/name'],
    ['repos', { repos: many(PROJECT_LIMITS.refs + 1, (index) => `o/r${index}`) }, 'at most 100 repositories'],
    ['areaLabels', { areaLabels: 'Cart' }, 'Write “Cart” in lower case'],
    ['areaLabels', { areaLabels: 'ticket-1234567' }, 'has 6 digits in a row'],
    ['areaLabels', { areaLabels: many(PROJECT_LIMITS.areaLabels + 1, (index) => `a${index}`) }, 'at most 30 labels'],
  ])('a wrong %s is named with what to write instead', ([field, overrides, sentence], { expect }) => {
    const found = checkProject(draft(overrides), false);

    expect(found?.fields).toEqual([field]);
    expect(found?.message).toContain(sentence);
  });
});

describe('what a refused change says', () => {
  test.concurrent('the problems of the server read as sentences and name their fields', () => {
    const error = failed(400, 'invalid_project', {
      projectProblems: [
        { field: 'repos', code: 'invalid' },
        { field: 'key', code: 'invalid', rule: null },
        { field: 'projects', code: 'too_many' },
      ],
    });

    expect(describeProjectError(error, 'save')).toEqual({
      message:
        'Write it as owner/name, such as acme/shop. A key has 2 to 10 capitals and digits. It starts with a letter. A desk has at most 50 projects.',
      reasons: {
        key: 'A key has 2 to 10 capitals and digits. It starts with a letter.',
        repos: 'Write it as owner/name, such as acme/shop.',
      },
      fields: ['key', 'repos'],
    });
    expect(describeProjectError(failed(400, 'invalid_project'), 'save').message).toBe('The desk refused this project.');
    expect(
      describeProjectError(
        failed(400, 'invalid_project', { projectProblems: [{ field: 'name', code: 'new' }] }),
        'save',
      ).message,
    ).toBe('The desk refused this project.');
  });

  test.concurrent.for<[string, string, string, string]>([
    ['key_taken', 'key', 'SHOP', 'The key SHOP has been used before. A key is never free again.'],
    ['name_taken', 'name', 'Shop', 'Project WEB is already named “Shop”. Choose another name.'],
    [
      'repo_issues_taken',
      'repos',
      'acme/shop',
      'WEB takes every issue of acme/shop. Choose “Issues with a label” or “No issue”.',
    ],
    ['label_in_other_project', 'issueLabels', 'kiosk', 'kiosk belongs to WEB. A label belongs to 1 project.'],
  ])('%s names what collides and marks the field %s', ([code, field, value, sentence], { expect }) => {
    const error = failed(409, code, { projectConflicts: [{ value, key: 'WEB' }] });

    expect(describeProjectError(error, 'save')).toEqual({ message: sentence, fields: [field] });
    expect(describeProjectError(failed(409, code), 'save').message).not.toContain('409');
  });

  test.concurrent('a stale, default, used or missing project says that nothing happened and what to do', () => {
    const sentence = (code: string, action: 'save' | 'remove', detail?: Record<string, unknown>) =>
      describeProjectError(failed(409, code, detail), action).message;

    expect(sentence('project_changed', 'save')).toBe('Somebody else saved this first. Nothing was saved.');
    expect(sentence('project_changed', 'remove')).toBe('Somebody else saved this first. Nothing was removed.');
    expect(sentence('project_changed', 'save', { changedBy: 'Farah Khan' })).toBe(
      'Farah saved this first. Nothing was saved.',
    );
    expect(sentence('default_project', 'remove')).toBe(
      'Tickets without a project come here. Choose another project first.',
    );
    expect(sentence('project_in_use', 'remove', { projectTickets: 1 })).toBe(
      'It still holds 1 ticket. Move it to another project first.',
    );
    expect(sentence('project_in_use', 'remove', { projectTickets: 12 })).toBe(
      'It still holds 12 tickets. Move them to another project first.',
    );
    expect(sentence('project_in_use', 'remove')).toBe('It still holds tickets. Move them to another project first.');
    expect(sentence('project_has_error_sources', 'remove')).toBe('It still holds error sources. Delete them first.');
    expect(sentence('project_has_error_sources', 'remove', { errorSources: ['Orders logs'] })).toBe(
      'It still holds an error source. Delete Orders logs first.',
    );
    expect(sentence('project_has_error_sources', 'remove', { errorSources: ['Orders logs', 'App'] })).toBe(
      'It still holds 2 error sources. Delete them first.',
    );
    expect(sentence('project_not_found', 'remove')).toBe('This project is gone. Nothing was removed.');
    expect(sentence('privacy_weaker', 'save', { from: 'healthcare-de', to: 'standard' })).toBe(
      'This profile hides less than the saved profile. Nothing was saved. Reload the page.',
    );
  });

  test.concurrent('a malformed body and every other failure read as sentences', () => {
    const sentence = (error: ApiError) => describeProjectError(error, 'save').message;

    expect(describeProjectError(failed(400, 'invalid_request', { fields: ['name', 'revision'] }), 'save')).toEqual({
      message: 'The desk refused this change.',
      fields: ['name'],
    });
    expect(sentence(failed(403, 'forbidden'))).toBe('You may not do that.');
    expect(sentence(failed(400, 'constructor'))).toBe('The desk refused this.');
    expect(sentence(failed(500, 'internal_error'))).toBe('The desk made a mistake. Try again.');
    expect(sentence({ kind: 'network' })).toContain('The desk does not answer.');
    expect(sentence({ kind: 'unauthorized' })).toBe('You are signed out.');
  });

  test.concurrent('only a stale answer hands back the current project', () => {
    const current = project({ revision: 4 });

    expect(currentProject(failed(409, 'project_changed', { currentProject: current }))).toEqual(current);
    expect(currentProject(failed(409, 'project_changed'))).toBeNull();
    expect(currentProject(failed(409, 'name_taken', { currentProject: current }))).toBeNull();
    expect(currentProject({ kind: 'network' })).toBeNull();
  });
});
