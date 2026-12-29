import type { ApiError, ProjectView } from '@web/api.ts';
import { createRefusal, firstTicket, NEW_PROJECT, newProjectRequest } from '@web/new-project-model.ts';
import { describe, expect, test } from 'vitest';

const SHOP: ProjectView = {
  key: 'SHOP',
  name: 'Online shop',
  description: null,
  isDefault: true,
  repos: [],
  areaLabels: [],
  issueLabels: [],
  workRules: null,
  privacy: 'standard',
  agentEnabled: true,
  agentDailyUsdCap: null,
  revision: 1,
};

const failed = (code: string, detail?: Extract<ApiError, { kind: 'request_failed' }>['detail']): ApiError => ({
  kind: 'request_failed',
  status: 409,
  code,
  ...(detail === undefined ? {} : { detail }),
});

describe('a new project', () => {
  test('is sent with its name, its key and its privacy, and with nothing else chosen', () => {
    const request = newProjectRequest({ ...NEW_PROJECT, name: ' Mail ', key: 'MAIL', privacy: 'off' }, false);

    expect(request).toEqual({
      key: 'MAIL',
      name: 'Mail',
      description: null,
      isDefault: false,
      repos: [],
      areaLabels: [],
      workRules: null,
      privacy: 'off',
      agentEnabled: true,
      agentDailyUsdCap: null,
    });
    expect(newProjectRequest({ ...NEW_PROJECT, name: 'Mail', key: 'MAIL' }, true).isDefault).toBe(true);
  });

  test('takes the place of the start project only where the first steps ask for it', () => {
    const project = { ...NEW_PROJECT, name: 'Mail', key: 'MAIL' };

    expect(newProjectRequest(project, true, true)).toMatchObject({ isDefault: true, replaceStart: true });
    expect(newProjectRequest(project, true)).not.toHaveProperty('replaceStart');
  });

  test.each([
    ['MAIL', 'Its first ticket is MAIL-1.'],
    ['SHOP', null],
    ['M', null],
    ['1A', null],
    ['', null],
  ])('with the key %j announces %j', (key, sentence) => {
    expect(firstTicket(key, [SHOP])).toBe(sentence);
  });

  test('says who has the key, or that it was used before', () => {
    const taken = failed('key_taken', { projectConflicts: [{ value: 'SHOP', key: 'SHOP' }] });
    const used = failed('key_taken', { projectConflicts: [{ value: 'OLD', key: 'OLD' }] });

    expect(createRefusal(taken, 'SHOP', [SHOP])).toEqual({ message: 'Online shop has this key.', fields: ['key'] });
    expect(createRefusal(used, 'OLD', [SHOP]).message).toBe(
      'The key OLD has been used before. A key is never free again.',
    );
  });

  test('says who has the name, in the words of today', () => {
    const named = failed('name_taken', { projectConflicts: [{ value: 'Online shop', key: 'SHOP' }] });

    expect(createRefusal(named, 'MAIL', [SHOP])).toEqual({
      message: 'Project SHOP is already named “Online shop”. Choose another name.',
      fields: ['name'],
    });
  });
});
