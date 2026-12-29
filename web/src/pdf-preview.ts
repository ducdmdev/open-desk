import { canvasScale } from '@web/attachments-model.ts';
import { GlobalWorkerOptions, getDocument, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

export type PdfPageRender = { done: Promise<boolean>; cancel(): void };

export type PdfPreview = {
  pageCount: number;
  renderPage(pageNumber: number, canvas: HTMLCanvasElement, widthPx: number): PdfPageRender;
  destroy(): Promise<void>;
};

export async function openPdfPreview(bytes: Uint8Array): Promise<PdfPreview> {
  GlobalWorkerOptions.workerSrc = workerUrl;
  const loadingTask = getDocument({ data: bytes.slice(), enableXfa: false });
  const doc = await loadingTask.promise;
  return {
    pageCount: doc.numPages,
    renderPage: (pageNumber, canvas, widthPx) => {
      let task: RenderTask | null = null;
      let cancelled = false;
      const done = doc
        .getPage(pageNumber)
        .then(async (page) => {
          if (cancelled) return false;
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: canvasScale(base, widthPx, window.devicePixelRatio) });
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          task = page.render({ canvas, viewport });
          await task.promise;
          return true;
        })
        .catch(() => false);
      return {
        done,
        cancel: () => {
          cancelled = true;
          task?.cancel();
        },
      };
    },
    destroy: () => loadingTask.destroy(),
  };
}
