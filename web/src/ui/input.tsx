import { cn } from '@web/ui/cn.ts';
import { CONTROL_STYLE } from '@web/ui/control.ts';
import type { ComponentProps } from 'react';

export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return (
    <input
      type={type}
      className={cn(
        CONTROL_STYLE,
        'flex h-control items-center px-4 pointer-coarse:min-h-target [&[readonly]]:bg-surface-active file:mr-2.5 file:h-6 file:rounded-full file:border-0 file:bg-surface-active file:px-2.5 file:text-xs file:font-semibold file:text-ink',
        type === 'file' && 'pl-1.5 leading-6 pointer-coarse:leading-10',
        className,
      )}
      {...props}
    />
  );
}
