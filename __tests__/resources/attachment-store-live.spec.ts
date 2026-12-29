import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { DeskAttachmentStorageConfig } from '@desk/config.ts';
import { type AttachmentObjectStore, createAttachmentObjectStore } from '@desk/resources/attachment-store.ts';
import { PNG_1X1, sizedPng } from '@tests/fixtures/attachment-files.ts';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const ROOT_USER = 'desk-root';
const ROOT_PASSWORD = 'desk-root-secret';
const BUCKET = 'desk-attachments';
const BIG_OBJECT_BYTES = 10 * 1_048_576;

let minio: StartedTestContainer | undefined;
let endpoint = '';

beforeAll(async () => {
  minio = await new GenericContainer('pgsty/minio:RELEASE.2026-08-04T00-00-00Z')
    .withCommand(['server', '/data'])
    .withEnvironment({ MINIO_ROOT_USER: ROOT_USER, MINIO_ROOT_PASSWORD: ROOT_PASSWORD })
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
    .withStartupTimeout(120_000)
    .start();
  endpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
  const admin = new S3Client({
    endpoint,
    region: 'us-east-1',
    credentials: { accessKeyId: ROOT_USER, secretAccessKey: ROOT_PASSWORD },
    forcePathStyle: true,
  });
  try {
    await admin.send(new CreateBucketCommand({ Bucket: BUCKET }));
  } finally {
    admin.destroy();
  }
}, 180_000);

afterAll(async () => {
  await minio?.stop({ remove: true, timeout: 10_000 });
});

function config(overrides: Partial<DeskAttachmentStorageConfig> = {}): DeskAttachmentStorageConfig {
  return {
    endpoint,
    bucket: BUCKET,
    accessKey: ROOT_USER,
    secretKey: ROOT_PASSWORD,
    region: 'us-east-1',
    ...overrides,
  };
}

async function withStore<T>(
  run: (store: AttachmentObjectStore) => Promise<T>,
  overrides: Partial<DeskAttachmentStorageConfig> = {},
): Promise<T> {
  const store = createAttachmentObjectStore(config(overrides));
  try {
    return await run(store);
  } finally {
    store.close();
  }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('attachment object store against a live MinIO', () => {
  test.sequential(
    'puts, opens with its size and deletes an object, and an open after the delete finds nothing',
    async () => {
      await withStore(async (store) => {
        const key = 'tickets/ticket-1/attachment-1';
        expect(await store.open(key)).toBeNull();

        await store.put(key, PNG_1X1, 'image/png');
        const opened = await store.open(key);
        expect(opened?.size).toBe(PNG_1X1.length);
        expect(opened === null ? null : await readAll(opened.stream)).toEqual(PNG_1X1);

        await store.delete(key);
        expect(await store.open(key)).toBeNull();
      });
    },
  );

  test.sequential(
    'lists every object of the bucket across pages with its size, and nothing after a delete',
    async () => {
      const store = createAttachmentObjectStore(config(), { listPageSize: 2 });
      try {
        const keys = [
          'tickets/list-1/a',
          'tickets/list-1/b',
          'tickets/list-2/c',
          'tickets/list-2/d',
          'tickets/list-3/e',
        ];
        for (const [index, key] of keys.entries()) await store.put(key, sizedPng(100 + index), 'image/png');
        const listed = async () => {
          const seen: { key: string; size: number }[] = [];
          for await (const object of store.list()) seen.push(object);
          return seen
            .filter((object) => object.key.startsWith('tickets/list-'))
            .sort((a, b) => a.key.localeCompare(b.key));
        };

        expect(await listed()).toEqual(keys.map((key, index) => ({ key, size: 100 + index })));

        for (const key of keys) await store.delete(key);
        expect(await listed()).toEqual([]);
      } finally {
        store.close();
      }
    },
  );

  test.sequential('deleting an object that is not there is not an error', async () => {
    await withStore(async (store) => {
      await expect(store.delete('tickets/ticket-1/never-existed')).resolves.toBeUndefined();
    });
  });

  test.sequential(
    'carries the largest accepted attachment',
    async () => {
      await withStore(async (store) => {
        const key = 'tickets/ticket-1/attachment-big';
        const bytes = sizedPng(BIG_OBJECT_BYTES);
        await store.put(key, bytes, 'image/png');
        const opened = await store.open(key);
        expect(opened?.size).toBe(BIG_OBJECT_BYTES);
        const read = opened === null ? new Uint8Array(0) : await readAll(opened.stream);
        expect(read.byteLength).toBe(BIG_OBJECT_BYTES);
        expect(Buffer.compare(Buffer.from(read), Buffer.from(bytes))).toBe(0);
        await store.delete(key);
      });
    },
    60_000,
  );

  test.sequential(
    'refuses a write with credentials the store does not know, and a bucket that is not there',
    async () => {
      await withStore(
        async (store) => {
          await expect(store.put('tickets/ticket-1/denied', PNG_1X1, 'image/png')).rejects.toThrow();
          await expect(store.open('tickets/ticket-1/denied')).rejects.toThrow();
        },
        { accessKey: 'someone-else', secretKey: 'not-the-secret' },
      );
      await withStore(
        async (store) => {
          await expect(store.put('tickets/ticket-1/nowhere', PNG_1X1, 'image/png')).rejects.toThrow();
          await expect(store.open('tickets/ticket-1/nowhere')).rejects.toMatchObject({ name: 'NoSuchBucket' });
        },
        { bucket: 'a-bucket-that-does-not-exist' },
      );
    },
  );
});
