import { cn } from '@web/ui/cn.ts';
import type { ReactNode } from 'react';

export function Heading({
  children,
  note,
  actions,
  className,
}: {
  children: ReactNode;
  note?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('mb-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-2', className)}>
      <div className="min-w-0">
        <h2 className="text-2xl font-bold text-ink-strong wrap-anywhere">{children}</h2>
        {note === undefined ? null : <p className="mt-0.5 max-w-[66ch] text-ink-quiet">{note}</p>}
      </div>
      {actions === undefined ? null : <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
