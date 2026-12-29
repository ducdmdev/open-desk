import { CODE_HINT, colorName, hexOf, NOT_A_COLOR } from '@web/look-model.ts';
import { deriveNeutrals } from '@web/theme/neutrals.ts';
import { SWATCHES } from '@web/theme/swatches.ts';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { Check } from 'lucide-react';
import { type CSSProperties, type ReactNode, useId, useMemo, useState } from 'react';

type SwatchStyle = CSSProperties & { '--swatch-light': string; '--swatch-dark': string };

function useSwatches() {
  return useMemo(
    () =>
      SWATCHES.map(([hex, name]) => {
        const tones = deriveNeutrals(hex);
        const style: SwatchStyle = { '--swatch-light': tones.light.deep, '--swatch-dark': tones.dark.deep };
        return { hex, name, style };
      }),
    [],
  );
}

export function AccentChoice({
  value,
  shown,
  error,
  hint,
  saving,
  onChange,
}: {
  value: string;
  shown: string;
  error: string | undefined;
  hint: ReactNode | undefined;
  saving: boolean;
  onChange: (accent: string) => void;
}) {
  const group = useId();
  const swatches = useSwatches();
  const [left, setLeft] = useState(false);
  const mistake = left && hexOf(value) === null ? NOT_A_COLOR : undefined;
  const choose = (accent: string) => {
    if (!saving) onChange(accent);
  };
  return (
    <fieldset className="flex min-w-0 flex-col gap-3.5">
      <legend className="mb-2.25 font-bold text-ink-strong">
        Accent <span className="ml-1 font-medium text-ink-quiet">{colorName(shown)}</span>
      </legend>
      <div className="flex flex-wrap gap-2.25 max-tablet:gap-3">
        {swatches.map(({ hex, name, style }) => (
          <label key={hex} title={name} className="relative block cursor-pointer">
            <input
              type="radio"
              name={group}
              aria-label={name}
              checked={hex === shown}
              onChange={() => choose(hex)}
              className="peer absolute inset-0 m-0 size-full cursor-pointer opacity-0"
            />
            <span
              aria-hidden
              style={style}
              className="grid size-11 place-items-center rounded-full shadow-[0_0_0_3px_var(--surface-page)] peer-checked:shadow-[0_0_0_3px_var(--surface-page),0_0_0_5.5px_var(--ink)] peer-focus-visible:outline-[2.5px] peer-focus-visible:outline-offset-[7px] peer-focus-visible:outline-accent-line peer-focus-visible:outline-solid"
            >
              <span className="col-start-1 row-start-1 flex size-full overflow-hidden rounded-full">
                <span className="flex-1 bg-[color:light-dark(var(--swatch-light),var(--swatch-dark))]" />
                <span className="flex-1" style={{ backgroundColor: hex }} />
              </span>
              {hex === shown ? (
                <span className="col-start-1 row-start-1 grid size-5.5 place-items-center rounded-full bg-surface-page text-ink">
                  <Check className="size-4" strokeWidth={3} />
                </span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
      <div className="flex items-start gap-2.5">
        <input
          type="color"
          value={shown}
          aria-label="Pick your own colour"
          onChange={(event) => choose(event.target.value)}
          className="size-11 shrink-0 cursor-pointer rounded-control border-0 bg-surface-sunken p-1 shadow-[inset_0_0_0_1.5px_var(--line-control)] [&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:rounded-entry [&::-webkit-color-swatch]:border-0"
        />
        <Field
          label="Code of the colour"
          hideLabel
          hint={hint ?? CODE_HINT}
          error={error ?? mistake}
          className="min-w-0 flex-1"
        >
          {(control) => (
            <Input
              {...control}
              value={value}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              readOnly={saving}
              className="max-w-55 font-mono"
              data-testid="installation-accent"
              onBlur={() => setLeft(true)}
              onChange={(event) => {
                setLeft(false);
                onChange(event.target.value);
              }}
            />
          )}
        </Field>
      </div>
    </fieldset>
  );
}
