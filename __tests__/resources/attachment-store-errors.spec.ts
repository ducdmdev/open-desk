import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAttachmentObjectStore } from '@desk/resources/attachment-store.ts';
import { PNG_1X1 } from '@tests/fixtures/attachment-files.ts';
import { describe, expect, test } from 'vitest';

type Reply = { status: number; body: string };

const s3Error = (status: number, code: string): Reply => ({
  status,
  body: `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>no</Message><RequestId>1</RequestId></Error>`,
});

async function withAnswer<T>(reply: Reply, run: (endpoint: string) => Promise<T>): Promise<T> {
  const server: Server = createServer((request, response) => {
    request.resume();
    response.writeHead(reply.status, { 'content-type': 'application/xml' });
    response.end(reply.body);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address() as AddressInfo;
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

async function open(reply: Reply) {
  return withAnswer(reply, async (endpoint) => {
    const store = createAttachmentObjectStore(
      { endpoint, bucket: 'desk-attachments', accessKey: 'key', secretKey: 'secret', region: 'us-east-1' },
      { requestTimeoutMs: 2_000 },
    );
    try {
      return await store.open('tickets/t/a').then(
        (object) => ({ missing: object === null }),
        (error: unknown) => ({ failed: error instanceof Error ? error.name : 'unknown' }),
      );
    } finally {
      store.close();
    }
  });
}

describe('what a failed open means', () => {
  test.concurrent('only a key the bucket confirms is absent is missing', async () => {
    expect(await open(s3Error(404, 'NoSuchKey'))).toEqual({ missing: true });
  });

  test.concurrent.each([
    ['a bucket that does not exist', s3Error(404, 'NoSuchBucket'), 'NoSuchBucket'],
    ['credentials the store refuses', s3Error(403, 'AccessDenied'), 'AccessDenied'],
    ['a signature the store refuses', s3Error(403, 'SignatureDoesNotMatch'), 'SignatureDoesNotMatch'],
    ['a store that is failing', s3Error(500, 'InternalError'), 'InternalError'],
  ])('%s is a failure of the store, not a missing file', async (_name, reply, name) => {
    expect(await open(reply)).toEqual({ failed: name });
  });

  test.concurrent('a bare 404 with no S3 error code proves nothing about the key', async () => {
    const outcome = await open({ status: 404, body: '' });
    expect(outcome).toHaveProperty('failed');
  });

  test.concurrent('a put into a missing bucket fails', async () => {
    await withAnswer(s3Error(404, 'NoSuchBucket'), async (endpoint) => {
      const store = createAttachmentObjectStore(
        { endpoint, bucket: 'gone', accessKey: 'key', secretKey: 'secret', region: 'us-east-1' },
        { requestTimeoutMs: 2_000 },
      );
      try {
        await expect(store.put('tickets/t/a', PNG_1X1, 'image/png')).rejects.toMatchObject({ name: 'NoSuchBucket' });
      } finally {
        store.close();
      }
    });
  });
});
