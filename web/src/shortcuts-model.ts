export type ShortcutAction =
  | 'go-today'
  | 'go-board'
  | 'go-archive'
  | 'next-ticket'
  | 'previous-ticket'
  | 'new-ticket'
  | 'find'
  | 'switch-project'
  | 'copy-prompt'
  | 'help';

export type Shortcut = { keys: readonly string[]; action: ShortcutAction; label: string };

export const SHORTCUTS: readonly Shortcut[] = [
  { keys: ['g', 'h'], action: 'go-today', label: 'Today' },
  { keys: ['g', 'b'], action: 'go-board', label: 'Board' },
  { keys: ['g', 'a'], action: 'go-archive', label: 'Archive' },
  { keys: ['j'], action: 'next-ticket', label: 'Next ticket' },
  { keys: ['k'], action: 'previous-ticket', label: 'Previous ticket' },
  { keys: ['c'], action: 'new-ticket', label: 'New ticket' },
  { keys: ['/'], action: 'find', label: 'Find' },
  { keys: ['p'], action: 'switch-project', label: 'Choose a project' },
  { keys: ['y'], action: 'copy-prompt', label: 'Copy the prompt of a ticket' },
  { keys: ['?'], action: 'help', label: 'This list' },
];

const APPLE = /Mac|iPhone|iPad/;

export function findKeysLabel(platform: string): string {
  return APPLE.test(platform) ? '⌘K' : 'Ctrl K';
}

export function opensFind(press: KeyPress): boolean {
  if (press.key.toLowerCase() !== 'k' || press.altKey || press.shiftKey || press.repeat) return false;
  return press.ctrlKey || press.metaKey;
}

const PREFIX_KEY = 'g';

export const PREFIX_WAIT_MS = 1500;

const NUMPAD_LOCATION = 3;

const SHIFTED_KEYS: ReadonlySet<string> = new Set(['/', '?']);

export type KeyPress = {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
  location: number;
};

type ShortcutReading = { action: ShortcutAction | null; prefix: boolean };

const NOTHING: ShortcutReading = { action: null, prefix: false };

function ownedElsewhere(press: KeyPress): boolean {
  if (press.ctrlKey || press.metaKey || press.altKey) return true;
  if (press.repeat || press.isComposing || press.defaultPrevented) return true;
  if (press.location === NUMPAD_LOCATION) return true;
  return press.shiftKey && !SHIFTED_KEYS.has(press.key);
}

export function readShortcut(press: KeyPress, afterPrefix: boolean): ShortcutReading {
  if (ownedElsewhere(press)) return NOTHING;
  const keys = afterPrefix ? [PREFIX_KEY, press.key] : [press.key];
  const found = SHORTCUTS.find(
    (shortcut) => shortcut.keys.length === keys.length && shortcut.keys.every((key, index) => key === keys[index]),
  );
  if (found !== undefined) return { action: found.action, prefix: false };
  return { action: null, prefix: !afterPrefix && press.key === PREFIX_KEY };
}
