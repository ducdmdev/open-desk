import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { ChevronDown } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

export function foldToggle(from: Element): Element | null | undefined {
  return from.closest('[data-fold]')?.querySelector(':scope > button');
}

export function Fold({
  title,
  note,
  open: openAtFirst = false,
  reveal = 0,
  children,
  className,
}: {
  title: ReactNode;
  note?: ReactNode;
  open?: boolean;
  reveal?: number;
  children: ReactNode;
  className?: string;
}) {
  const [state, setState] = useState({ open: openAtFirst || reveal > 0, reveal });
  if (state.reveal !== reveal) setState({ open: state.open || reveal > state.reveal, reveal });
  const { open } = state;
  const id = useId();
  const opened = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && opened.current) body.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);
  return (
    <div className={cn('mt-1', className)} data-fold="">
      <Button
        type="button"
        variant="text"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          opened.current = true;
          setState((now) => ({ ...now, open: !now.open }));
        }}
      >
        {title}
        <ChevronDown className={cn('transition-transform', open && 'rotate-180')} aria-hidden />
      </Button>
      {note === undefined || open ? null : (
        <span className="ml-2.5 text-ink-quiet on-deep:text-deep-quiet">{note}</span>
      )}
      {open ? (
        <div id={id} ref={body} className="scroll-mb-[calc(var(--foot-height,0px)+0.5rem)] pt-2 pb-1">
          {children}
        </div>
      ) : null}
    </div>
  );
}
