import { cn } from '@web/ui/cn.ts';
import { CircleAlert } from 'lucide-react';
import { type ReactNode, useId } from 'react';

type FieldControl = {
  id: string;
  'aria-describedby': string | undefined;
  'aria-invalid': boolean | undefined;
};

export function Field({
  label,
  hideLabel = false,
  hint,
  error,
  className,
  children,
}: {
  label: string;
  hideLabel?: boolean;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  children: (control: FieldControl) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const failed = error !== undefined && error !== null;
  const described = [hint === undefined ? null : hintId, failed ? errorId : null].filter(Boolean).join(' ');
  return (
    <div data-field="" className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <label
        htmlFor={id}
        className={cn('text-sm font-semibold text-ink-strong on-deep:text-deep-on', hideLabel && 'sr-only')}
      >
        {label}
      </label>
      {children({ id, 'aria-describedby': described || undefined, 'aria-invalid': failed || undefined })}
      {hint === undefined ? null : (
        <p id={hintId} className="text-sm text-ink-quiet on-deep:text-deep-quiet">
          {hint}
        </p>
      )}
      {failed ? (
        <p
          id={errorId}
          role="alert"
          className="flex items-start gap-1.5 text-sm font-medium text-danger-ink on-deep:text-deep-on"
        >
          <CircleAlert className="mt-0.75 size-3.5 shrink-0 on-deep:text-deep-danger" aria-hidden />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}
