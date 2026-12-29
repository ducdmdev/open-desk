import type { AttachmentInventory } from '@desk/domain/attachment-verification.ts';
import type { AttachmentObject, AttachmentStore } from '@desk/domain/ticket-attachments.ts';

export type StoredFake = { bytes: Uint8Array; contentType: string };

export type FakePutFailure = { error: Error; stored: boolean };

export type FakeAttachmentStore = AttachmentStore &
  AttachmentInventory & {
    objects: Map<string, StoredFake>;
    calls: string[];
    failures: { put: FakePutFailure[]; delete: Error[]; open: Error[] };
  };

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

export function createFakeAttachmentStore(): FakeAttachmentStore {
  const objects = new Map<string, StoredFake>();
  const calls: string[] = [];
  const failures: FakeAttachmentStore['failures'] = { put: [], delete: [], open: [] };
  return {
    objects,
    calls,
    failures,
    async put(key, bytes, contentType) {
      calls.push(`put ${key}`);
      const failure = failures.put.shift();
      if (failure !== undefined) {
        if (failure.stored) objects.set(key, { bytes: Uint8Array.from(bytes), contentType });
        throw failure.error;
      }
      objects.set(key, { bytes: Uint8Array.from(bytes), contentType });
    },
    async open(key): Promise<AttachmentObject | null> {
      calls.push(`open ${key}`);
      const failure = failures.open.shift();
      if (failure !== undefined) throw failure;
      const found = objects.get(key);
      return found === undefined ? null : { stream: streamOf(found.bytes), size: found.bytes.byteLength };
    },
    async *list() {
      for (const [key, stored] of objects) yield { key, size: stored.bytes.byteLength };
    },
    async delete(key) {
      calls.push(`delete ${key}`);
      const failure = failures.delete.shift();
      if (failure !== undefined) throw failure;
      objects.delete(key);
    },
  };
}
