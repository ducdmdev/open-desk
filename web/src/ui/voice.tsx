import { cn } from '@web/ui/cn.ts';
import { TriangleAlert } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';

const SAID_LINKS =
  '[&_a]:underline [&_a]:decoration-deep-word [&_a]:decoration-2 [&_a]:underline-offset-6 [&_a:hover]:decoration-current';

export const TOOL_STYLE =
  'relative grid size-9.5 shrink-0 cursor-pointer place-items-center rounded-full text-deep-quiet transition-colors hover:bg-deep-lift hover:text-deep-on data-[state=open]:bg-deep-lift data-[state=open]:text-deep-on pointer-coarse:size-target max-tablet:h-11 max-tablet:w-10.5';

export function Say({ ticket = false, className, ...props }: ComponentProps<'h1'> & { ticket?: boolean }) {
  return (
    <h1
      tabIndex={-1}
      className={cn(
        'text-say text-pretty wrap-anywhere text-deep-on outline-none max-tablet:text-say-phone',
        SAID_LINKS,
        ticket && 'text-say-ticket',
        className,
      )}
      {...props}
    />
  );
}

export function Sub({ className, ...props }: ComponentProps<'p'>) {
  return (
    <p
      className={cn(
        'mt-2.5 text-xl text-deep-quiet wrap-anywhere max-tablet:mt-1.5 max-tablet:text-lg [&_b]:text-deep-on',
        className,
      )}
      {...props}
    />
  );
}

export function Lines({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        '-mx-2.75 mt-5.5 grid justify-items-start gap-0.75 max-tablet:mx-0 max-tablet:mt-3.5 max-tablet:grid-cols-2 max-tablet:justify-items-stretch max-tablet:gap-1.5 tablet:max-desk:grid-cols-[repeat(2,max-content)] tablet:max-desk:gap-x-7',
        className,
      )}
      {...props}
    />
  );
}

export function Line({
  on,
  onClick,
  children,
  short,
  more,
}: {
  on: boolean;
  onClick: () => void;
  children: ReactNode;
  short?: string;
  more?: ReactNode;
}) {
  return (
    <p className="flex flex-wrap items-center text-lg text-deep-quiet max-tablet:text-md">
      <button
        type="button"
        aria-pressed={on}
        onClick={onClick}
        className="min-h-9.5 cursor-pointer rounded-entry px-2.75 py-1 text-left font-semibold text-deep-on transition-colors hover:bg-deep-lift aria-pressed:bg-deep-paper aria-pressed:text-deep-ink max-tablet:flex max-tablet:min-h-target max-tablet:w-full max-tablet:flex-wrap max-tablet:items-center max-tablet:bg-deep-lift max-tablet:aria-pressed:bg-deep-paper"
      >
        <span className={cn(short !== undefined && 'max-tablet:hidden')}>{children}</span>
        {short === undefined ? null : <span className="hidden max-tablet:inline">{short}</span>}
      </button>
      {more}
    </p>
  );
}

export function Warnings({ className, ...props }: ComponentProps<'output'>) {
  return (
    <output aria-atomic="false" aria-relevant="additions" className={cn('block empty:sr-only', className)} {...props} />
  );
}

export function Warn({ above = false, className, children, ...props }: ComponentProps<'p'> & { above?: boolean }) {
  return (
    <p
      className={cn(
        'flex gap-2.25 border-deep-line text-md text-deep-quiet',
        above ? 'mb-5 border-b-[1.5px] pb-4' : 'mt-5 border-t-[1.5px] pt-4',
        className,
      )}
      {...props}
    >
      <TriangleAlert className="mt-1 size-4.25 shrink-0 text-deep-warning" aria-hidden />
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </p>
  );
}
