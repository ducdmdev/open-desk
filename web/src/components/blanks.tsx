import { cn } from '@web/ui/cn.ts';
import type { ComponentProps } from 'react';

export function Blanks({ className, ...props }: ComponentProps<'form'>) {
  return (
    <form
      noValidate
      className={cn(
        '-mx-4.5 mt-4 mb-5 grid gap-2.5 rounded-surface bg-surface-sunken px-4.5 pt-5 pb-4.5 [&_input]:max-w-155 [&_input]:bg-surface-page [&_label]:text-lg',
        className,
      )}
      {...props}
    />
  );
}
