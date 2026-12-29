import { cn } from '@web/ui/cn.ts';
import { RadioGroup, RadioGroupItem } from '@web/ui/radio-group.tsx';
import { type ReactNode, useId } from 'react';

type Option<Value extends string> = { value: Value; name: ReactNode; hint?: ReactNode; disabled?: boolean };

export function Options<Value extends string>({
  label,
  value,
  options,
  onChange,
  hideLabel = false,
  disabled,
  className,
}: {
  label: string;
  value: Value;
  options: readonly Option<Value>[];
  onChange: (value: Value) => void;
  hideLabel?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  return (
    <div className={cn('flex min-w-0 flex-col', className)}>
      <p id={labelId} className={hideLabel ? 'sr-only' : 'mb-1.75 font-semibold text-ink-strong'}>
        {label}
      </p>
      <RadioGroup
        aria-labelledby={labelId}
        value={value}
        disabled={disabled}
        className="gap-1"
        onValueChange={(next) => {
          const chosen = options.find((option) => option.value === next);
          if (chosen !== undefined) onChange(chosen.value);
        }}
      >
        {options.map((option) => {
          const item = `${id}-${option.value}`;
          return (
            <label
              key={option.value}
              htmlFor={item}
              className="-mx-3 grid cursor-pointer grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-x-2.75 rounded-control px-3 py-2.25 hover:bg-surface-sunken has-disabled:cursor-default has-disabled:text-ink-quiet has-[[data-state=checked]]:bg-surface-sunken has-[[data-state=checked]]:outline-2 has-[[data-state=checked]]:-outline-offset-2 has-[[data-state=checked]]:outline-accent-line has-[[data-state=checked]]:outline-solid"
            >
              <RadioGroupItem
                id={item}
                value={option.value}
                disabled={option.disabled}
                aria-labelledby={`${item}-name`}
                aria-describedby={option.hint === undefined ? undefined : `${item}-hint`}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span id={`${item}-name`} className="block font-semibold">
                  {option.name}
                </span>
                {option.hint === undefined ? null : (
                  <span id={`${item}-hint`} className="block text-sm text-ink-quiet">
                    {option.hint}
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </RadioGroup>
    </div>
  );
}
