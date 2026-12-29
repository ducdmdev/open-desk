import type { Me } from '@web/api.ts';
import { canAdminister, isRepoSlug } from '@web/settings-model.ts';
import { describe, expect, test } from 'vitest';

function me(role: Me['role']): Me {
  return {
    id: 'u1',
    handle: 'alice',
    displayName: null,
    email: null,
    role,
    githubLogin: 'alice',
    avatarUrl: null,
    disabled: false,
    createdAt: '2026-11-13T08:00:00.000Z',
    via: 'session',
    expiresAt: '2026-11-20T08:00:00.000Z',
    errorSourceId: null,
  };
}

describe('settings gate', () => {
  test.concurrent('only an admin can administer the settings', () => {
    expect(canAdminister(me('admin'))).toBe(true);
    expect(canAdminister(me('member'))).toBe(false);
    expect(canAdminister(me('collector'))).toBe(false);
  });
});

describe('a repository name', () => {
  test.concurrent('is an owner and a name without dots that climb', () => {
    expect(['acme/shop', 'a_b/c.d-e'].map(isRepoSlug)).toEqual([true, true]);
    expect(['acme', 'acme/shop/x', 'acme/..', '.acme/shop', 'ac me/shop'].map(isRepoSlug)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});
