import { BrandMark } from '@web/components/brand-mark.tsx';
import { sampleCaption } from '@web/look-model.ts';
import { deriveAccent } from '@web/theme/accent.ts';
import { deriveNeutrals, MODES, type Mode } from '@web/theme/neutrals.ts';
import type { CSSProperties } from 'react';

type SampleStyle = CSSProperties & Record<`--${string}`, string>;

function sampleStyle(mode: Mode, accent: string): SampleStyle {
  const { colors } = deriveAccent(accent)[mode];
  const neutrals = deriveNeutrals(accent)[mode];
  return {
    colorScheme: mode,
    '--surface-page': neutrals['surface-page'],
    '--ink': neutrals.ink,
    '--line': neutrals.line,
    '--deep': neutrals.deep,
    '--deep-word': neutrals['deep-word'],
    '--deep-paper': neutrals['deep-paper'],
    '--deep-ink': neutrals['deep-ink'],
    '--accent-solid': colors.solid,
    '--accent-on': colors.on,
    '--accent-ink': colors.ink,
  };
}

function Sample({ mode, accent, name }: { mode: Mode; accent: string; name: string }) {
  return (
    <figure
      data-testid={`accent-preview-${mode}`}
      data-corrected={deriveAccent(accent)[mode].corrected}
      className="min-w-0"
    >
      <div
        aria-hidden
        style={sampleStyle(mode, accent)}
        className="grid min-h-44 grid-cols-[44%_minmax(0,1fr)] overflow-hidden rounded-sheet bg-surface-page text-ink shadow-[0_0_0_1px_var(--line)]"
      >
        <div data-tone="deep" className="min-w-0 bg-deep p-3.75 text-deep-on">
          <p className="flex min-w-0 items-center gap-1.75 text-sm font-bold">
            <BrandMark className="size-4.5" />
            <span className="truncate">{name}</span>
          </p>
          <p className="mt-4.75 text-lg leading-tight font-bold wrap-anywhere">
            2 tickets are <span className="underline decoration-deep-word decoration-2 underline-offset-4">yours</span>.
          </p>
        </div>
        <div className="grid min-w-0 content-center justify-items-start gap-1.25 p-3.75 text-sm leading-snug">
          <p className="font-bold">Card payments time out</p>
          <p>38 errors in 24 h.</p>
          <p className="font-semibold text-accent-ink underline underline-offset-3">SHOP-2</p>
          <span className="mt-1.75 inline-flex h-8 items-center rounded-full bg-accent-solid px-3.25 font-semibold text-accent-on">
            Copy prompt
          </span>
        </div>
      </div>
      <figcaption className="mt-1.75 text-sm text-ink-quiet">{sampleCaption(mode, accent)}</figcaption>
    </figure>
  );
}

export function AccentSamples({ accent, name }: { accent: string; name: string }) {
  return (
    <div className="@container">
      <div data-testid="accent-preview" className="grid gap-4 @lg:grid-cols-2">
        {MODES.map((mode) => (
          <Sample key={mode} mode={mode} accent={accent} name={name} />
        ))}
      </div>
    </div>
  );
}
