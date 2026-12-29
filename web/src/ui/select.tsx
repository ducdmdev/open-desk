import * as SelectPrimitive from '@radix-ui/react-select';
import { cn } from '@web/ui/cn.ts';
import { CONTROL_STYLE, FLOATING_STYLE, OPTION_STYLE } from '@web/ui/control.ts';
import { Check, ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';

export const Select = SelectPrimitive.Root;

export const SelectValue = SelectPrimitive.Value;

export function SelectTrigger({ className, children, ...props }: ComponentProps<typeof SelectPrimitive.Trigger>) {
  return (
    <SelectPrimitive.Trigger
      className={cn(
        CONTROL_STYLE,
        'flex h-control items-center justify-between gap-2 pr-3 pl-4 text-left hover:bg-surface-active active:bg-surface-active data-[state=open]:bg-surface-active [&>span]:line-clamp-1',
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDown className="size-4 shrink-0 text-ink-quiet" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({ className, children, ...props }: ComponentProps<typeof SelectPrimitive.Content>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        position="popper"
        className={cn(
          FLOATING_STYLE,
          'relative z-popover max-h-96 min-w-32 animate-appear overflow-hidden data-[side=bottom]:translate-y-1.5 data-[side=top]:-translate-y-1.5',
          className,
        )}
        {...props}
      >
        <SelectPrimitive.Viewport className="h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)] p-1.75">
          {children}
        </SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({ className, children, ...props }: ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      className={cn(OPTION_STYLE, 'pr-9 pl-2.75 data-[state=checked]:font-semibold', className)}
      {...props}
    >
      <span className="absolute right-2.75 flex size-4 items-center justify-center text-accent-ink">
        <SelectPrimitive.ItemIndicator>
          <Check className="size-4" />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  );
}
