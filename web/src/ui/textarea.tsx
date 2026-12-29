import { cn } from '@web/ui/cn.ts';
import { CONTROL_STYLE } from '@web/ui/control.ts';
import { useAutoHeight } from '@web/ui/use-auto-height.ts';
import type { ComponentProps } from 'react';

export function Textarea({ className, ref, onInput, ...props }: ComponentProps<'textarea'>) {
  const { attach, grow } = useAutoHeight(ref);
  return (
    <textarea
      ref={attach}
      className={cn(
        CONTROL_STYLE,
        'flex min-h-20 resize-none overflow-y-auto px-4 py-2 read-only:bg-surface-active',
        className,
      )}
      onInput={(event) => {
        grow();
        onInput?.(event);
      }}
      {...props}
    />
  );
}
