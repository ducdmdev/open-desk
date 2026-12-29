import { focusHeadingAt } from '@web/focus-after-removal.ts';
import { changedTickets } from '@web/today-words.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { useEffect, useState } from 'react';

export function ChangedNotice({
  waiting,
  onShow,
  heading,
  className,
}: {
  waiting: number;
  onShow: () => void;
  heading: string;
  className?: string;
}) {
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked || waiting > 0) return;
    setAsked(false);
    focusHeadingAt(heading);
  }, [asked, waiting, heading]);
  const show = () => {
    setAsked(true);
    onShow();
  };
  return (
    <output
      className={cn('pointer-events-none sticky top-3.5 z-sticky -mt-5.5 mb-5.5 flex h-0 justify-center', className)}
    >
      {waiting === 0 ? null : (
        <Button className="pointer-events-auto animate-appear shadow-drag" onClick={show}>
          {changedTickets(waiting)}
        </Button>
      )}
    </output>
  );
}
