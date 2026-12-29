import { Button } from '@web/ui/button.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@web/ui/dropdown-menu.tsx';
import { useAfterClose } from '@web/use-after-close.ts';
import { Ellipsis } from 'lucide-react';
import { Fragment, type ReactNode, useRef } from 'react';

export type MenuAction = {
  name: string;
  run: (from: HTMLElement | null) => void;
  hint?: string | undefined;
  danger?: boolean;
  disabled?: boolean;
  separated?: boolean;
};

export function RowMenu({
  label,
  actions,
  first,
  testId,
}: {
  label: string;
  actions: readonly (MenuAction | null)[];
  first?: ReactNode;
  testId?: string;
}) {
  const closing = useAfterClose();
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          type="button"
          variant="ghost"
          size="icon"
          aria-label={label}
          data-testid={testId}
          className="text-ink-quiet group-hover/row:text-ink"
        >
          <Ellipsis aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={closing.onCloseAutoFocus}>
        {first}
        {actions.map((action) =>
          action === null ? null : (
            <Fragment key={action.name}>
              {action.separated === true ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem
                hint={action.hint}
                disabled={action.disabled === true}
                className={action.danger === true ? 'text-danger-ink' : undefined}
                onSelect={closing.after(() => action.run(trigger.current))}
              >
                {action.name}
              </DropdownMenuItem>
            </Fragment>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
