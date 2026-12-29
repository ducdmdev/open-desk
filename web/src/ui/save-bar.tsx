import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';

export function SaveBar({
  changed,
  saving = false,
  name = 'Save',
  onSave,
  onDiscard,
  className,
}: {
  changed: boolean;
  saving?: boolean;
  name?: string;
  onSave: () => void;
  onDiscard: () => void;
  className?: string;
}) {
  if (!changed) return null;
  return (
    <div
      data-save-bar
      className={cn(
        'sticky bottom-0 z-sticky mt-3.5 flex flex-wrap items-center gap-4 bg-surface-page pt-0.5 pb-5',
        className,
      )}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-full h-3.5 bg-[linear-gradient(transparent,var(--surface-page))]"
      />
      <Button type="button" loading={saving} onClick={onSave}>
        {name}
      </Button>
      <Button type="button" variant="text" disabled={saving} onClick={onDiscard}>
        Discard
      </Button>
    </div>
  );
}
