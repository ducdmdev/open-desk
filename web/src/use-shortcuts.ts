import { PREFIX_WAIT_MS, readShortcut, type ShortcutAction } from '@web/shortcuts-model.ts';
import { useEffect, useRef, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'desk.shortcuts';

const OFF = 'off';

const TYPING_TARGETS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="textbox"], [role="listbox"], [role="menu"], [role="grid"], [data-bar-region]';

const OPEN_LAYERS = '[role="dialog"], [role="alertdialog"]:not([data-bar="bad"]), [role="menu"], [role="listbox"]';

const listeners = new Set<() => void>();

function readEnabled(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== OFF;
  } catch {
    return true;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function setShortcutsEnabled(enabled: boolean): void {
  try {
    if (enabled) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, OFF);
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}

export function useShortcutsEnabled(): boolean {
  return useSyncExternalStore(subscribe, readEnabled, readEnabled);
}

function takenByAnother(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest(TYPING_TARGETS) !== null) return true;
  return document.querySelector(OPEN_LAYERS) !== null;
}

export function useShortcuts(run: (action: ShortcutAction) => boolean): void {
  const enabled = useShortcutsEnabled();
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (!enabled) return;
    let prefixedAt: number | null = null;
    const listen = (event: KeyboardEvent): void => {
      const afterPrefix = prefixedAt !== null && event.timeStamp - prefixedAt < PREFIX_WAIT_MS;
      prefixedAt = null;
      if (takenByAnother(event.target)) return;
      const reading = readShortcut(event, afterPrefix);
      if (reading.prefix) prefixedAt = event.timeStamp;
      if (reading.action !== null && runRef.current(reading.action)) event.preventDefault();
    };
    document.addEventListener('keydown', listen);
    return () => document.removeEventListener('keydown', listen);
  }, [enabled]);
}
