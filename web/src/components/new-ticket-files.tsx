import { focusInList } from '@web/focus-after-removal.ts';
import type { StagedFile } from '@web/new-ticket-model.ts';
import { Button } from '@web/ui/button.tsx';
import { X } from 'lucide-react';

const CHIPS = '[data-testid="new-ticket-files"] li';
const ATTACH = '[data-testid="new-ticket-attach"]';

export function NewTicketFiles({ files, onRemove }: { files: readonly StagedFile[]; onRemove: (id: number) => void }) {
  const remove = (from: Element, id: number) => {
    const back = focusInList(from, CHIPS, 'button', ATTACH);
    onRemove(id);
    window.setTimeout(back, 0);
  };
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Files" data-testid="new-ticket-files">
      {files.map((entry) =>
        entry.problem === null ? (
          <li
            key={entry.id}
            className="inline-flex max-w-full items-center gap-1 rounded-full bg-surface-active py-0.5 pr-1 pl-3 text-sm font-medium"
          >
            <span className="min-w-0 truncate">{entry.file.name}</span>
            <button
              type="button"
              aria-label={`Remove ${entry.file.name}`}
              onClick={(event) => remove(event.currentTarget, entry.id)}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-full transition-colors hover:bg-line pointer-coarse:size-target"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </li>
        ) : (
          <li key={entry.id} className="flex w-full flex-wrap items-baseline gap-x-3 text-sm wrap-anywhere">
            <span className="text-danger-ink">
              {entry.file.name} was not added. {entry.problem}
            </span>
            <Button
              type="button"
              variant="text"
              aria-label={`Remove ${entry.file.name}`}
              onClick={(event) => remove(event.currentTarget, entry.id)}
            >
              Remove
            </Button>
          </li>
        ),
      )}
    </ul>
  );
}
