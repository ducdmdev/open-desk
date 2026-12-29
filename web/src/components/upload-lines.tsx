import { focusInList, PAPERCLIP, UPLOAD_LINES } from '@web/focus-after-removal.ts';
import { besideTryAgain } from '@web/say.ts';
import { Button } from '@web/ui/button.tsx';
import { Spinner } from '@web/ui/spinner.tsx';
import type { Upload } from '@web/upload-queue.ts';

export function UploadLine({
  upload,
  onRetry,
  onCancel,
}: {
  upload: Upload<File>;
  onRetry: (id: number) => void;
  onCancel: (id: number) => void;
}) {
  const failed = upload.state === 'failed';
  const name = upload.file.name;
  const thenFocus = (from: Element, control: string, run: () => void) => {
    const back = focusInList(from, UPLOAD_LINES, control, PAPERCLIP);
    run();
    window.setTimeout(back, 0);
  };
  return (
    <p
      className="flex flex-wrap items-center gap-x-3 pt-1.25 text-md wrap-anywhere text-ink-quiet max-tablet:pt-0"
      data-testid="upload-line"
      data-state={upload.state}
    >
      {failed ? (
        <span role="alert" className="text-danger-ink">
          {name} was not added. {upload.again ? besideTryAgain(upload.problem ?? '') : upload.problem}
        </span>
      ) : (
        <output className="flex items-center gap-2">
          {upload.state === 'sending' ? <Spinner /> : null}
          Adding {name}
        </output>
      )}
      {failed && upload.again ? (
        <Button variant="text" onClick={(event) => thenFocus(event.currentTarget, 'button', () => onRetry(upload.id))}>
          Try again
        </Button>
      ) : null}
      <Button
        variant="text"
        aria-label={`${failed ? 'Remove' : 'Cancel'} ${name}`}
        onClick={(event) => thenFocus(event.currentTarget, '[data-removes]', () => onCancel(upload.id))}
        data-removes
      >
        {failed ? 'Remove' : 'Cancel'}
      </Button>
    </p>
  );
}
