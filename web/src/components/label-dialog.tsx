import { oneSpaced } from '@web/text-match.ts';
import { Button } from '@web/ui/button.tsx';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@web/ui/dialog.tsx';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { type FormEvent, useState } from 'react';

const LABEL_LIMIT = 64;

export function LabelDialog({ onAdd, onClose }: { onAdd: (name: string) => void; onClose: () => void }) {
  const [name, setName] = useState('');
  const add = (event: FormEvent) => {
    event.preventDefault();
    const written = oneSpaced(name);
    if (written === '') return;
    onClose();
    window.setTimeout(() => onAdd(written), 0);
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent aria-describedby={undefined} className="max-w-96" data-testid="label-dialog">
        <DialogHeader>
          <DialogTitle>New label</DialogTitle>
        </DialogHeader>
        <form onSubmit={add} className="flex flex-col gap-4">
          <Field label="Label">
            {(control) => (
              <Input
                {...control}
                value={name}
                maxLength={LABEL_LIMIT}
                onChange={(event) => setName(event.target.value)}
                data-testid="label-input"
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="submit" disabled={name.trim() === ''} data-testid="label-add">
              Add
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
