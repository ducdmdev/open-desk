import { cn } from '@web/ui/cn.ts';

export function Wait({ rows = 4, className }: { rows?: number; className?: string }) {
  const lines = Array.from({ length: rows }, (_, index) => ({ at: index, width: Math.max(20, 88 - index * 13) }));
  return (
    <div aria-busy="true" className={cn('grid gap-3.75', className)}>
      <span className="sr-only">Loading</span>
      {lines.map((line) => (
        <span
          key={line.at}
          aria-hidden
          className="h-4.25 animate-breathe rounded-full bg-surface-active on-deep:h-7 on-deep:rounded-entry on-deep:bg-deep-lift"
          style={{ width: `${line.width}%` }}
        />
      ))}
    </div>
  );
}
