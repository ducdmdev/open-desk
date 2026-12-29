import { clippedText } from '@web/ticket-model.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { type ReactNode, useId, useState } from 'react';

export function ClampedText({
  text,
  className,
  testId,
  render = (shown) => shown,
}: {
  text: string;
  className?: string;
  testId?: string;
  render?: (shown: string) => ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const clipped = clippedText(text);
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <p id={id} className={cn('w-full min-w-0 whitespace-pre-wrap wrap-anywhere', className)} data-testid={testId}>
        {render(clipped === null || open ? text : clipped)}
      </p>
      {clipped === null ? null : (
        <Button variant="text" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show all'}
        </Button>
      )}
    </div>
  );
}
