import * as DialogPrimitive from '@radix-ui/react-dialog';
import { onBar } from '@web/ui/bar-region.ts';
import { cn } from '@web/ui/cn.ts';
import { measuredDialogFoot } from '@web/ui/measured-foot.ts';
import { useFocusReturn } from '@web/ui/use-focus-return.ts';
import { X } from 'lucide-react';
import type { ComponentProps, RefObject } from 'react';

export const Dialog = DialogPrimitive.Root;

function DialogClose() {
  return (
    <DialogPrimitive.Close className="absolute top-3 right-3 inline-flex size-9 items-center justify-center rounded-full text-ink-quiet transition-colors hover:bg-surface-active hover:text-ink active:bg-line pointer-coarse:size-target">
      <X className="size-5" aria-hidden />
      <span className="sr-only">Close</span>
    </DialogPrimitive.Close>
  );
}

export function DialogContent({
  className,
  children,
  onInteractOutside,
  initialFocus,
  closeButton = true,
  ...props
}: Omit<ComponentProps<typeof DialogPrimitive.Content>, 'onOpenAutoFocus' | 'onCloseAutoFocus'> & {
  initialFocus?: RefObject<HTMLElement | null>;
  closeButton?: boolean;
}) {
  const focus = useFocusReturn(initialFocus);
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-overlay animate-fade bg-scrim" />
      <DialogPrimitive.Content
        className={cn(
          'fixed top-1/2 left-1/2 z-overlay grid max-h-[calc(100dvh-1rem)] w-[calc(100%-1rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 animate-appear gap-3.5 overflow-y-auto rounded-sheet border border-line bg-surface-raised p-6 shadow-dialog',
          className,
        )}
        {...focus}
        onInteractOutside={(event) => {
          if (onBar(event.target)) event.preventDefault();
          onInteractOutside?.(event);
        }}
        {...props}
      >
        {children}
        {closeButton ? <DialogClose /> : null}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('flex flex-col gap-1.5 pr-8 text-left', className)} {...props} />;
}

export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      ref={measuredDialogFoot}
      className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)}
      {...props}
    />
  );
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title className={cn('text-2xl font-bold text-ink-strong', className)} {...props} />;
}

export function DialogDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description className={cn('text-sm text-ink-quiet', className)} {...props} />;
}
