import type { DraftStorage } from '@web/draft-store.ts';

export function browserDrafts(): DraftStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
