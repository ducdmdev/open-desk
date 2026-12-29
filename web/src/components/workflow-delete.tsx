import { StatusDot } from '@web/components/status-dot.tsx';
import { count } from '@web/say.ts';
import { Button } from '@web/ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@web/ui/dialog.tsx';
import { Field } from '@web/ui/field.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/ui/select.tsx';
import { type Draft, deleteTargets } from '@web/workflow-model.ts';
import { deleteLines, shownName } from '@web/workflow-words-model.ts';
import { useState } from 'react';

export function WorkflowDelete({
  draft,
  statusKey,
  name,
  held,
  removing,
  onCancel,
  onDelete,
}: {
  draft: Draft;
  statusKey: string;
  name: string;
  held: number;
  removing: boolean;
  onCancel: () => void;
  onDelete: (target: string | null) => void;
}) {
  const targets = deleteTargets(draft, statusKey);
  const [chosen, setChosen] = useState(targets[0]?.key ?? '');
  const target = targets.find((status) => status.key === chosen) ?? targets[0];
  const lines = [
    ...(held === 0 ? ['No ticket is in it.'] : []),
    ...deleteLines(draft, statusKey, held, target === undefined ? null : shownName(target)),
  ];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !removing) onCancel();
      }}
    >
      <DialogContent data-testid="workflow-delete">
        <DialogHeader>
          <DialogTitle>Delete {name}?</DialogTitle>
        </DialogHeader>
        {held === 0 ? null : (
          <Field label={held === 1 ? 'Its ticket goes to' : `Its ${count(held, 'ticket')} go to`}>
            {(control) => (
              <Select value={target?.key ?? ''} onValueChange={setChosen} disabled={removing}>
                <SelectTrigger id={control.id} className="w-full" data-testid="workflow-delete-target">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {targets.map((status) => (
                    <SelectItem key={status.key} value={status.key}>
                      <span className="flex items-center gap-2">
                        <StatusDot color={status.color} />
                        {shownName(status)}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
        )}
        <DialogDescription asChild>
          <ul className="flex flex-col gap-1 text-base" data-testid="workflow-delete-effects">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </DialogDescription>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel} disabled={removing} data-testid="confirm-cancel">
            Keep it
          </Button>
          <Button
            type="button"
            variant="destructive-solid"
            loading={removing}
            onClick={() => onDelete(target?.key ?? null)}
            data-testid="confirm-accept"
          >
            Delete status
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
