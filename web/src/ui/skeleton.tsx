import { cn } from '@web/ui/cn.ts';
import type { ComponentProps } from 'react';

export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('animate-breathe rounded-entry bg-surface-active', className)} {...props} />;
}
