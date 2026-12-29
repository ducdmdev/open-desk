import * as RadioGroupPrimitive from '@radix-ui/react-radio-group';
import { cn } from '@web/ui/cn.ts';
import type { ComponentProps } from 'react';

export function RadioGroup({ className, ...props }: ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return <RadioGroupPrimitive.Root className={cn('grid gap-2', className)} {...props} />;
}

export function RadioGroupItem({ className, ...props }: ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return (
    <RadioGroupPrimitive.Item
      className={cn(
        'hit-target flex aspect-square size-4.75 shrink-0 items-center justify-center rounded-full border-[1.5px] border-line-control bg-surface-raised transition-colors hover:border-ink-quiet active:bg-surface-active disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger-solid data-[state=checked]:border-2 data-[state=checked]:border-accent-line',
        className,
      )}
      {...props}
    >
      <RadioGroupPrimitive.Indicator className="size-2.5 rounded-full bg-accent-line" />
    </RadioGroupPrimitive.Item>
  );
}
