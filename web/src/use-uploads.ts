import type { ApiClient, AttachmentList } from '@web/api.ts';
import { isAttachmentsDisabled, uploadFailure } from '@web/attachments-model.ts';
import { done, failed, insist } from '@web/bar.ts';
import { wrongContents } from '@web/file-contents.ts';
import { focusInList, PAPERCLIP, UPLOAD_LINES } from '@web/focus-after-removal.ts';
import { nowIso } from '@web/format.ts';
import type { Resource } from '@web/resource-controller.ts';
import { saysSignedOut } from '@web/signed-out.ts';
import { takeUploads } from '@web/upload-handover.ts';
import {
  createUploadQueue,
  notConfirmed,
  pastedFiles,
  patientQuestion,
  screenshotName,
  sortUploads,
  type Upload,
  uploadSentence,
} from '@web/upload-queue.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Temporal } from 'temporal-polyfill';

type Uploads = {
  items: readonly Upload<File>[];
  dragging: boolean;
  add: (files: readonly File[]) => void;
  retry: (id: number) => void;
  cancel: (id: number) => void;
  waiting: number;
};

const NOT_READY = 'The files are not loaded yet. Try again.';
export const NO_FILE_STORE = 'This desk stores no files.';

function insideDialog(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="dialog"], [role="alertdialog"]') !== null;
}

export function carriesFiles(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes('Files') === true;
}

export function pastedInto(event: ClipboardEvent): File[] {
  const intoText = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
  const now = nowIso();
  const zone = Temporal.Now.timeZoneId();
  return pastedFiles<File>(event.clipboardData, intoText).map(
    (file) => new File([file], screenshotName(file.name, now, zone), { type: file.type }),
  );
}

export function useUploads({
  ticketKey,
  resource,
  api,
  onArrived,
}: {
  ticketKey: string;
  resource: Resource<AttachmentList>;
  api: Pick<ApiClient, 'uploadAttachment'>;
  onArrived: () => Promise<void>;
}): Uploads {
  const latest = useRef({ resource, onArrived });
  latest.current = { resource, onArrived };
  const [queue] = useState(() =>
    createUploadQueue<File>(
      async (file, confirmed, signal) => {
        const result = await api.uploadAttachment(ticketKey, file, confirmed, signal);
        const list = latest.current.resource;
        const limits = list.state === 'ready' ? list.data.limits : null;
        if (result.ok || !signal.aborted) await latest.current.onArrived();
        return result.ok ? null : uploadFailure(result.error, limits);
      },
      (batch) => {
        const said = uploadSentence(batch);
        if (batch.refused + batch.failed === 0) done(said);
        else failed(said);
      },
    ),
  );
  const items = useSyncExternalStore(queue.subscribe, queue.state);
  useSessionBack(() => queue.forget(saysSignedOut));
  const [dragging, setDragging] = useState(false);
  const [waiting, setWaiting] = useState(0);
  const standing = useRef<(() => void) | null>(null);

  const [{ add, retry }] = useState(() => {
    const askAbout = (files: readonly File[], addThem: () => void, leaveOut: () => void) => {
      const one = files.length === 1;
      const answered = (run: () => void) => () => {
        setWaiting(0);
        run();
      };
      const lapse = () => {
        setWaiting(0);
        queue.fail(files.map(notConfirmed));
      };
      standing.current = insist(
        patientQuestion(files.map((file) => file.name)),
        lapse,
        { name: one ? 'No, add it' : 'No, add them', run: answered(addThem), main: true },
        { name: one ? 'Leave it out' : 'Leave them out', run: answered(leaveOut) },
      );
      setWaiting(files.length);
    };
    const listed = () => {
      const list = latest.current.resource;
      if (list.state === 'ready') return list.data;
      failed(list.state === 'error' && isAttachmentsDisabled(list.error) ? NO_FILE_STORE : NOT_READY);
      return null;
    };
    const take = async (files: readonly File[]) => {
      if (listed() === null) return;
      const wrong = await wrongContents(files);
      const list = listed();
      if (list === null) return;
      const { limits, attachments, confirmationRequired } = list;
      const onTheirWay = queue.state().filter((upload) => upload.state !== 'failed').length;
      const sorted = sortUploads(files, { limits, count: attachments.length + onTheirWay, wrong });
      const countRefused = queue.refuse(sorted.refused);
      const start = (confirmed: boolean) => {
        queue.add(sorted.fits, confirmed);
        countRefused();
      };
      if (sorted.fits.length === 0) return countRefused();
      if (!confirmationRequired) return start(false);
      askAbout(sorted.fits, () => start(true), countRefused);
    };
    const retry = (id: number) => {
      const item = queue.state().find((upload) => upload.id === id);
      const list = latest.current.resource;
      const confirms = list.state === 'ready' && list.data.confirmationRequired;
      if (item === undefined || item.confirmed || !confirms) return queue.retry(id);
      queue.cancel(id);
      const back = focusInList(null, UPLOAD_LINES, 'button', PAPERCLIP);
      const then = (run: () => void) => () => {
        run();
        window.setTimeout(back, 0);
      };
      askAbout(
        [item.file],
        then(() => queue.add([item.file], true)),
        then(() => undefined),
      );
    };
    const add = (files: readonly File[]) => {
      if (files.length > 0) void take(files);
    };
    return { add, retry };
  });

  useEffect(() => () => standing.current?.(), []);

  useEffect(() => {
    queue.fail(takeUploads(ticketKey));
  }, [queue, ticketKey]);

  useEffect(() => {
    let depth = 0;
    const enter = (event: DragEvent) => {
      if (!carriesFiles(event) || insideDialog(event.target)) return;
      event.preventDefault();
      depth += 1;
      setDragging(true);
    };
    const over = (event: DragEvent) => {
      if (carriesFiles(event) && !insideDialog(event.target)) event.preventDefault();
    };
    const leave = (event: DragEvent) => {
      if (!carriesFiles(event) || insideDialog(event.target)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event) || insideDialog(event.target)) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      add(Array.from(event.dataTransfer?.files ?? []));
    };
    const paste = (event: ClipboardEvent) => {
      if (insideDialog(event.target)) return;
      const files = pastedInto(event);
      if (files.length === 0) return;
      event.preventDefault();
      add(files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
      window.removeEventListener('paste', paste);
    };
  }, [add]);

  return { items, dragging, add, retry, cancel: queue.cancel, waiting };
}
