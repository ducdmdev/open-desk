import {
  contrast,
  nearest,
  type Oklch,
  oklchOf,
  parseColor,
  parseHex,
  type Rgb,
  rgbOf,
  toHex,
} from '@web/theme/color.ts';
import { accentTintOf, type Mode, stateTintsOf, surfacesOf } from '@web/theme/neutrals.ts';

export const ACCENT_ROLES = ['solid', 'solid-hover', 'solid-active', 'on', 'ink', 'tint', 'line', 'focus'] as const;

type AccentRole = (typeof ACCENT_ROLES)[number];

type AccentSet = { colors: Record<AccentRole, string>; corrected: boolean };

type Accent = Record<Mode, AccentSet>;

export const DEFAULT_ACCENT = '#0b7285';

const TEXT_CONTRAST = 4.55;
const MARK_CONTRAST = 3.05;
const LIGHTNESS_STEP = 0.004;
const CORRECTION_DISTANCE = 0.02;
const WHITE = '#ffffff';
const DARK_TEXT = 'oklch(0.18 0.01 255)';

type Demand = { against: readonly Rgb[]; ratio: number };

function meets(color: Rgb, demands: readonly Demand[]): boolean {
  return demands.every(({ against, ratio }) => against.every((other) => contrast(color, other) >= ratio));
}

function readable(wanted: Oklch, mode: Mode, demands: readonly Demand[]): Oklch {
  return nearest(wanted, mode === 'light' ? -LIGHTNESS_STEP : LIGHTNESS_STEP, (color) => meets(color, demands));
}

function distance(first: Rgb, second: Rgb): number {
  const a = oklchOf(first);
  const b = oklchOf(second);
  const radians = ((a.h - b.h) * Math.PI) / 180;
  const chroma = Math.sqrt(Math.max(0, a.c ** 2 + b.c ** 2 - 2 * a.c * b.c * Math.cos(radians)));
  return Math.hypot(a.l - b.l, chroma);
}

function steps(solid: Oklch, mode: Mode): [hover: number, active: number] {
  if (mode === 'light') return solid.l < 0.3 ? [solid.l + 0.18, solid.l + 0.26] : [solid.l - 0.05, solid.l - 0.09];
  return solid.l > 0.9 ? [solid.l - 0.05, solid.l - 0.09] : [solid.l + 0.05, solid.l + 0.09];
}

function deriveMode(hex: string, mode: Mode): AccentSet {
  const input = parseHex(hex);
  const wanted = oklchOf(input);
  const surfaces = surfacesOf(hex, mode).map(parseColor);
  const tint = parseColor(accentTintOf(hex, mode));
  const on = parseColor(mode === 'light' ? WHITE : DARK_TEXT);
  const grounds = [...surfaces, tint];
  const solid = readable(wanted, mode, [
    { against: [on], ratio: TEXT_CONTRAST },
    { against: grounds, ratio: MARK_CONTRAST },
  ]);
  const ink = readable(wanted, mode, [
    { against: [...grounds, ...stateTintsOf(mode).map(parseColor)], ratio: TEXT_CONTRAST },
  ]);
  const line = readable(wanted, mode, [{ against: grounds, ratio: MARK_CONTRAST }]);
  const [hover, active] = steps(solid, mode).map((l) =>
    toHex(rgbOf(readable({ ...solid, l }, mode, [{ against: [on], ratio: TEXT_CONTRAST }]))),
  );
  const colors: Record<AccentRole, string> = {
    solid: toHex(rgbOf(solid)),
    'solid-hover': hover ?? toHex(rgbOf(solid)),
    'solid-active': active ?? toHex(rgbOf(solid)),
    on: toHex(on),
    ink: toHex(rgbOf(ink)),
    tint: toHex(tint),
    line: toHex(rgbOf(line)),
    focus: toHex(rgbOf(ink)),
  };
  return { colors, corrected: distance(input, rgbOf(solid)) > CORRECTION_DISTANCE };
}

export function deriveAccent(hex: string): Accent {
  return { light: deriveMode(hex, 'light'), dark: deriveMode(hex, 'dark') };
}

export function readableMark(hex: string, accent: string = DEFAULT_ACCENT): Record<Mode, string> {
  const source = oklchOf(parseHex(hex));
  const mark = (mode: Mode) =>
    toHex(rgbOf(readable(source, mode, [{ against: surfacesOf(accent, mode).map(parseColor), ratio: MARK_CONTRAST }])));
  return { light: mark('light'), dark: mark('dark') };
}
