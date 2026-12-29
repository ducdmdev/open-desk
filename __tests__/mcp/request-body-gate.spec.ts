import { createBufferGate } from '@desk/domain/ticket-attachments.ts';
import { type RequestSlot, withBufferSlot } from '@desk/mcp/request-body-gate.ts';
import { describe, expect, test } from 'vitest';

const KIB = 1_024;

function chunked(sizes: number[], headers: Record<string, string> = {}): Request {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const size = sizes[index];
      if (size === undefined) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
  });
  return new Request('https://desk.example.test/mcp', { method: 'POST', body, headers, duplex: 'half' });
}

const echo = async (request: Request): Promise<Response> => new Response(String((await request.text()).length));

describe('withBufferSlot', () => {
  test.concurrent('a small body without a length reaches the handler whole and takes no slot', async () => {
    const gate = createBufferGate(1);
    const held = gate.acquire();
    const response = await withBufferSlot(chunked([10 * KIB, 10 * KIB]), gate, echo);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(String(20 * KIB));
    held?.();
  });

  test.concurrent('a bulky body without a length is read through, whole, while it holds a slot', async () => {
    const gate = createBufferGate(1);
    const seen: boolean[] = [];
    const response = await withBufferSlot(chunked([40 * KIB, 40 * KIB, 40 * KIB]), gate, async (request, slot) => {
      seen.push(slot !== null);
      return echo(request);
    });
    expect(seen).toEqual([true]);
    expect(gate.acquire()).toBeNull();
    expect(await response.text()).toBe(String(120 * KIB));
    expect(gate.acquire()).not.toBeNull();
  });

  test.concurrent(
    'a bulky body is turned away with 503 and Retry-After when no slot is free, unread past the limit',
    async () => {
      const gate = createBufferGate(1);
      const held = gate.acquire();
      const handled: string[] = [];
      const response = await withBufferSlot(chunked([40 * KIB, 40 * KIB, 40 * KIB]), gate, async () => {
        handled.push('handled');
        return new Response('x');
      });
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('2');
      expect(handled).toEqual([]);
      held?.();
    },
  );

  test.concurrent.each([
    ['at the limit', String(64 * KIB), false],
    ['past the limit', String(64 * KIB + 1), true],
    ['not a number', 'many', true],
  ])('a declared length %s decides without reading the body: bulky is %s', async (_name, length, bulky) => {
    const gate = createBufferGate(1);
    const held = gate.acquire();
    const request = chunked([5], { 'content-length': length });
    const response = await withBufferSlot(request, gate, echo);
    expect(response.status).toBe(bulky ? 503 : 200);
    held?.();
  });

  test.concurrent('the slot is given back when the response body is cancelled or the handler throws', async () => {
    const gate = createBufferGate(1);
    const response = await withBufferSlot(chunked([80 * KIB]), gate, () => Promise.resolve(new Response('stream')));
    expect(gate.acquire()).toBeNull();
    await response.body?.cancel();
    expect(gate.acquire()).not.toBeNull();

    const gate2 = createBufferGate(1);
    await expect(
      withBufferSlot(chunked([80 * KIB]), gate2, () => Promise.reject(new Error('handler failed'))),
    ).rejects.toThrow('handler failed');
    expect(gate2.acquire()).not.toBeNull();
  });

  test.concurrent('a request lends its slot to one operation at a time, and to none once it is over', async () => {
    const gate = createBufferGate(1);
    const held: { slot: RequestSlot | null } = { slot: null };
    const response = await withBufferSlot(chunked([80 * KIB]), gate, async (_request, slot) => {
      held.slot = slot;
      return new Response('stream');
    });
    const giveBack = held.slot?.claim();
    expect(giveBack).toBeTypeOf('function');
    expect(held.slot?.claim()).toBeNull();
    giveBack?.();
    const again = held.slot?.claim();
    expect(again).toBeTypeOf('function');
    again?.();

    expect(await response.text()).toBe('stream');
    expect(held.slot?.claim()).toBeNull();
    expect(gate.acquire()).not.toBeNull();
  });

  test.concurrent('a lent slot stays taken until the operation ends, even when the response is cancelled', async () => {
    const gate = createBufferGate(1);
    const held: { giveBack: (() => void) | null } = { giveBack: null };
    const response = await withBufferSlot(chunked([80 * KIB]), gate, async (_request, slot) => {
      held.giveBack = slot?.claim() ?? null;
      return new Response('stream');
    });
    await response.body?.cancel();
    expect(gate.acquire()).toBeNull();
    held.giveBack?.();
    held.giveBack?.();
    expect(gate.acquire()).not.toBeNull();
    expect(gate.acquire()).toBeNull();
  });

  test.concurrent('reads that are not a POST pass straight through', async () => {
    const gate = createBufferGate(1);
    const held = gate.acquire();
    const response = await withBufferSlot(new Request('https://desk.example.test/mcp'), gate, () =>
      Promise.resolve(new Response('ok')),
    );
    expect(await response.text()).toBe('ok');
    held?.();
  });
});
