import type { BufferGate } from '@desk/domain/ticket-attachments.ts';

export const ATTACHMENT_REQUEST = 'attachmentRequest';

export type RequestSlot = { claim(): (() => void) | null };

export type AttachmentRequest = { slot: RequestSlot | null; signal: AbortSignal };

export function isAttachmentRequest(value: unknown): value is AttachmentRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'slot' in value &&
    'signal' in value &&
    value.signal instanceof AbortSignal
  );
}

const SMALL_BODY_BYTES = 64 * 1024;
const BUSY_RETRY_AFTER_SECONDS = '2';
const JSON_RPC_SERVER_BUSY = -32000;

function busyResponse(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: JSON_RPC_SERVER_BUSY, message: 'attachments_busy' } }),
    { status: 503, headers: { 'content-type': 'application/json', 'retry-after': BUSY_RETRY_AFTER_SECONDS } },
  );
}

type BodyRead = { done: true } | { done: false; value: Uint8Array };
type BodyReader = { read(): Promise<BodyRead>; cancel(reason?: unknown): Promise<void> };

function replayed(head: readonly Uint8Array[], reader: BodyReader): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = head[next];
      if (chunk !== undefined) {
        next += 1;
        controller.enqueue(chunk);
        return;
      }
      const read = await reader.read();
      if (read.done) controller.close();
      else controller.enqueue(read.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

function releasingWhenDone(body: ReadableStream<Uint8Array>, release: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const read = await reader.read();
        if (read.done) {
          release();
          controller.close();
        } else {
          controller.enqueue(read.value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
}

type Sized = { request: Request; bulky: boolean };

async function sizeOf(request: Request): Promise<Sized> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const bytes = Number(declared);
    return { request, bulky: !(Number.isFinite(bytes) && bytes <= SMALL_BODY_BYTES) };
  }
  if (request.body === null) return { request, bulky: false };
  const reader = request.body.getReader();
  const head: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  while (total <= SMALL_BODY_BYTES && !finished) {
    const read = await reader.read();
    if (read.done) {
      finished = true;
    } else {
      head.push(read.value);
      total += read.value.byteLength;
    }
  }
  const rebuilt = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    body: replayed(head, reader),
    duplex: 'half',
  });
  return { request: rebuilt, bulky: !finished };
}

function requestSlot(release: () => void): { slot: RequestSlot; finish: () => void } {
  let finished = false;
  let lent = false;
  return {
    slot: {
      claim() {
        if (finished || lent) return null;
        lent = true;
        let returned = false;
        return () => {
          if (returned) return;
          returned = true;
          lent = false;
          if (finished) release();
        };
      },
    },
    finish() {
      if (finished) return;
      finished = true;
      if (!lent) release();
    },
  };
}

export async function withBufferSlot(
  request: Request,
  gate: BufferGate,
  handle: (request: Request, slot: RequestSlot | null) => Promise<Response>,
): Promise<Response> {
  if (request.method.toUpperCase() !== 'POST') return handle(request, null);
  const sized = await sizeOf(request);
  if (!sized.bulky) return handle(sized.request, null);
  const release = gate.acquire();
  if (release === null) {
    await sized.request.body?.cancel().catch(() => undefined);
    return busyResponse();
  }
  const { slot, finish } = requestSlot(release);
  try {
    const response = await handle(sized.request, slot);
    if (response.body === null) {
      finish();
      return response;
    }
    return new Response(releasingWhenDone(response.body, finish), response);
  } catch (error) {
    finish();
    throw error;
  }
}
