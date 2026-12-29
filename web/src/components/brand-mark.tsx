import { MARK_GROUND, MARK_LINES, MARK_VIEW } from '@web/theme/mark.ts';
import { cn } from '@web/ui/cn.ts';

export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox={MARK_VIEW}
      aria-hidden="true"
      focusable="false"
      className={cn('size-6.5 shrink-0', className)}
      data-testid="brand-mark"
    >
      <path className="fill-accent-solid on-deep:fill-deep-paper" d={MARK_GROUND} />
      <path
        className="fill-none stroke-[2.6] stroke-accent-on on-deep:stroke-deep-ink"
        strokeLinecap="round"
        d={MARK_LINES}
      />
    </svg>
  );
}
