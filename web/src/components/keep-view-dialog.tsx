import type { ViewOutcome } from '@web/board-views-model.ts';
import { stillTrue } from '@web/signed-out.ts';
import { Button } from '@web/ui/button.tsx';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@web/ui/dialog.tsx';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { useSessionBack } from '@web/use-session-back.ts';
import { type FormEvent, useRef, useState } from 'react';

export function KeepViewDialog({
  onKeep,
  onClose,
}: {
  onKeep: (name: string) => Promise<ViewOutcome<unknown>>;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useSessionBack(() => setProblem(stillTrue));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    const outcome = await onKeep(name);
    setBusy(false);
    if (outcome.ok) return onClose();
    setProblem(outcome.message);
    field.current?.focus();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent aria-describedby={undefined} initialFocus={field} data-testid="keep-view-dialog">
        <DialogTitle>Keep this view</DialogTitle>
        <form noValidate onSubmit={(event) => void submit(event)} className="flex flex-col items-start gap-4">
          <Field label="Name" hint="You find it in the filter menu." error={problem} className="self-stretch">
            {(control) => (
              <Input
                {...control}
                ref={field}
                value={name}
                autoComplete="off"
                onChange={(event) => {
                  setName(event.target.value);
                  setProblem(null);
                }}
              />
            )}
          </Field>
          <DialogFooter className="items-start sm:justify-start">
            <Button type="submit" loading={busy}>
              Keep view
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
