import { cn } from '@web/ui/cn.ts';
import { Check, CircleAlert, Info, type LucideIcon, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

type HintTone = 'calm' | 'warning' | 'danger' | 'good';

const TONES: Record<HintTone, { style: string; icon: LucideIcon }> = {
  calm: { style: 'bg-surface-sunken text-ink-quiet', icon: Info },
  warning: { style: 'bg-warning-tint text-warning-ink', icon: TriangleAlert },
  danger: { style: 'bg-danger-tint text-danger-ink', icon: CircleAlert },
  good: { style: 'bg-success-tint text-success-ink', icon: Check },
};

export function Hint({
  tone = 'calm',
  children,
  className,
}: {
  tone?: HintTone;
  children: ReactNode;
  className?: string;
}) {
  const { style, icon: Icon } = TONES[tone];
  return (
    <p
      role={tone === 'danger' ? 'alert' : undefined}
      className={cn('flex items-start gap-2.25 rounded-control px-3.5 py-2.5', style, className)}
    >
      <Icon className="mt-0.75 size-4.25 shrink-0" aria-hidden />
      <span className="min-w-0">{children}</span>
    </p>
  );
}
