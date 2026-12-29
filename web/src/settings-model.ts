import type { Me } from '@web/api.ts';

const REPO_PART = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

export function canAdminister(me: Me): boolean {
  return me.role === 'admin';
}

export function isRepoSlug(value: string): boolean {
  const parts = value.split('/');
  return parts.length === 2 && parts.every((part) => REPO_PART.test(part) && !part.includes('..'));
}
