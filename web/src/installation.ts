import type { ApiClient, Installation } from '@web/api.ts';
import { DEFAULT_ACCENT } from '@web/theme/accent.ts';
import { useSyncExternalStore } from 'react';

const UNNAMED = 'this desk';

const STORAGE_KEY = 'desk.installation';

type Look = { name: string; accent: string };

let current: Installation | null = null;
const loading = new WeakMap<object, Promise<void>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): Installation | null {
  return current;
}

function readLook(text: string): Look | null {
  const found: unknown = JSON.parse(text);
  if (typeof found !== 'object' || found === null || !('name' in found) || !('accent' in found)) return null;
  const { name, accent } = found;
  return typeof name === 'string' && typeof accent === 'string' ? { name, accent } : null;
}

export function lastLook(): Look | null {
  try {
    return readLook(globalThis.localStorage.getItem(STORAGE_KEY) ?? 'null');
  } catch {
    return null;
  }
}

function keepLook({ name, accent }: Look): void {
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify({ name, accent }));
  } catch {
    return;
  }
}

export function installationName(): string {
  return current?.name ?? lastLook()?.name ?? UNNAMED;
}

export function installationAccent(): string {
  return current?.accent ?? lastLook()?.accent ?? DEFAULT_ACCENT;
}

export function applyInstallation(installation: Installation): void {
  current = installation;
  keepLook(installation);
  for (const listener of listeners) listener();
}

export function loadInstallation(api: Pick<ApiClient, 'installation'>): Promise<void> {
  const asked = loading.get(api);
  if (asked !== undefined) return asked;
  const read = api
    .installation()
    .then((result) => {
      if (result.ok) applyInstallation(result.data);
    })
    .finally(() => loading.delete(api))
    .then(() => undefined);
  loading.set(api, read);
  return read;
}

export function useInstallation(): Installation | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useInstallationName(): string {
  return useSyncExternalStore(subscribe, installationName, installationName);
}
