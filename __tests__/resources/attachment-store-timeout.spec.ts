import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { crc32 } from 'node:zlib';
import { createAttachmentObjectStore } from '@desk/resources/attachment-store.ts';
import { PNG_1X1 } from '@tests/fixtures/attachment-files.ts';
import { describe, expect, test } from 'vitest';

const HALF = Math.floor(PNG_1X1.byteLength / 2);

async function withServer<T>(server: Server, run: (endpoint: string) => Promise<T>): Promise<T> {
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

const withSilentServer = <T>(run: (endpoint: string) => Promise<T>) =>
  withServer(
    createServer((request) => {
      request.resume();
    }),
    run,
  );

type Answer = (response: ServerResponse) => void;

async function withObjectServer<T>(
  answer: Answer,
  run: (endpoint: string, connectionClosed: Promise<void>) => Promise<T>,
): Promise<T> {
  const closed: { resolve: () => void } = { resolve: () => undefined };
  const connectionClosed = new Promise<void>((resolve) => {
    closed.resolve = resolve;
  });
  const server = createServer((request, response) => {
    request.resume();
    request.socket.once('close', () => closed.resolve());
    answer(response);
  });
  return withServer(server, (endpoint) => run(endpoint, connectionClosed));
}

const HEADERS = { 'content-length': String(PNG_1X1.byteLength), 'content-type': 'image/png' };

function checksumOf(bytes: Uint8Array): string {
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(bytes));
  return sum.toString('base64');
}

const stallsAfterHalf =
  (headers: Record<string, string> = HEADERS): Answer =>
  (response) => {
    response.writeHead(200, headers);
    response.write(PNG_1X1.slice(0, HALF));
  };

const answersInFull =
  (headers: Record<string, string> = HEADERS): Answer =>
  (response) => {
    response.writeHead(200, headers);
    response.end(PNG_1X1);
  };

const CHECKSUMMED = { ...HEADERS, 'x-amz-checksum-crc32': checksumOf(PNG_1X1) };

function storeAt(endpoint: string, requestTimeoutMs: number) {
  return createAttachmentObjectStore(
    { endpoint, bucket: 'desk-attachments', accessKey: 'key', secretKey: 'secret', region: 'us-east-1' },
    { requestTimeoutMs },
  );
}

const bytesOf = (stream: ReadableStream<Uint8Array>) => new Response(stream).arrayBuffer();

describe('attachment object store requests that never answer', () => {
  test.concurrent.each(['put', 'open', 'delete'] as const)(
    '%s fails with a timeout instead of hanging',
    async (call) => {
      await withSilentServer(async (endpoint) => {
        const store = storeAt(endpoint, 150);
        try {
          const attempts = {
            put: () => store.put('tickets/t/a', PNG_1X1, 'image/png'),
            open: () => store.open('tickets/t/a'),
            delete: () => store.delete('tickets/t/a'),
          };
          await expect(attempts[call]()).rejects.toMatchObject({ name: 'TimeoutError' });
        } finally {
          store.close();
        }
      });
    },
    20_000,
  );
});

describe('attachment object reads that stall after the response started', () => {
  test.concurrent.each([
    ['a plain body', HEADERS],
    ['a checksummed body', CHECKSUMMED],
  ])(
    '%s fails at the deadline and closes the connection to the store',
    async (_name, headers) => {
      await withObjectServer(stallsAfterHalf(headers), async (endpoint, connectionClosed) => {
        const store = storeAt(endpoint, 300);
        try {
          const object = await store.open('tickets/t/a');
          if (object === null) throw new Error('the object was not found');
          await expect(bytesOf(object.stream)).rejects.toMatchObject({ name: 'TimeoutError' });
          await connectionClosed;
        } finally {
          store.close();
        }
      });
    },
    10_000,
  );

  test.concurrent(
    'a caller that gives up stops the read before the deadline and closes the connection',
    async () => {
      await withObjectServer(stallsAfterHalf(), async (endpoint, connectionClosed) => {
        const store = storeAt(endpoint, 60_000);
        try {
          const caller = new AbortController();
          const object = await store.open('tickets/t/a', { signal: caller.signal });
          if (object === null) throw new Error('the object was not found');
          const reading = bytesOf(object.stream);
          caller.abort();
          await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
          await connectionClosed;
        } finally {
          store.close();
        }
      });
    },
    10_000,
  );

  test.concurrent(
    'a consumer that cancels in the turn the caller gives up sees the read end, not fail',
    async () => {
      await withObjectServer(stallsAfterHalf(), async (endpoint, connectionClosed) => {
        const store = storeAt(endpoint, 60_000);
        try {
          const caller = new AbortController();
          const object = await store.open('tickets/t/a', { signal: caller.signal });
          if (object === null) throw new Error('the object was not found');
          const reader = object.stream.getReader();
          await reader.read();
          const pending = reader.read().then(
            (read) => (read.done ? 'ended' : 'more bytes'),
            () => 'failed',
          );
          caller.abort();
          await reader.cancel();
          expect(await pending).toBe('ended');
          await connectionClosed;
        } finally {
          store.close();
        }
      });
    },
    10_000,
  );

  test.concurrent(
    'cancelling the stream closes the connection to the store',
    async () => {
      await withObjectServer(stallsAfterHalf(), async (endpoint, connectionClosed) => {
        const store = storeAt(endpoint, 60_000);
        try {
          const object = await store.open('tickets/t/a');
          if (object === null) throw new Error('the object was not found');
          await object.stream.cancel();
          await connectionClosed;
        } finally {
          store.close();
        }
      });
    },
    10_000,
  );

  test.concurrent(
    'a caller that had already given up opens nothing',
    async () => {
      await withObjectServer(answersInFull(), async (endpoint) => {
        const store = storeAt(endpoint, 60_000);
        try {
          const caller = new AbortController();
          caller.abort();
          await expect(store.open('tickets/t/a', { signal: caller.signal })).rejects.toMatchObject({
            name: 'AbortError',
          });
        } finally {
          store.close();
        }
      });
    },
    10_000,
  );

  test.concurrent.each([
    ['a plain body', HEADERS],
    ['a checksummed body', CHECKSUMMED],
  ])(
    '%s that arrives in time is read whole',
    async (_name, headers) => {
      await withObjectServer(answersInFull(headers), async (endpoint) => {
        const store = storeAt(endpoint, 300);
        try {
          const object = await store.open('tickets/t/a');
          if (object === null) throw new Error('the object was not found');
          const bytes = await bytesOf(object.stream);
          expect(Buffer.from(bytes)).toEqual(Buffer.from(PNG_1X1));
          expect(object.size).toBe(PNG_1X1.byteLength);
        } finally {
          store.close();
        }
      });
    },
    10_000,
  );
});
