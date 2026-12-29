import { createGunzip } from 'node:zlib';

export type Unpacked = { status: 'ok'; bytes: Uint8Array } | { status: 'too_large' } | { status: 'broken' };

export async function gunzipBounded(packed: Uint8Array, maxBytes: number): Promise<Unpacked> {
  const stream = createGunzip();
  stream.end(packed);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const bytes: Buffer = chunk;
      size += bytes.length;
      if (size > maxBytes) return { status: 'too_large' };
      chunks.push(bytes);
    }
  } catch {
    return { status: 'broken' };
  }
  return { status: 'ok', bytes: Buffer.concat(chunks) };
}
