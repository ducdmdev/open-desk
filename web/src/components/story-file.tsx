import type { ApiClient, Attachment } from '@web/api.ts';
import { attachmentHref, isImage, previewKindOf } from '@web/attachments-model.ts';
import { AttachmentPreviewDialog } from '@web/components/attachment-preview.tsx';
import { Button } from '@web/ui/button.tsx';
import { useState } from 'react';

export function StoryFile({
  ticketKey,
  file,
  api,
  onRemove,
}: {
  ticketKey: string;
  file: Attachment;
  api: Pick<ApiClient, 'readAttachment'>;
  onRemove: (file: Attachment) => void;
}) {
  const [open, setOpen] = useState(false);
  const image = isImage(file.contentType);
  const kind = image ? ('image' as const) : previewKindOf(file.contentType);
  const dialog =
    open && kind !== null ? (
      <AttachmentPreviewDialog
        ticketKey={ticketKey}
        attachment={file}
        kind={kind}
        api={api}
        onClose={() => setOpen(false)}
        onRemove={() => {
          setOpen(false);
          window.setTimeout(() => onRemove(file), 0);
        }}
      />
    ) : null;
  if (image) {
    return (
      <div data-testid="story-file" data-file={file.id}>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={`Open ${file.fileName}`}
          className="block w-[min(21.25rem,100%)] cursor-pointer overflow-hidden rounded-control ring-1 ring-line hover:ring-[2.5px] hover:ring-accent-line"
        >
          <img src={attachmentHref(ticketKey, file.id)} alt={file.fileName} loading="lazy" className="block w-full" />
        </button>
        {dialog}
      </div>
    );
  }
  return (
    <span data-testid="story-file" data-file={file.id}>
      {kind === null ? (
        file.fileName
      ) : (
        <Button
          variant="text"
          className="max-w-full text-left text-[length:inherit] whitespace-normal wrap-anywhere"
          onClick={() => setOpen(true)}
        >
          {file.fileName}
        </Button>
      )}
      {dialog}
    </span>
  );
}
