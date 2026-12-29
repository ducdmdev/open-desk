import { linkButtonStyle } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import type { ComponentProps, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';

const TITLE = 'text-lg font-bold text-ink-strong wrap-anywhere';

const QUIET_ACTIONS = cn(
  '[&_[data-variant=ghost]]:text-ink-quiet [&_[data-variant=ghost]:hover]:text-ink',
  '[&_[data-variant=ghost]:focus-visible]:text-ink [&_[data-variant=ghost][data-state=open]]:text-ink',
  'group-hover/row:[&_[data-variant=ghost]:not([data-size=icon])]:bg-surface-active',
  'group-hover/row:[&_[data-variant=ghost]:not([data-size=icon])]:text-ink',
  'group-hover/row:[&_[data-variant=ghost]:not([data-size=icon]):hover]:bg-line',
  'group-hover/row:[&_[data-variant=ghost]:not([data-size=icon]):active]:bg-line',
  '[&_[data-variant=ghost]:not([data-size=icon]):focus-visible]:bg-surface-active',
  'max-sm:[&_[data-variant=ghost]:not([data-size=icon])]:bg-surface-active',
  'max-sm:[&_[data-variant=ghost]:not([data-size=icon])]:text-ink',
  'pointer-fine:[&_[data-size=icon]:not(:disabled)]:opacity-75',
  'group-hover/row:[&_[data-size=icon]:not(:disabled)]:opacity-100',
  '[&_[data-size=icon]:focus-visible:not(:disabled)]:opacity-100',
  '[&_[data-size=icon][data-state=open]:not(:disabled)]:opacity-100',
);

export function RowLink({ className, ...props }: LinkProps) {
  return <Link data-variant="ghost" className={cn(linkButtonStyle('ghost'), className)} {...props} />;
}

export function Rows({ className, ...props }: ComponentProps<'ol'>) {
  return <ol className={cn('flex flex-col', className)} {...props} />;
}

function columns(grip: ReactNode, level: ReactNode): string {
  if (level === undefined) return 'grid-cols-[minmax(0,1fr)_auto]';
  return grip === undefined ? 'grid-cols-[2.25rem_minmax(0,1fr)_auto]' : 'grid-cols-[auto_2.25rem_minmax(0,1fr)_auto]';
}

function ownLine(grip: ReactNode, level: ReactNode): string {
  if (level === undefined) return 'max-sm:col-span-full';
  return grip === undefined ? 'max-sm:col-start-2 max-sm:col-end-[-1]' : 'max-sm:col-start-3 max-sm:col-end-[-1]';
}

export function Row({
  title,
  to,
  grip,
  level,
  meta,
  actions,
  stacked = false,
  actionsClassName,
  children,
  className,
  ...props
}: Omit<ComponentProps<'li'>, 'title'> & {
  title: ReactNode;
  to?: string;
  grip?: ReactNode;
  level?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  stacked?: boolean;
  actionsClassName?: string;
}) {
  return (
    <li
      className={cn(
        'group/row relative -mx-3 rounded-surface px-3 hover:bg-surface-sunken has-[[data-row]:focus-visible]:bg-surface-sunken has-[[data-row]:focus-visible]:outline-[2.5px] has-[[data-row]:focus-visible]:-outline-offset-[2.5px] has-[[data-row]:focus-visible]:outline-accent-line has-[[data-row]:focus-visible]:outline-solid',
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          'grid items-start gap-x-3.5 gap-y-1 border-t border-line py-3.5 group-first/row:border-transparent group-hover/row:border-transparent [li:hover+li>&]:border-transparent',
          columns(grip, level),
        )}
      >
        {grip}
        {level === undefined ? null : <div className="pt-0.75">{level}</div>}
        <div className="min-w-0">
          {to === undefined ? (
            <span className={TITLE}>{title}</span>
          ) : (
            <Link
              to={to}
              data-row
              title={typeof title === 'string' ? title : undefined}
              className={cn(
                TITLE,
                'line-clamp-3 underline-offset-4 after:absolute after:inset-0 after:rounded-surface hover:underline focus-visible:outline-none',
              )}
            >
              {title}
            </Link>
          )}
          {children === undefined ? null : (
            <div className="mt-0.5 text-ink-quiet wrap-anywhere [&_a]:relative [&_a]:z-1 [&_b]:text-ink [&_button]:relative [&_button]:z-1">
              {children}
            </div>
          )}
          {meta === undefined ? null : (
            <p className="mt-1.25 flex flex-wrap items-center gap-x-3.75 gap-y-0.5 text-sm text-ink-quiet wrap-anywhere [&_a]:relative [&_a]:z-1">
              {meta}
            </p>
          )}
        </div>
        {actions === undefined ? null : (
          <div
            className={cn(
              'relative z-1 flex items-center gap-1',
              stacked ? 'max-sm:flex-col max-sm:gap-0' : cn(ownLine(grip, level), 'max-sm:justify-self-start'),
              QUIET_ACTIONS,
              actionsClassName,
            )}
          >
            {actions}
          </div>
        )}
      </div>
    </li>
  );
}
