import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { TOOL_STYLE } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { X } from 'lucide-react';

export function NewTicketWaiting({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  return (
    <div data-testid="new-ticket-waiting">
      <div
        data-tone="deep"
        className="relative bg-deep px-7 pt-6 pb-5.5 text-deep-on max-tablet:px-5 max-tablet:pt-5 max-tablet:pb-4.5"
      >
        <p aria-hidden className="pr-10 text-xl font-medium text-deep-quiet">
          New ticket
        </p>
        <DialogPrimitive.Close aria-label="Close" className={cn(TOOL_STYLE, 'absolute top-3.5 right-3.5')}>
          <X className="size-5" aria-hidden />
        </DialogPrimitive.Close>
      </div>
      <div className="px-7 pt-5 pb-7 max-tablet:px-5">
        {failed ? (
          <p role="alert">
            The questions could not be loaded.{' '}
            <Button type="button" variant="text" onClick={onRetry}>
              Try again
            </Button>
          </p>
        ) : (
          <Wait rows={5} />
        )}
      </div>
    </div>
  );
}
