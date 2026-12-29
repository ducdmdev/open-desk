import { cn } from '@web/ui/cn.ts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@web/ui/dropdown-menu.tsx';
import type { ComponentProps, ReactNode, Ref } from 'react';

export const SAID =
  'cursor-pointer rounded-mark px-px font-semibold text-ink underline decoration-accent-line decoration-2 underline-offset-5 transition-colors hover:bg-surface-active data-[state=open]:bg-surface-active on-deep:text-deep-on on-deep:decoration-deep-word on-deep:hover:bg-deep-lift on-deep:hover:decoration-current on-deep:data-[state=open]:bg-deep-lift on-deep:data-[state=open]:decoration-current';

const QUIET =
  'cursor-pointer rounded-mark px-0.5 transition-colors hover:bg-surface-active data-[state=open]:bg-surface-active on-deep:hover:bg-deep-lift on-deep:data-[state=open]:bg-deep-lift';

export function Word({
  children,
  what,
  items,
  quiet = false,
  align = 'start',
  open,
  onOpenChange,
  onCloseAutoFocus,
  className,
  ref,
}: {
  children: string;
  what: string;
  items: ReactNode;
  quiet?: boolean;
  align?: 'start' | 'end';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: ComponentProps<typeof DropdownMenuContent>['onCloseAutoFocus'];
  className?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <DropdownMenu
      modal={false}
      {...(open === undefined ? {} : { open })}
      {...(onOpenChange === undefined ? {} : { onOpenChange })}
    >
      <DropdownMenuTrigger asChild>
        <button
          ref={ref}
          type="button"
          data-word
          aria-label={`${children}, change ${what}`}
          title={`Change ${what}`}
          className={cn('hit-target', quiet ? QUIET : SAID, className)}
        >
          {children}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} {...(onCloseAutoFocus === undefined ? {} : { onCloseAutoFocus })}>
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
