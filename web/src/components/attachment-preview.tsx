import type { ApiClient, Attachment } from '@web/api.ts';
import {
  attachmentHref,
  decodeText,
  describeAttachmentError,
  PREVIEW_SANDBOX,
  type PreviewKind,
  pagesToRender,
  parseA2uiMessages,
  previewDocument,
  textTooLargeToPreview,
} from '@web/attachments-model.ts';
import { ErrorPanel } from '@web/components/feedback.tsx';
import { fileTypeLabel, formatBytes } from '@web/format.ts';
import { installationAccent } from '@web/installation.ts';
import type { PdfPreview } from '@web/pdf-preview.ts';
import { colorSchemeOf } from '@web/theme/choice.ts';
import { markdownStyle } from '@web/theme/preview-document.ts';
import { useThemeChoice } from '@web/theme/theme.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@web/ui/dialog.tsx';
import { useResource } from '@web/use-resource.ts';
import { Trash2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';

const A2uiPreview = lazy(() => import('@web/components/a2ui-preview.tsx'));

type PreviewApi = Pick<ApiClient, 'readAttachment'>;

type PdfState = { status: 'opening' } | { status: 'failed' } | { status: 'ready'; preview: PdfPreview };

function PreviewNote({ text, testId }: { text: string; testId: string }) {
  return (
    <p className="text-sm text-ink-quiet" data-testid={testId}>
      {text}
    </p>
  );
}

const PAGE_PLACEHOLDER_RATIO = '1 / 1.414';

const PAGE_RENDER_MARGIN = '600px 0px';

function PdfPage({ preview, pageNumber }: { preview: PdfPreview; pageNumber: number }) {
  const holderRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  const [height, setHeight] = useState<number | null>(null);
  const [wide, setWide] = useState(false);

  useEffect(() => {
    const holder = holderRef.current;
    if (holder === null) return undefined;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry?.isIntersecting ?? false), {
      rootMargin: PAGE_RENDER_MARGIN,
    });
    observer.observe(holder);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null || !visible) return undefined;
    let active = true;
    const width = (holderRef.current?.clientWidth ?? canvas.clientWidth) * (wide ? 2 : 1);
    const render = preview.renderPage(pageNumber, canvas, width);
    void render.done.then((rendered) => {
      if (!active) return;
      if (rendered) setHeight(canvas.getBoundingClientRect().height);
      else setFailed(true);
    });
    return () => {
      active = false;
      render.cancel();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [preview, pageNumber, visible, wide]);

  return (
    <div ref={holderRef} className="flex flex-col gap-1" style={height === null ? undefined : { minHeight: height }}>
      <div className={cn(wide && 'overflow-x-auto')} data-testid="attachment-preview-sideways">
        <button
          type="button"
          aria-pressed={wide}
          aria-label={`Enlarge page ${pageNumber}`}
          onClick={() => {
            setHeight(null);
            setWide(!wide);
          }}
          className={cn('block w-full rounded-control', wide ? 'w-[200%] cursor-zoom-out' : 'cursor-zoom-in')}
        >
          <canvas
            ref={canvasRef}
            className="h-auto w-full rounded-control border border-line bg-foreign-paper"
            style={height === null ? { aspectRatio: PAGE_PLACEHOLDER_RATIO } : undefined}
            data-testid="attachment-preview-page"
          />
        </button>
      </div>
      {failed ? (
        <PreviewNote text={`Page ${pageNumber} could not be drawn.`} testId="attachment-preview-page-failed" />
      ) : null}
    </div>
  );
}

function PdfPages({ bytes }: { bytes: Uint8Array }) {
  const [state, setState] = useState<PdfState>({ status: 'opening' });

  useEffect(() => {
    let active = true;
    let opened: PdfPreview | null = null;
    setState({ status: 'opening' });
    import('@web/pdf-preview.ts')
      .then((module) => module.openPdfPreview(bytes))
      .then(
        (preview) => {
          opened = preview;
          if (active) setState({ status: 'ready', preview });
          else void preview.destroy();
        },
        () => {
          if (active) setState({ status: 'failed' });
        },
      );
    return () => {
      active = false;
      void opened?.destroy();
    };
  }, [bytes]);

  if (state.status === 'opening')
    return <PreviewNote text="Opening the document" testId="attachment-preview-loading" />;
  if (state.status === 'failed') {
    return (
      <PreviewNote
        text="This PDF cannot be shown here. Download it to open it in another program."
        testId="attachment-preview-failed"
      />
    );
  }
  const { pages, hidden } = pagesToRender(state.preview.pageCount);
  return (
    <div className="flex flex-col gap-4" data-testid="attachment-preview-pdf">
      {pages.map((pageNumber) => (
        <PdfPage key={pageNumber} preview={state.preview} pageNumber={pageNumber} />
      ))}
      {hidden > 0 ? (
        <PreviewNote
          text={`Showing the first ${pages.length} of ${state.preview.pageCount} pages. Download the file to read the rest.`}
          testId="attachment-preview-truncated"
        />
      ) : null}
    </div>
  );
}

function A2uiFrame({ bytes }: { bytes: Uint8Array }) {
  const parsed = useMemo(() => parseA2uiMessages(decodeText(bytes)), [bytes]);
  if (!parsed.ok) {
    return <PreviewNote text="This A2UI prototype is not valid JSON." testId="attachment-preview-failed" />;
  }
  return (
    <Suspense fallback={<PreviewNote text="Loading the preview" testId="attachment-preview-loading" />}>
      <A2uiPreview messages={parsed.messages} />
    </Suspense>
  );
}

type TextBody = { status: 'rendering' } | { status: 'failed' } | { status: 'ready'; body: string };

function useTextBody(kind: 'markdown' | 'html', bytes: Uint8Array): TextBody {
  const [state, setState] = useState<TextBody>({ status: 'rendering' });
  useEffect(() => {
    let active = true;
    const text = decodeText(bytes);
    if (kind === 'html') {
      setState({ status: 'ready', body: text });
      return undefined;
    }
    setState({ status: 'rendering' });
    import('@web/markdown-preview.ts')
      .then((module) => module.renderSafeMarkdown(text, undefined, 'keep'))
      .then(
        (body) => {
          if (active) setState({ status: 'ready', body });
        },
        () => {
          if (active) setState({ status: 'failed' });
        },
      );
    return () => {
      active = false;
    };
  }, [kind, bytes]);
  return state;
}

function TextFrame({ kind, bytes, title }: { kind: 'markdown' | 'html'; bytes: Uint8Array; title: string }) {
  const body = useTextBody(kind, bytes);
  const scheme = colorSchemeOf(useThemeChoice());
  if (body.status === 'rendering') {
    return <PreviewNote text="Loading the document" testId="attachment-preview-loading" />;
  }
  if (body.status === 'failed') {
    return (
      <PreviewNote text="This document cannot be shown here. Download it instead." testId="attachment-preview-failed" />
    );
  }
  const html = previewDocument(kind, body.body, markdownStyle(scheme, installationAccent()));
  return (
    <iframe
      title={title}
      sandbox={PREVIEW_SANDBOX}
      srcDoc={html}
      referrerPolicy="no-referrer"
      className={cn(
        'h-[70vh] w-full rounded-control border border-line',
        kind === 'markdown' ? 'bg-surface-raised' : 'bg-foreign-paper',
      )}
      style={{ colorScheme: kind === 'markdown' ? scheme : 'light' }}
      data-testid="attachment-preview-frame"
    />
  );
}

function PreviewBody({ kind, bytes, title }: { kind: PreviewKind; bytes: Uint8Array; title: string }) {
  if (kind === 'pdf') return <PdfPages bytes={bytes} />;
  if (kind === 'a2ui') return <A2uiFrame bytes={bytes} />;
  if (textTooLargeToPreview(bytes.byteLength)) {
    return (
      <PreviewNote
        text="This file is too large to preview here. Download it to read it."
        testId="attachment-preview-too-large"
      />
    );
  }
  return <TextFrame kind={kind} bytes={bytes} title={title} />;
}

function FetchedPreview({
  ticketKey,
  attachment,
  kind,
  api,
}: {
  ticketKey: string;
  attachment: Attachment;
  kind: PreviewKind;
  api: PreviewApi;
}) {
  const { resource, reload } = useResource(
    () => api.readAttachment(ticketKey, attachment.id),
    `${ticketKey}/${attachment.id}`,
  );
  if (resource.state === 'loading') {
    return <PreviewNote text="Loading the file" testId="attachment-preview-loading" />;
  }
  if (resource.state === 'error') {
    return (
      <ErrorPanel
        title="The file could not be loaded"
        error={resource.error}
        onRetry={() => void reload()}
        testId="attachment-preview-error"
        describe={(error) => describeAttachmentError(error, null)}
      />
    );
  }
  return <PreviewBody kind={kind} bytes={resource.data} title={`Preview of ${attachment.fileName}`} />;
}

export function AttachmentPreviewDialog({
  ticketKey,
  attachment,
  kind,
  api,
  onClose,
  onRemove,
}: {
  ticketKey: string;
  attachment: Attachment;
  kind: PreviewKind | 'image';
  api: PreviewApi;
  onClose: () => void;
  onRemove: () => void;
}) {
  const href = attachmentHref(ticketKey, attachment.id);

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        className="flex max-h-[92vh] w-[min(64rem,calc(100vw-2rem))] max-w-none flex-col sm:max-w-none"
        data-testid="attachment-preview"
      >
        <DialogHeader>
          <DialogTitle className="truncate pr-6">{attachment.fileName}</DialogTitle>
          <DialogDescription>
            {fileTypeLabel(attachment.contentType)} · {formatBytes(attachment.sizeBytes)} ·{' '}
            <a
              href={href}
              download={attachment.fileName}
              className="desk-link"
              data-testid="attachment-preview-download"
            >
              Download
            </a>
          </DialogDescription>
        </DialogHeader>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className="self-start"
          onClick={onRemove}
          data-testid="attachment-remove"
        >
          <Trash2 aria-hidden />
          Remove
        </Button>
        <div className="min-h-0 flex-1 overflow-auto">
          {kind === 'image' ? (
            <img
              src={href}
              alt={attachment.fileName}
              className="mx-auto max-h-full max-w-full rounded-control"
              data-testid="attachment-preview-image"
            />
          ) : (
            <FetchedPreview ticketKey={ticketKey} attachment={attachment} kind={kind} api={api} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
