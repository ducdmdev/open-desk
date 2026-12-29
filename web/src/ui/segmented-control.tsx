import * as RadioGroupPrimitive from '@radix-ui/react-radio-group';
import { cn } from '@web/ui/cn.ts';
import type { ReactNode } from 'react';

type Segment<Value extends string> = { value: Value; label: ReactNode; disabled?: boolean };

export function SegmentedControl<Value extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  large = false,
  className,
  testId,
}: {
  label: string;
  value: Value;
  options: readonly Segment<Value>[];
  onChange: (value: Value) => void;
  disabled?: boolean;
  large?: boolean;
  className?: string;
  testId?: string;
}) {
  return (
    <RadioGroupPrimitive.Root
      aria-label={label}
      value={value}
      disabled={disabled}
      orientation="horizontal"
      onValueChange={(next) => {
        const chosen = options.find((option) => option.value === next);
        if (chosen !== undefined) onChange(chosen.value);
      }}
      className={cn(
        'inline-flex w-fit gap-0.5 rounded-control bg-surface-active p-0.75',
        large && 'gap-1 rounded-surface p-1',
        className,
      )}
      data-testid={testId}
    >
      {options.map((option) => (
        <RadioGroupPrimitive.Item
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          className={cn(
            'inline-flex h-control-compact items-center justify-center gap-1.5 whitespace-nowrap rounded-entry px-2.75 text-sm font-semibold text-ink-quiet transition-colors hover:text-ink disabled:pointer-events-none disabled:text-ink-disabled data-[state=checked]:bg-surface-raised data-[state=checked]:text-ink-strong data-[state=checked]:shadow-lift pointer-coarse:min-h-target pointer-coarse:min-w-target [&_svg]:size-3.5',
            large &&
              'h-control rounded-control px-4.5 text-base data-[state=checked]:bg-surface-page data-[state=checked]:shadow-[inset_0_0_0_2px_var(--accent-line)]',
          )}
        >
          {option.label}
        </RadioGroupPrimitive.Item>
      ))}
    </RadioGroupPrimitive.Root>
  );
}
