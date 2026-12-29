import { cn } from '@web/ui/cn.ts';
import { LoaderCircle } from 'lucide-react';

export function Spinner({ label, className }: { label?: string; className?: string }) {
  return (
    <span role={label === undefined ? undefined : 'status'} className="inline-flex items-center">
      <LoaderCircle data-spinner className={cn('size-4 shrink-0 animate-spin', className)} aria-hidden />
      {label === undefined ? null : <span className="sr-only">{label}</span>}
    </span>
  );
}
