import { cn } from '@web/ui/cn.ts';
import { CircleAlert, type LucideIcon, TriangleAlert } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';

type AlertTone = 'danger' | 'warning';

const TONES: Record<AlertTone, { style: string; icon: LucideIcon }> = {
  danger: { style: 'bg-danger-tint text-danger-ink', icon: CircleAlert },
  warning: { style: 'bg-warning-tint text-warning-ink', icon: TriangleAlert },
};

export function Alert({
  tone,
  title,
  actions,
  className,
  children,
  role,
  ...props
}: Omit<ComponentProps<'div'>, 'title'> & { tone: AlertTone; title?: ReactNode; actions?: ReactNode }) {
  const { style, icon: Icon } = TONES[tone];
  return (
    <div
      role={role ?? 'alert'}
      className={cn(
        'flex items-start gap-2.25 rounded-control border border-transparent px-3.5 py-2.5 text-sm',
        style,
        className,
      )}
      {...props}
    >
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        {title === undefined ? null : <p className="font-semibold">{title}</p>}
        {children}
      </div>
      {actions}
    </div>
  );
}
