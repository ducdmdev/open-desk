import { contrast, nearest, type Oklch, oklchOf, parseColor, parseHex, rgbOf, toHex } from '@web/theme/color.ts';

export const MODES = ['light', 'dark'] as const;

export type Mode = (typeof MODES)[number];

export const NEUTRAL_NAMES = [
  'surface-page',
  'surface-sunken',
  'surface',
  'surface-raised',
  'surface-active',
  'ink-strong',
  'ink',
  'ink-quiet',
  'ink-disabled',
  'line',
  'line-control',
  'deep',
  'deep-sunken',
  'deep-lift',
  'deep-line',
  'deep-quiet',
  'deep-word',
  'deep-paper',
  'deep-ink',
] as const;

export type NeutralName = (typeof NEUTRAL_NAMES)[number];

export type Neutrals = Record<NeutralName, string>;

export const STATE_COLORS = {
  light: {
    'danger-tint': '#fbe9e7',
    'danger-ink': '#b3261e',
    'warning-tint': '#faf0dc',
    'warning-ink': '#8a5200',
    'success-tint': '#e2f3e8',
    'success-ink': '#1b7441',
  },
  dark: {
    'danger-tint': '#3c211e',
    'danger-ink': '#ff8a7d',
    'warning-tint': '#362b19',
    'warning-ink': '#f2b65a',
    'success-tint': '#1a3425',
    'success-ink': '#6bd193',
  },
} as const satisfies Record<Mode, Record<string, string>>;

export const DEEP_MARKS = {
  'deep-on': '#ffffff',
  'deep-danger': '#ff8a7d',
  'deep-warning': '#f2b65a',
  'deep-success': '#6bd193',
} as const;

const TEXT_CONTRAST = 4.55;
const MARK_CONTRAST = 3.05;
const STEP = 0.004;
const SURFACE_TONES = ['page', 'soft', 'firm', 'raised'] as const;

type Tone = readonly [lightness: number, chroma: number];

const LIGHT_TONES = {
  page: [0.992, 0.003],
  soft: [0.966, 0.009],
  firm: [0.935, 0.014],
  raised: [1, 0],
  ink: [0.235, 0.025],
  quiet: [0.46, 0.022],
  faint: [0.64, 0.02],
  line: [0.905, 0.012],
  edge: [0.62, 0.025],
  accentTint: [0.94, 0.035],
  deep: [0.335, 0.07],
  deepSunken: [0.285, 0.062],
  deepLift: [0.4, 0.068],
  deepLine: [0.47, 0.06],
  deepQuiet: [0.86, 0.03],
  deepWord: [0.78, 0.09],
  deepPaper: [0.965, 0.02],
  deepInk: [0.29, 0.07],
} as const satisfies Record<string, Tone>;

type ToneName = keyof typeof LIGHT_TONES;

const TONES: Record<Mode, Record<ToneName, Tone>> = {
  light: LIGHT_TONES,
  dark: {
    page: [0.178, 0.01],
    soft: [0.216, 0.013],
    firm: [0.262, 0.017],
    raised: [0.242, 0.015],
    ink: [0.955, 0.006],
    quiet: [0.755, 0.016],
    faint: [0.54, 0.02],
    line: [0.3, 0.017],
    edge: [0.585, 0.025],
    accentTint: [0.29, 0.05],
    deep: [0.275, 0.052],
    deepSunken: [0.23, 0.045],
    deepLift: [0.335, 0.056],
    deepLine: [0.42, 0.055],
    deepQuiet: [0.84, 0.03],
    deepWord: [0.76, 0.09],
    deepPaper: [0.93, 0.03],
    deepInk: [0.25, 0.055],
  },
};

function tonesOf(hex: string, mode: Mode) {
  const { h, c } = oklchOf(parseHex(hex));
  const wanted = (name: ToneName): Oklch => {
    const [l, chroma] = TONES[mode][name];
    return { l, c: Math.min(chroma, c), h };
  };
  const shown = (name: ToneName): string => toHex(rgbOf(wanted(name)));
  const held = (name: ToneName, step: number, demands: readonly (readonly [readonly string[], number])[]): string => {
    const against = demands.flatMap(([grounds, ratio]) =>
      grounds.map((ground) => ({ ground: parseColor(ground), ratio })),
    );
    return toHex(
      rgbOf(
        nearest(wanted(name), step, (color) => against.every(({ ground, ratio }) => contrast(color, ground) >= ratio)),
      ),
    );
  };
  return { shown, held };
}

export function surfacesOf(hex: string, mode: Mode): string[] {
  return SURFACE_TONES.map(tonesOf(hex, mode).shown);
}

export function stateTintsOf(mode: Mode): string[] {
  const states = STATE_COLORS[mode];
  return [states['danger-tint'], states['warning-tint'], states['success-tint']];
}

export function accentTintOf(hex: string, mode: Mode): string {
  return tonesOf(hex, mode).shown('accentTint');
}

function neutralsOf(hex: string, mode: Mode): Neutrals {
  const { shown, held } = tonesOf(hex, mode);
  const toInk = mode === 'light' ? -STEP : STEP;
  const [page, soft, firm, raised] = [shown('page'), shown('soft'), shown('firm'), shown('raised')];
  const grounds = [page, soft, firm, raised, shown('accentTint')];
  const tinted = [...grounds, ...stateTintsOf(mode)];
  const line = shown('line');
  const edge = held('edge', toInk, [[grounds, MARK_CONTRAST]]);
  const ink = held('ink', toInk, [[[...tinted, line], TEXT_CONTRAST]]);
  const marks = [DEEP_MARKS['deep-danger'], DEEP_MARKS['deep-warning'], DEEP_MARKS['deep-success']];
  const panel = (name: ToneName) =>
    held(name, -STEP, [
      [marks, MARK_CONTRAST],
      [[DEEP_MARKS['deep-on']], TEXT_CONTRAST],
    ]);
  const deep = panel('deep');
  const deepSunken = panel('deepSunken');
  const deepLift = held('deepLift', -STEP, [[[DEEP_MARKS['deep-on']], TEXT_CONTRAST]]);
  const deepPaper = shown('deepPaper');
  return {
    'surface-page': page,
    'surface-sunken': soft,
    surface: raised,
    'surface-raised': raised,
    'surface-active': firm,
    'ink-strong': ink,
    ink,
    'ink-quiet': held('quiet', toInk, [[tinted, TEXT_CONTRAST]]),
    'ink-disabled': shown('faint'),
    line,
    'line-control': edge,
    deep,
    'deep-sunken': deepSunken,
    'deep-lift': deepLift,
    'deep-line': shown('deepLine'),
    'deep-quiet': held('deepQuiet', STEP, [[[deep, deepSunken, deepLift], TEXT_CONTRAST]]),
    'deep-word': held('deepWord', STEP, [[[deep, deepSunken], MARK_CONTRAST]]),
    'deep-paper': deepPaper,
    'deep-ink': held('deepInk', -STEP, [[[deepPaper, DEEP_MARKS['deep-on']], TEXT_CONTRAST]]),
  };
}

export function deriveNeutrals(hex: string): Record<Mode, Neutrals> {
  return { light: neutralsOf(hex, 'light'), dark: neutralsOf(hex, 'dark') };
}
