import { ACCENT_ROLES, deriveAccent } from '@web/theme/accent.ts';
import { choiceFrom, THEME_STORAGE_KEY, type ThemeChoice } from '@web/theme/choice.ts';
import { faviconSvg } from '@web/theme/mark.ts';
import { deriveNeutrals, MODES, type Mode, NEUTRAL_NAMES, type Neutrals } from '@web/theme/neutrals.ts';
import { useSyncExternalStore } from 'react';

const HEX = /^#[0-9a-f]{6}$/i;
const listeners = new Set<() => void>();

let unsaved: ThemeChoice | null = null;

function themeChoice(): ThemeChoice {
  if (typeof window === 'undefined') return 'system';
  if (unsaved !== null) return unsaved;
  try {
    return choiceFrom(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

function paintBrowserBar(choice: ThemeChoice): void {
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  for (const meta of metas) {
    const mode = choice === 'system' ? meta.getAttribute('data-mode') : choice;
    const color = metas.find((other) => other.getAttribute('data-mode') === mode)?.getAttribute('data-color');
    if (color !== undefined && color !== null) meta.content = color;
  }
}

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === 'system') {
    root.removeAttribute('data-theme');
    root.style.removeProperty('color-scheme');
  } else {
    root.setAttribute('data-theme', choice);
    root.style.colorScheme = choice;
  }
  paintBrowserBar(choice);
}

export function shownMode(): Mode {
  const choice = themeChoice();
  if (choice !== 'system') return choice;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function chooseTheme(choice: ThemeChoice): void {
  try {
    if (choice === 'system') window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, choice);
    unsaved = null;
  } catch {
    unsaved = choice;
  }
  applyTheme(choice);
  for (const listener of listeners) listener();
}

function colourBrowserBar(neutrals: Record<Mode, Neutrals>): void {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const mode = MODES.find((known) => known === meta.getAttribute('data-mode'));
    if (mode !== undefined) meta.setAttribute('data-color', neutrals[mode].deep);
  }
  paintBrowserBar(themeChoice());
}

function paintTabIcon(neutrals: Record<Mode, Neutrals>): void {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link !== null) link.href = `data:image/svg+xml,${encodeURIComponent(faviconSvg(neutrals))}`;
}

export function applyAccent(hex: string): void {
  if (!HEX.test(hex)) return;
  const accent = deriveAccent(hex);
  const neutrals = deriveNeutrals(hex);
  const { style } = document.documentElement;
  for (const mode of MODES) {
    for (const role of ACCENT_ROLES) style.setProperty(`--accent-${role}-${mode}`, accent[mode].colors[role]);
    for (const name of NEUTRAL_NAMES) style.setProperty(`--${name}-${mode}`, neutrals[mode][name]);
  }
  colourBrowserBar(neutrals);
  paintTabIcon(neutrals);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, themeChoice, themeChoice);
}
