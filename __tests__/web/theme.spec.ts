import { readFile } from 'node:fs/promises';
import { ACCENT_ROLES, DEFAULT_ACCENT, deriveAccent, readableMark } from '@web/theme/accent.ts';
import { choiceFrom, colorSchemeOf } from '@web/theme/choice.ts';
import { contrast, oklchOf, parseColor, parseHex, toHex } from '@web/theme/color.ts';
import { faviconSvg, MARK_GROUND, MARK_LINES } from '@web/theme/mark.ts';
import {
  DEEP_MARKS,
  deriveNeutrals,
  MODES,
  type Mode,
  NEUTRAL_NAMES,
  STATE_COLORS,
  surfacesOf,
} from '@web/theme/neutrals.ts';
import { markdownStyle } from '@web/theme/preview-document.ts';
import { STATUS_PALETTE } from '@web/workflow-model.ts';
import { describe, expect, test } from 'vitest';

const TEXT = 4.5;
const MARK = 3;

const fileText = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');

const css = await fileText('web/src/theme/tokens.css');
const rootBlock = css.slice(0, css.indexOf(':root[data-theme="light"]'));
const declared = new Map(
  [...rootBlock.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map(([, name = '', value = '']) => [name, value.trim()]),
);

function halves(value: string): [light: string, dark: string] {
  let depth = 0;
  for (const [index, character] of [...value].entries()) {
    if (character === '(') depth += 1;
    if (character === ')') depth -= 1;
    if (character === ',' && depth === 0) return [value.slice(0, index).trim(), value.slice(index + 1).trim()];
  }
  throw new Error(`light-dark needs two colours: ${value}`);
}

function resolve(tokens: ReadonlyMap<string, string>, name: string, mode: Mode): string {
  const value = tokens.get(name);
  if (value === undefined) throw new Error(`no token --${name}`);
  const pair = /^light-dark\((.+)\)$/.exec(value)?.[1];
  const chosen = pair === undefined ? value : halves(pair)[mode === 'light' ? 0 : 1];
  const reference = /^var\(--([a-z0-9-]+)\)$/.exec(chosen)?.[1];
  return reference === undefined ? chosen : resolve(tokens, reference, mode);
}

const colourTokens = [...declared.keys()].filter((name) =>
  MODES.every((mode) => /^(#|oklch\()/.test(resolve(declared, name, mode))),
);

const SURFACE_NAMES = ['surface-page', 'surface-sunken', 'surface', 'surface-raised', 'surface-active'];
const STATES = ['danger', 'warning', 'success'];
const SOLIDS = { danger: ['danger-solid', 'danger-solid-hover'], success: ['success-solid'] };
const PLAIN_GROUNDS = [...SURFACE_NAMES, 'surface-selected', 'accent-tint'];
const ALL_GROUNDS = [...PLAIN_GROUNDS, ...STATES.map((state) => `${state}-tint`)];
const PANEL_GROUNDS = ['deep', 'deep-sunken', 'deep-lift'];
const PANEL_MARK_GROUNDS = ['deep', 'deep-sunken'];
const PANEL_MARKS = ['deep-word', 'deep-danger', 'deep-warning', 'deep-success'];

type Pair = { front: string; grounds: readonly string[]; ratio: number };

const PAIRS: readonly Pair[] = [
  ...['ink-strong', 'ink', 'ink-quiet', 'accent-ink'].map((front) => ({ front, grounds: ALL_GROUNDS, ratio: TEXT })),
  ...STATES.map((state) => ({ front: `${state}-ink`, grounds: [...PLAIN_GROUNDS, `${state}-tint`], ratio: TEXT })),
  { front: 'accent-on', grounds: ['accent-solid', 'accent-solid-hover', 'accent-solid-active'], ratio: TEXT },
  ...Object.entries(SOLIDS).map(([state, grounds]) => ({ front: `${state}-on`, grounds, ratio: TEXT })),
  { front: 'line-control', grounds: PLAIN_GROUNDS, ratio: MARK },
  { front: 'accent-line', grounds: PLAIN_GROUNDS, ratio: MARK },
  { front: 'accent-solid', grounds: PLAIN_GROUNDS, ratio: MARK },
  { front: 'accent-focus', grounds: ALL_GROUNDS, ratio: MARK },
  ...Object.keys(SOLIDS).map((state) => ({
    front: `${state}-solid`,
    grounds: [...PLAIN_GROUNDS, `${state}-tint`],
    ratio: MARK,
  })),
  ...['ink-strong', 'ink'].map((front) => ({ front, grounds: ['line'], ratio: TEXT })),
  { front: 'surface-page', grounds: ['danger-ink'], ratio: TEXT },
  ...['deep-on', 'deep-quiet'].map((front) => ({ front, grounds: PANEL_GROUNDS, ratio: TEXT })),
  { front: 'deep-ink', grounds: ['deep-paper', 'deep-on'], ratio: TEXT },
  { front: 'deep-paper', grounds: PANEL_GROUNDS, ratio: TEXT },
  ...PANEL_MARKS.map((front) => ({ front, grounds: PANEL_MARK_GROUNDS, ratio: MARK })),
];

const EXEMPT: Record<string, string> = {
  'ink-disabled': 'a disabled control has no contrast requirement',
  line: 'a separator, never the only boundary of a control',
  'deep-line': 'the edge of a quiet button on the panel, which its text names',
  'danger-line': 'the edge of a tinted block whose text and icon carry the meaning',
  scrim: 'a translucent cover over the page',
  shade: 'the colour of shadows',
  'foreign-paper': 'the white ground of a foreign document',
};

function tokensFor(accent: string): Map<string, string> {
  const derived = deriveAccent(accent);
  const neutrals = deriveNeutrals(accent);
  const tokens = new Map(declared);
  for (const mode of MODES) {
    for (const role of ACCENT_ROLES) tokens.set(`accent-${role}-${mode}`, derived[mode].colors[role]);
    for (const name of NEUTRAL_NAMES) tokens.set(`${name}-${mode}`, neutrals[mode][name]);
  }
  return tokens;
}

function failures(accent: string): string[] {
  const tokens = tokensFor(accent);
  const colour = (name: string, mode: Mode) => parseColor(resolve(tokens, name, mode));
  return MODES.flatMap((mode) =>
    PAIRS.flatMap(({ front, grounds, ratio }) =>
      grounds.flatMap((ground) => {
        const found = contrast(colour(front, mode), colour(ground, mode));
        return found >= ratio ? [] : [`${accent} ${mode} ${front} on ${ground}: ${found.toFixed(2)} < ${ratio}`];
      }),
    ),
  );
}

const STEPS = [0, 51, 102, 153, 204, 255];
const GRID = [
  ...new Set([
    ...STEPS.flatMap((red) => STEPS.flatMap((green) => STEPS.map((blue) => toHex([red, green, blue])))),
    '#000080',
    '#808080',
    '#3b6fd4',
    '#08380b',
    DEFAULT_ACCENT,
  ]),
];

describe('tokens', () => {
  test('every allowed pair holds its contrast with the default accent, in both modes', () => {
    expect(failures(DEFAULT_ACCENT)).toEqual([]);
  });

  test('every allowed pair holds its contrast with any accent of a grid, in both modes', () => {
    expect(GRID.length).toBeGreaterThanOrEqual(200);
    expect(GRID).toEqual(expect.arrayContaining(['#ffffff', '#000000', '#ffff00', '#ff0000']));
    expect(GRID.flatMap(failures)).toEqual([]);
  }, 60_000);

  test('an icon at 75 % in a resting row keeps 3:1 against the page and the hovered row', () => {
    const faded = GRID.flatMap((accent) => {
      const tokens = tokensFor(accent);
      const colour = (name: string, mode: Mode) => parseColor(resolve(tokens, name, mode));
      return MODES.flatMap((mode) =>
        ['surface-page', 'surface-sunken'].flatMap((ground) => {
          const [red, green, blue] = colour('ink-quiet', mode);
          const paper = colour(ground, mode);
          const mix = (part: number, under: number) => part * 0.75 + under * 0.25;
          const found = contrast([mix(red, paper[0]), mix(green, paper[1]), mix(blue, paper[2])], paper);
          return found >= MARK ? [] : [`${accent} ${mode} on ${ground}: ${found.toFixed(2)}`];
        }),
      );
    });

    expect(faded).toEqual([]);
  }, 60_000);

  test('a field has an edge that is stronger than a separator', () => {
    for (const mode of MODES) {
      const surface = parseColor(resolve(declared, 'surface', mode));
      const onSurface = (name: string) => contrast(parseColor(resolve(declared, name, mode)), surface);
      expect(onSurface('line-control')).toBeGreaterThan(onSurface('line') * 1.5);
    }
  });

  test('no colour token stands outside the pairs without a reason', () => {
    const paired = new Set(PAIRS.flatMap(({ front, grounds }) => [front, ...grounds]));
    const fromAccent = [...ACCENT_ROLES.map((role) => `accent-${role}`), ...NEUTRAL_NAMES];
    const inputs = new Set(fromAccent.flatMap((name) => MODES.map((mode) => `${name}-${mode}`)));
    const loose = colourTokens.filter((name) => !paired.has(name) && !inputs.has(name) && EXEMPT[name] === undefined);
    expect(loose).toEqual([]);
  });

  test('every colour written in OKLCH lies inside sRGB, so no browser maps it differently', () => {
    const outside = colourTokens.flatMap((name) =>
      MODES.flatMap((mode) => {
        const written = /^oklch\([\d.]+ ([\d.]+) [\d.]+\)$/.exec(resolve(declared, name, mode))?.[1];
        if (written === undefined) return [];
        const shown = oklchOf(parseColor(resolve(declared, name, mode))).c;
        return Math.abs(shown - Number(written)) < 0.004
          ? []
          : [`${mode} ${name}: ${written} shows ${shown.toFixed(3)}`];
      }),
    );
    expect(outside).toEqual([]);
  });
});

describe('copies of the tokens', () => {
  test('the style sheet starts with the neutrals of the default accent and the fixed colours', () => {
    const derived = deriveNeutrals(DEFAULT_ACCENT);
    for (const mode of MODES) {
      const values = { ...derived[mode], ...STATE_COLORS[mode], ...DEEP_MARKS };
      for (const [name, value] of Object.entries(values)) expect(resolve(declared, name, mode), name).toBe(value);
    }
  });

  test('the style sheet starts with the derivation of the default accent', () => {
    const derived = deriveAccent(DEFAULT_ACCENT);
    for (const mode of MODES) {
      for (const role of ACCENT_ROLES) {
        expect(resolve(declared, `accent-${role}`, mode)).toBe(derived[mode].colors[role]);
      }
    }
  });

  test('the browser bar has the colour of the panel in both modes', async () => {
    const html = await fileText('web/index.html');
    for (const mode of MODES) {
      const colour = toHex(parseColor(resolve(declared, 'deep', mode)));
      expect(html).toContain(`content="${colour}" data-mode="${mode}" data-color="${colour}"`);
    }
  });

  test('the favicon of the file is the mark in the colours of the default accent', async () => {
    expect(await fileText('web/public/favicon.svg')).toBe(faviconSvg(deriveNeutrals(DEFAULT_ACCENT)));
  });

  test('the sign-in page of the server draws the mark of the desk', async () => {
    const source = await fileText('src/http/routes/oauth.ts');

    expect(source).toContain(`d="${MARK_GROUND}"`);
    expect(source).toContain(`d="${MARK_LINES}"`);
  });

  test.each(['src/http/routes/oauth.ts', 'web/index.html'])(
    'the page of %s drawn without the web bundle uses colours of the tokens only',
    async (path) => {
      const source = await fileText(path);
      const known = new Set(
        colourTokens.map((name) => MODES.map((mode) => resolve(declared, name, mode).replaceAll(' ', '')).join()),
      );
      const used = [...source.matchAll(/light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)/g)].map(
        ([, light = '', dark = '']) => `${light},${dark}`,
      );
      expect(used.length).toBeGreaterThan(0);
      expect(used.filter((pair) => !known.has(pair))).toEqual([]);
      expect(source).not.toMatch(/oklch|rgb\(/);
    },
  );
});

describe('accent of the installation', () => {
  test('keeps the hue and says when it had to correct the colour', () => {
    const hueDistance = (first: number, second: number) => Math.abs(((first - second + 540) % 360) - 180);
    const drifted = GRID.flatMap((accent) => {
      const wanted = oklchOf(parseHex(accent));
      if (wanted.c < 0.04) return [];
      const derived = deriveAccent(accent);
      return MODES.flatMap((mode) =>
        (['solid', 'ink', 'line'] as const).flatMap((role) => {
          const shown = oklchOf(parseHex(derived[mode].colors[role]));
          if (shown.c < 0.04) return [];
          const drift = hueDistance(wanted.h, shown.h);
          return drift < 8 ? [] : [`${accent} ${mode} ${role}: ${drift.toFixed(1)}`];
        }),
      );
    });
    expect(drifted).toEqual([]);
    expect(deriveAccent(DEFAULT_ACCENT).light).toMatchObject({ corrected: false, colors: { solid: DEFAULT_ACCENT } });
    for (const extreme of ['#ffffff', '#ffff00']) expect(deriveAccent(extreme).light.corrected).toBe(true);
    expect(deriveAccent('#000000').dark.corrected).toBe(true);
    expect(deriveAccent('#000000').light.corrected).toBe(false);
  }, 60_000);

  test('a solid button changes visibly on hover, for very dark and very light accents too', () => {
    for (const accent of ['#000000', '#ffffff', '#ffff00', '#000080', DEFAULT_ACCENT]) {
      for (const mode of MODES) {
        const { colors } = deriveAccent(accent)[mode];
        expect(contrast(parseHex(colors.solid), parseHex(colors['solid-hover']))).toBeGreaterThan(1.1);
      }
    }
  });

  test('a stored status colour is made readable in both modes, whatever tones the surfaces', () => {
    const stored = [...STATUS_PALETTE.map(({ value }) => value), '#ffffff', '#000000', '#ffff00', '#ff0000'];
    for (const accent of [DEFAULT_ACCENT, '#000000', '#ffffff', '#ffff00', '#ff0000', '#000080']) {
      for (const hex of stored) {
        const mark = readableMark(hex, accent);
        for (const mode of MODES) {
          for (const surface of surfacesOf(accent, mode)) {
            expect(contrast(parseHex(mark[mode]), parseHex(surface))).toBeGreaterThanOrEqual(MARK);
          }
        }
      }
    }
  });
});

describe('the neutrals of an accent', () => {
  const hueDistance = (first: number, second: number) => Math.abs(((first - second + 540) % 360) - 180);
  const TONED = ['surface-active', 'ink-quiet', 'line', 'deep', 'deep-lift'] as const;

  test('carry a breath of its hue, on the page and on the panel', () => {
    const strong = GRID.filter((accent) => oklchOf(parseHex(accent)).c >= 0.1);
    const drifted = strong.flatMap((accent) => {
      const wanted = oklchOf(parseHex(accent));
      const derived = deriveNeutrals(accent);
      return MODES.flatMap((mode) =>
        TONED.flatMap((name) => {
          const shown = oklchOf(parseHex(derived[mode][name]));
          const drift = hueDistance(wanted.h, shown.h);
          return shown.c > 0.005 && drift < 15 ? [] : [`${accent} ${mode} ${name}: ${shown.c.toFixed(3)} ${drift}`];
        }),
      );
    });

    expect(strong.length).toBeGreaterThan(50);
    expect(drifted).toEqual([]);
  });

  test('are grey for a grey accent', () => {
    for (const accent of ['#000000', '#808080', '#ffffff']) {
      const derived = deriveNeutrals(accent);
      for (const mode of MODES) {
        for (const name of NEUTRAL_NAMES) expect(oklchOf(parseHex(derived[mode][name])).c).toBeLessThan(0.002);
      }
    }
  });

  test('keep the panel deep in both themes', () => {
    for (const accent of GRID) {
      const derived = deriveNeutrals(accent);
      for (const mode of MODES) expect(oklchOf(parseHex(derived[mode].deep)).l).toBeLessThan(0.45);
    }
  });
});

describe('theme choice', () => {
  test('is system unless light or dark is stored', () => {
    expect([null, '', 'blue', 'system', 'light', 'dark'].map(choiceFrom)).toEqual([
      'system',
      'system',
      'system',
      'system',
      'light',
      'dark',
    ]);
    expect((['system', 'light', 'dark'] as const).map(colorSchemeOf)).toEqual(['light dark', 'light', 'dark']);
  });

  test('reaches the sandboxed markdown preview', () => {
    const style = markdownStyle('dark', DEFAULT_ACCENT);
    expect(style).toContain('color-scheme:dark');
    expect(style).toContain(deriveAccent(DEFAULT_ACCENT).dark.colors.ink);
  });
});
