import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { type DeskAttachmentStorageConfig, deskConfig } from '@desk/config.ts';
import { atom, tags } from '@pumped-fn/lite';

export type AttachmentObject = { stream: ReadableStream<Uint8Array>; size: number };

export type AttachmentReadOptions = { signal?: AbortSignal | undefined };

export type AttachmentObjectStore = {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  open(key: string, options?: AttachmentReadOptions): Promise<AttachmentObject | null>;
  delete(key: string): Promise<void>;
};

export type StoredObjectInfo = { key: string; size: number };

export type AttachmentObjectInventory = { list(): AsyncIterable<StoredObjectInfo> };

export type ClosableAttachmentStore = AttachmentObjectStore & AttachmentObjectInventory & { close(): void };

const REQUEST_TIMEOUT_MS = 60_000;

export type AttachmentObjectStoreOptions = { requestTimeoutMs?: number; listPageSize?: number };

function isMissingObject(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'NoSuchKey';
}

type ReadDeadline = { signal: AbortSignal; release(): void };

function startReadTimer(timeoutMs: number): ReadDeadline {
  const expired = new AbortController();
  const timer = setTimeout(
    () => expired.abort(new DOMException('attachment read timed out', 'TimeoutError')),
    timeoutMs,
  );
  return { signal: expired.signal, release: () => clearTimeout(timer) };
}

function readingUntil(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onSettled: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let settled = false;
  let onAbort: () => void = () => undefined;
  const settle = () => {
    settled = true;
    signal.removeEventListener('abort', onAbort);
    onSettled();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = () => {
        if (settled) return;
        settle();
        controller.error(signal.reason);
        reader.cancel(signal.reason).catch(() => undefined);
      };
      const failNextTurnTimer = () => {
        setTimeout(fail, 0);
      };
      onAbort = failNextTurnTimer;
      if (signal.aborted) failNextTurnTimer();
      else signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const read = await reader.read();
        if (settled || signal.aborted) return;
        if (read.done) {
          settle();
          controller.close();
        } else {
          controller.enqueue(read.value);
        }
      } catch (error) {
        if (settled || signal.aborted) return;
        settle();
        controller.error(error);
      }
    },
    async cancel(reason) {
      settle();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

export function createAttachmentObjectStore(
  storage: DeskAttachmentStorageConfig,
  options: AttachmentObjectStoreOptions = {},
): ClosableAttachmentStore {
  const requestTimeout = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const client = new S3Client({
    endpoint: storage.endpoint,
    region: storage.region,
    credentials: { accessKeyId: storage.accessKey, secretAccessKey: storage.secretKey },
    forcePathStyle: true,
    requestHandler: { requestTimeout, throwOnRequestTimeout: true },
  });
  const bucket = storage.bucket;
  return {
    async put(key, bytes, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: bytes,
          ContentType: contentType,
          ContentLength: bytes.byteLength,
        }),
      );
    },
    async open(key, { signal } = {}) {
      const deadline = startReadTimer(requestTimeout);
      const until = signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, signal]);
      try {
        const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: until });
        const body = object.Body?.transformToWebStream();
        if (body === undefined || object.ContentLength === undefined) {
          await body?.cancel();
          throw new Error('attachment object answered without a body or a length');
        }
        return { stream: readingUntil(body, until, deadline.release), size: object.ContentLength };
      } catch (error) {
        deadline.release();
        if (isMissingObject(error)) return null;
        throw until.aborted ? until.reason : error;
      }
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
    async *list(): AsyncGenerator<StoredObjectInfo> {
      let continuationToken: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            ContinuationToken: continuationToken,
            MaxKeys: options.listPageSize,
          }),
        );
        for (const object of page.Contents ?? []) {
          if (object.Key !== undefined && object.Size !== undefined) yield { key: object.Key, size: object.Size };
        }
        continuationToken = page.IsTruncated === true ? page.NextContinuationToken : undefined;
      } while (continuationToken !== undefined);
    },
    close() {
      client.destroy();
    },
  };
}

export const attachmentStorage = atom({
  deps: { config: tags.required(deskConfig) },
  factory: (ctx, { config }): (AttachmentObjectStore & AttachmentObjectInventory) | null => {
    if (config.attachments.storage === null) return null;
    const store = createAttachmentObjectStore(config.attachments.storage);
    ctx.cleanup(() => store.close());
    return store;
  },
});
