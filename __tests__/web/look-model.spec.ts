import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import {
  CODE_HINT,
  checkLook,
  colorName,
  deskSentence,
  hexOf,
  lookChanged,
  lookRefusal,
  lookRequest,
  NAME_HINT,
  sampleCaption,
  savedLook,
} from '@web/look-model.ts';
import { DEFAULT_ACCENT, deriveAccent } from '@web/theme/accent.ts';
import { contrast, oklchOf, parseHex } from '@web/theme/color.ts';
import { deriveNeutrals, MODES } from '@web/theme/neutrals.ts';
import { SWATCHES } from '@web/theme/swatches.ts';
import { describe, expect, test } from 'vitest';

const ACME = { name: 'Acme Desk', accent: '#4f46e5' };

describe('a colour as it is typed', () => {
  test.each([
    ['#0b7285', '#0b7285'],
    ['0b7285', '#0b7285'],
    ['0B7285', '#0b7285'],
    ['  #0B7285  ', '#0b7285'],
    ['\t0b7285\n', '#0b7285'],
    ['#0b728', null],
    ['#0b72855', null],
    ['#abc', null],
    ['#0b 7285', null],
    ['##0b7285', null],
    ['teal', null],
    ['', null],
  ])('%j reads %j', (text, expected) => {
    expect(hexOf(text)).toBe(expected);
  });
});

describe('what the form holds and sends', () => {
  test('the saved values, and a revision that moves with each of them', () => {
    const saved = savedLook({ ...ACME, signIn: 'invitation' });

    expect(saved.values).toEqual(ACME);
    expect(savedLook({ ...ACME, name: 'Other' }).revision).not.toBe(saved.revision);
    expect(savedLook({ ...ACME, accent: '#000000' }).revision).not.toBe(saved.revision);
    expect(savedLook({ ...ACME }).revision).toBe(saved.revision);
  });

  test('counts only what would be stored differently as changed', () => {
    expect(lookChanged(ACME, { name: '  Acme Desk ', accent: '4F46E5' })).toEqual([]);
    expect(lookChanged(ACME, { name: 'Acme', accent: ' #4f46e5' })).toEqual(['name']);
    expect(lookChanged(ACME, { name: 'Acme Desk', accent: '#000000' })).toEqual(['accent']);
    expect(lookChanged(ACME, { name: 'Acme Desk', accent: '#4f46' })).toEqual(['accent']);
  });

  test('sends only what changed over what the desk holds now', () => {
    const latest = { name: 'Theirs', accent: '#AA3300' };

    expect(lookRequest(latest, { name: ' Mine ', accent: '0B7285' }, ['name'])).toEqual({
      name: 'Mine',
      accent: '#AA3300',
    });
    expect(lookRequest(latest, { name: 'Mine', accent: ' 0B7285' }, ['accent'])).toEqual({
      name: 'Theirs',
      accent: '#0b7285',
    });
    expect(lookRequest(latest, { name: 'Mine', accent: '0B7285' }, ['name', 'accent'])).toEqual({
      name: 'Mine',
      accent: '#0b7285',
    });
  });

  test('refuses at its field what the server would refuse', () => {
    expect(checkLook(ACME)).toBeNull();
    expect(checkLook({ name: ' '.repeat(3), accent: 'blue' })).toEqual({
      errors: { name: 'The desk needs a name.', accent: `Write it like ${DEFAULT_ACCENT}.` },
      problem: null,
    });
    expect(checkLook({ ...ACME, name: 'a'.repeat(41) })?.errors.name).toBe('At most 40 characters.');
    expect(checkLook({ ...ACME, name: `  ${'a'.repeat(40)}  ` })).toBeNull();
    expect(checkLook({ ...ACME, name: 'two\tnames' })?.errors.name).toBe('A name has no tabs or line breaks.');
    expect(checkLook({ ...ACME, accent: ' 0B7285 ' })).toBeNull();
  });

  test('places a refusal of the server at its field, and says the rest', () => {
    const refused = (status: number, code: string, fields?: string[]) =>
      lookRefusal({
        kind: 'request_failed',
        status,
        code,
        ...(fields === undefined ? {} : { detail: { fields } }),
      });

    expect(refused(400, 'invalid_request', ['name', 'accent'])).toEqual({
      errors: { name: 'The desk cannot use this name.', accent: `Write it like ${DEFAULT_ACCENT}.` },
      problem: null,
    });
    expect(refused(403, 'forbidden')).toEqual({ errors: {}, problem: 'Only admins change this.' });
    expect(refused(400, 'invalid_request')).toEqual({
      errors: {},
      problem: 'The desk refused this change.',
    });
  });
});

describe('the samples', () => {
  const GRID = [0, 85, 170, 255].flatMap((red) =>
    [0, 85, 170, 255].flatMap((green) =>
      [0, 85, 170, 255].map(
        (blue) => `#${[red, green, blue].map((part) => part.toString(16).padStart(2, '0')).join('')}`,
      ),
    ),
  );
  const ACCENTS = [
    ...GRID,
    '#ffffff',
    '#000000',
    '#ffff00',
    '#ff0000',
    DEFAULT_ACCENT,
    ...SWATCHES.map(([hex]) => hex),
  ];

  test('say under which of them the colour was made lighter or darker to stay readable', () => {
    for (const accent of ['#ffffff', '#ffff00']) {
      expect(sampleCaption('light', accent)).toBe('Light, made darker to stay readable');
      expect(sampleCaption('dark', accent)).toBe('Dark');
    }
    expect(sampleCaption('light', '#000000')).toBe('Light');
    expect(sampleCaption('dark', '#000000')).toBe('Dark, made lighter to stay readable');
    expect(sampleCaption('light', DEFAULT_ACCENT)).toBe('Light');
    expect(sampleCaption('dark', DEFAULT_ACCENT)).toBe('Dark, made lighter to stay readable');
  });

  test('say it exactly where the colour was corrected, and which way, for any accent', () => {
    const wrong = ACCENTS.flatMap((accent) =>
      MODES.flatMap((mode) => {
        const set = deriveAccent(accent)[mode];
        const lighter = oklchOf(parseHex(set.colors.solid)).l > oklchOf(parseHex(accent)).l;
        const label = mode === 'light' ? 'Light' : 'Dark';
        const expected = set.corrected ? `${label}, made ${lighter ? 'lighter' : 'darker'} to stay readable` : label;
        return sampleCaption(mode, accent) === expected ? [] : [`${accent} ${mode}: ${sampleCaption(mode, accent)}`];
      }),
    );

    expect(wrong).toEqual([]);
  }, 60_000);

  test('put readable text on the panel, the button and the link, for any accent', () => {
    const faint = ACCENTS.flatMap((accent) => {
      const accents = deriveAccent(accent);
      const neutrals = deriveNeutrals(accent);
      return MODES.flatMap((mode) => {
        const { colors } = accents[mode];
        const tokens = neutrals[mode];
        const pairs = [
          ['panel', tokens['deep-quiet'], tokens.deep],
          ['button', colors.on, colors.solid],
          ['link', colors.ink, tokens['surface-page']],
          ['title', tokens.ink, tokens['surface-page']],
        ] as const;
        return pairs
          .filter(([, front, back]) => contrast(parseHex(front), parseHex(back)) < 4.5)
          .map(([name]) => `${accent} ${mode} ${name}`);
      });
    });

    expect(faint).toEqual([]);
  }, 60_000);
});

describe('the words of the page', () => {
  test('name the 9 colours, and say when a colour is the own one', () => {
    expect(SWATCHES.map(([, name]) => name)).toEqual([
      'Petrol',
      'Blue',
      'Violet',
      'Magenta',
      'Red',
      'Orange',
      'Yellow',
      'Green',
      'Grey',
    ]);
    expect(SWATCHES.every(([hex]) => hexOf(hex) === hex)).toBe(true);
    expect(SWATCHES[0]?.[0]).toBe(DEFAULT_ACCENT);
    expect([colorName(DEFAULT_ACCENT), colorName('#123456'), colorName(null)]).toEqual(['Petrol', 'Your own', '']);
  });

  test('say the name of the desk, in the voice of the desk', () => {
    expect(deskSentence('open-desk')).toBe('This desk is called open-desk.');
    const sentences = [
      deskSentence('open-desk'),
      NAME_HINT,
      CODE_HINT,
      sampleCaption('dark', '#000000'),
      ...Object.values(checkLook({ name: ' ', accent: '' })?.errors ?? {}),
      checkLook({ name: 'a'.repeat(41), accent: DEFAULT_ACCENT })?.errors.name ?? '',
      lookRefusal({ kind: 'request_failed', status: 403, code: 'forbidden' }).problem ?? '',
    ];

    expect(sentences.flatMap(brokenVoice)).toEqual([]);
  });
});
