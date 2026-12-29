import * as PopoverPrimitive from '@radix-ui/react-popover';
import { cn } from '@web/ui/cn.ts';
import { FLOATING_STYLE } from '@web/ui/control.ts';
import type { ComponentProps } from 'react';

export const Popover = PopoverPrimitive.Root;

export const PopoverTrigger = PopoverPrimitive.Trigger;

export function PopoverContent({ className, ...props }: ComponentProps<typeof PopoverPrimitive.Content>) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        sideOffset={7}
        collisionPadding={8}
        className={cn(FLOATING_STYLE, 'z-popover w-72 max-w-[calc(100vw-1rem)] animate-appear p-3.5', className)}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
