import { cn } from '@web/ui/cn.ts';
import type { ComponentProps } from 'react';

export function Kbd({ className, ...props }: ComponentProps<'kbd'>) {
  return (
    <kbd
      className={cn(
        'inline-flex h-5 min-w-5 items-center justify-center rounded-mark bg-surface-active px-1.5 font-sans text-2xs font-semibold text-ink-quiet',
        className,
      )}
      {...props}
    />
  );
}
