import { Checkbox } from '@web/ui/checkbox.tsx';
import { cn } from '@web/ui/cn.ts';
import { type ReactNode, useId } from 'react';

export function Tick({
  checked,
  onChange,
  children,
  hint,
  disabled = false,
  className,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className={cn('grid grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-x-2.75', className)}>
      <Checkbox
        id={id}
        className="mt-0.5"
        checked={checked}
        disabled={disabled}
        aria-describedby={hint === undefined ? undefined : hintId}
        onCheckedChange={(next) => onChange(next === true)}
      />
      <label htmlFor={id} className={cn('font-medium', disabled ? 'text-ink-quiet' : 'cursor-pointer')}>
        {children}
      </label>
      {hint === undefined ? null : (
        <p id={hintId} className="col-start-2 text-sm text-ink-quiet">
          {hint}
        </p>
      )}
    </div>
  );
}
