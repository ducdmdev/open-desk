import { findKeysLabel, type KeyPress, opensFind, readShortcut, SHORTCUTS } from '@web/shortcuts-model.ts';
import { describe, expect, test } from 'vitest';

function press(key: string, held: Partial<KeyPress> = {}): KeyPress {
  return {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    location: 0,
    ...held,
  };
}

describe('which shortcut a key means', () => {
  test.each([
    { key: 'c', action: 'new-ticket' },
    { key: '/', action: 'find' },
    { key: 'p', action: 'switch-project' },
    { key: '?', action: 'help' },
  ])('$key', ({ key, action }) => {
    expect(readShortcut(press(key), false)).toEqual({ action, prefix: false });
  });

  test('g waits for a second key', () => {
    expect(readShortcut(press('g'), false)).toEqual({ action: null, prefix: true });
    expect(readShortcut(press('h'), true)).toEqual({ action: 'go-today', prefix: false });
    expect(readShortcut(press('b'), true)).toEqual({ action: 'go-board', prefix: false });
    expect(readShortcut(press('a'), true)).toEqual({ action: 'go-archive', prefix: false });
    expect(readShortcut(press('b'), false)).toEqual({ action: null, prefix: false });
    expect(readShortcut(press('c'), true)).toEqual({ action: null, prefix: false });
  });

  test('a question mark and a slash may need the shift key, a letter with it means something else', () => {
    expect(readShortcut(press('?', { shiftKey: true }), false).action).toBe('help');
    expect(readShortcut(press('/', { shiftKey: true }), false).action).toBe('find');
    expect(readShortcut(press('c', { shiftKey: true }), false).action).toBeNull();
  });

  test.each<{ title: string; held: Partial<KeyPress> }>([
    { title: 'with Control', held: { ctrlKey: true } },
    { title: 'with Command', held: { metaKey: true } },
    { title: 'with Alt', held: { altKey: true } },
    { title: 'held down', held: { repeat: true } },
    { title: 'while an input method composes', held: { isComposing: true } },
    { title: 'already handled by the page', held: { defaultPrevented: true } },
    { title: 'from the number pad, which screen readers use', held: { location: 3 } },
  ])('nothing for a key $title', ({ held }) => {
    for (const shortcut of SHORTCUTS) {
      const last = shortcut.keys.at(-1) ?? '';
      expect(readShortcut(press(last, held), shortcut.keys.length > 1)).toEqual({ action: null, prefix: false });
    }
    expect(readShortcut(press('g', held), false)).toEqual({ action: null, prefix: false });
  });
});

describe('the keys that open Find', () => {
  test('Command or Control with K, also while typing, and nothing else', () => {
    expect(opensFind(press('k', { metaKey: true }))).toBe(true);
    expect(opensFind(press('K', { ctrlKey: true }))).toBe(true);
    expect(opensFind(press('k'))).toBe(false);
    expect(opensFind(press('k', { ctrlKey: true, altKey: true }))).toBe(false);
    expect(opensFind(press('K', { ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(opensFind(press('k', { ctrlKey: true, repeat: true }))).toBe(false);
    expect(opensFind(press('j', { ctrlKey: true }))).toBe(false);
  });

  test('are named the way the computer names them', () => {
    expect(findKeysLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe('⌘K');
    expect(findKeysLabel('Mozilla/5.0 (X11; Linux x86_64)')).toBe('Ctrl K');
    expect(findKeysLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)')).toBe('⌘K');
    expect(findKeysLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('Ctrl K');
  });
});
