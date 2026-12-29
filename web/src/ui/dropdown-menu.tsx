import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import { number } from '@web/say.ts';
import { cn } from '@web/ui/cn.ts';
import { FLOATING_STYLE, OPTION_STYLE } from '@web/ui/control.ts';
import { PHONE, useMediaQuery } from '@web/use-media-query.ts';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { type ComponentProps, type ReactNode, useCallback, useId, useState } from 'react';

export const DropdownMenu = DropdownMenuPrimitive.Root;

export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

export function DropdownMenuGroup({
  label,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Group> & { label?: string }) {
  const id = useId();
  return (
    <DropdownMenuPrimitive.Group aria-labelledby={label === undefined ? undefined : id} {...props}>
      {label === undefined ? null : <DropdownMenuLabel id={id}>{label}</DropdownMenuLabel>}
      {children}
    </DropdownMenuPrimitive.Group>
  );
}

const MENU_STYLE = cn(
  FLOATING_STYLE,
  'z-popover max-h-[min(35rem,var(--radix-dropdown-menu-content-available-height,80vh))] min-w-55 max-w-[min(25rem,calc(100vw-1.25rem))] animate-appear overflow-y-auto p-1.75',
);

const ENTRY_STYLE = cn(OPTION_STYLE, 'px-2.75 py-1.5');

export function DropdownMenuContent({ className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        sideOffset={7}
        collisionPadding={12}
        className={cn(MENU_STYLE, className)}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      className={cn('px-2.75 pt-1.75 pb-1 text-xs font-medium text-ink-quiet', className)}
      {...props}
    />
  );
}

export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return <DropdownMenuPrimitive.Separator className={cn('mx-2 my-1.5 h-px bg-line', className)} {...props} />;
}

type ItemProps = ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  hint?: ReactNode;
  count?: number | string;
  checked?: boolean;
  stay?: boolean;
};

function choiceState(checked: boolean | undefined, several: boolean) {
  if (checked === undefined) return {};
  return { role: several ? 'menuitemcheckbox' : 'menuitemradio', 'aria-checked': checked };
}

export function DropdownMenuItem({
  className,
  hint,
  count,
  checked,
  stay = false,
  onSelect,
  children,
  ...props
}: ItemProps) {
  const id = useId();
  const rich = hint !== undefined || count !== undefined || checked !== undefined;
  const names = rich ? [`${id}-name`, count === undefined ? '' : `${id}-count`].join(' ').trim() : undefined;
  return (
    <DropdownMenuPrimitive.Item
      className={cn(ENTRY_STYLE, className)}
      aria-labelledby={names}
      aria-describedby={hint === undefined ? undefined : `${id}-hint`}
      onSelect={(event) => {
        onSelect?.(event);
        if (stay) event.preventDefault();
      }}
      {...choiceState(checked, stay)}
      {...props}
    >
      {rich ? (
        <>
          <span className="flex min-w-0 flex-1 flex-col">
            <span id={`${id}-name`} className="flex min-w-0 items-center gap-2">
              {children}
            </span>
            {hint === undefined ? null : (
              <span id={`${id}-hint`} className="text-xs font-normal text-ink-quiet">
                {hint}
              </span>
            )}
          </span>
          {count === undefined ? null : (
            <span id={`${id}-count`} className="shrink-0 font-normal text-ink-quiet tabular-nums">
              {typeof count === 'number' ? number(count) : count}
            </span>
          )}
          {checked === undefined ? null : (
            <Check className={cn('size-4 shrink-0 text-accent-ink', !checked && 'invisible')} aria-hidden />
          )}
        </>
      ) : (
        children
      )}
    </DropdownMenuPrimitive.Item>
  );
}

export function Under({ label, children }: { label: string; children: ReactNode }) {
  const phone = useMediaQuery(PHONE);
  const [open, setOpen] = useState(false);
  const reveal = useCallback((node: HTMLDivElement | null) => node?.scrollIntoView({ block: 'nearest' }), []);
  if (!phone) {
    return (
      <DropdownMenuPrimitive.Sub>
        <DropdownMenuPrimitive.SubTrigger className={cn(ENTRY_STYLE, 'data-[state=open]:bg-surface-sunken')}>
          <span className="flex-1">{label}</span>
          <ChevronRight className="size-4 shrink-0 text-accent-ink" aria-hidden />
        </DropdownMenuPrimitive.SubTrigger>
        <DropdownMenuPrimitive.Portal>
          <DropdownMenuPrimitive.SubContent sideOffset={6} collisionPadding={12} className={MENU_STYLE}>
            {children}
          </DropdownMenuPrimitive.SubContent>
        </DropdownMenuPrimitive.Portal>
      </DropdownMenuPrimitive.Sub>
    );
  }
  return (
    <>
      <DropdownMenuPrimitive.Item
        className={ENTRY_STYLE}
        aria-expanded={open}
        onSelect={(event) => {
          event.preventDefault();
          setOpen(!open);
        }}
      >
        <span className="flex-1">{label}</span>
        <ChevronDown className={cn('size-4 shrink-0 text-accent-ink', open && 'rotate-180')} aria-hidden />
      </DropdownMenuPrimitive.Item>
      {open ? (
        <DropdownMenuPrimitive.Group
          ref={reveal}
          aria-label={label}
          className="mb-1 ml-3 border-l-2 border-line pl-1.5"
        >
          {children}
        </DropdownMenuPrimitive.Group>
      ) : null}
    </>
  );
}
