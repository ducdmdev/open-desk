import type { Me } from '@web/api.ts';
import { ThemeSwitch } from '@web/components/theme-switch.tsx';
import { Face } from '@web/ui/face.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@web/ui/popover.tsx';
import { TOOL_STYLE } from '@web/ui/voice.tsx';
import { Bot, Keyboard, LogOut } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';

const CHOICE =
  'flex min-h-row w-full cursor-pointer items-center gap-2.5 rounded-entry px-2.75 py-1.5 text-left font-medium text-ink hover:bg-surface-sunken active:bg-surface-active pointer-coarse:min-h-target [&_svg]:size-4.25 [&_svg]:shrink-0 [&_svg]:text-accent-ink';

export function AccountMenu({
  me,
  onSignOut,
  onShowShortcuts,
}: {
  me: Me;
  onSignOut: () => void;
  onShowShortcuts: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef<(() => void) | null>(null);
  const leaving = useRef(false);
  const login = me.githubLogin ?? me.handle;
  const name = me.displayName ?? login;
  const choose = (action: () => void) => () => {
    chosen.current = action;
    setOpen(false);
  };
  const leave = () => {
    leaving.current = true;
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button ref={trigger} type="button" className={TOOL_STYLE} data-testid="user-menu">
          <Face name={name} size={30} className="bg-deep-paper text-deep-ink" />
          <span className="sr-only">Your account</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-72.5 p-1.75"
        aria-label="Account"
        onCloseAutoFocus={(event) => {
          const action = chosen.current;
          if (leaving.current) {
            leaving.current = false;
            event.preventDefault();
          }
          if (action === null) return;
          chosen.current = null;
          event.preventDefault();
          trigger.current?.focus();
          action();
        }}
      >
        <div className="flex flex-col" data-testid="account-panel">
          <div className="flex min-h-9 items-center justify-between gap-3 px-2.75 pb-1.25 text-md">
            <b className="min-w-0 truncate">{name}</b>
            {me.role === 'admin' ? (
              <span className="shrink-0 text-ink-quiet" data-testid="account-role">
                Admin
              </span>
            ) : null}
          </div>
          <ThemeSwitch className="mx-1 mb-1.75 flex w-auto [&>button]:flex-1" />
          <Link to="/connect" onClick={leave} className={CHOICE} data-testid="account-connect">
            <Bot aria-hidden />
            Connect an AI client
          </Link>
          <button type="button" onClick={choose(onShowShortcuts)} className={CHOICE} data-testid="shortcuts-show">
            <Keyboard aria-hidden />
            Keyboard shortcuts
          </button>
          <button type="button" onClick={choose(onSignOut)} className={CHOICE} data-testid="sign-out">
            <LogOut aria-hidden />
            Sign out
          </button>
          {me.deskVersion == null ? null : (
            <p className="px-2.75 pt-1.75 pb-1 text-xs text-ink-quiet" data-testid="desk-version">
              Version {me.deskVersion}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
