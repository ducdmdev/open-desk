import * as CheckboxPrimitive from '@radix-ui/react-checkbox';
import { cn } from '@web/ui/cn.ts';
import { Check, Minus } from 'lucide-react';
import type { ComponentProps } from 'react';

export function Checkbox({ className, ...props }: ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      className={cn(
        'group hit-target flex size-4.75 shrink-0 items-center justify-center rounded-check border-[1.5px] border-line-control bg-surface-raised transition-colors hover:border-ink-quiet active:bg-surface-active disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger-solid data-[state=checked]:border-accent-solid data-[state=checked]:bg-accent-solid data-[state=checked]:text-accent-on data-[state=indeterminate]:border-accent-solid data-[state=indeterminate]:bg-accent-solid data-[state=indeterminate]:text-accent-on',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator className="flex items-center justify-center text-current">
        <Check className="size-3.5 group-data-[state=indeterminate]:hidden" strokeWidth={3} aria-hidden />
        <Minus className="hidden size-3.5 group-data-[state=indeterminate]:block" strokeWidth={3} aria-hidden />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
