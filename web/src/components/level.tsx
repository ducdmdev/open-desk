import type { Severity } from '@web/api.ts';
import { cn } from '@web/ui/cn.ts';

const LEVEL_MEANINGS: Record<Severity, string> = {
  S1: 'S1, outage or data loss',
  S2: 'S2, an important part fails',
  S3: 'S3, there is a way around',
  S4: 'S4, small',
};

const LEVEL_STYLES: Record<Severity, string> = {
  S1: 'bg-danger-ink text-surface-page',
  S2: 'bg-warning-tint text-warning-ink',
  S3: 'bg-surface-active text-ink-quiet',
  S4: 'bg-surface-active text-ink-quiet',
};

export function Level({
  value,
  title,
  testId,
}: {
  value: Severity | null | undefined;
  title?: string;
  testId?: string;
}) {
  if (value === null || value === undefined) return null;
  return (
    <span
      title={title ?? LEVEL_MEANINGS[value]}
      data-testid={testId}
      className={cn(
        'inline-grid h-5.25 min-w-7 shrink-0 place-items-center rounded-mark px-1.25 text-xs font-bold leading-none',
        LEVEL_STYLES[value],
      )}
    >
      {value}
    </span>
  );
}
