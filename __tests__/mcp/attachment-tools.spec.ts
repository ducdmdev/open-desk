import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { getTicketHistory } from '@desk/domain/tickets.ts';
import { MAX_INLINE_TEXT_BYTES } from '@desk/mcp/attachment-tools.ts';
import {
  type AttachmentApp,
  type AttachmentAppOptions,
  type ContentBlockOf,
  type Era,
  toolCallMessage,
  withAttachmentApp,
} from '@tests/fixtures/attachment-app.ts';
import {
  A2UI_MESSAGES,
  A2UI_PROTOTYPE,
  GIF_1X1,
  HTML_DOCUMENT,
  MARKDOWN_DOCUMENT,
  PDF_MINIMAL,
  PNG_1X1,
  SVG_DOCUMENT,
  sizedPdf,
  sizedPng,
  toBase64,
} from '@tests/fixtures/attachment-files.ts';
import { CALL_EVENT } from '@tests/fixtures/log.ts';
import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

type Injection = Pick<AttachmentAppOptions, 'wrapRedact' | 'wrapDb'>;

const ERAS: readonly Era[] = ['legacy', 'modern'];
const MAX_BYTES = 262_144;
const LARGE_MAX_BYTES = 6 * 1_048_576;

const AttachmentMeta = z.object({
  id: z.string().nonempty(),
  fileName: z.string(),
  contentType: z.string(),
  sizeBytes: z.number(),
  uploadedBy: z.object({ userId: z.string().nonempty(), handle: z.string().nullable() }),
  createdAt: z.string(),
});

const Added = z.object({ key: z.string(), attachment: AttachmentMeta });

async function addPng(app: AttachmentApp, fileName = 'screenshot.png', key = app.ticketKey, bearer = app.memberToken) {
  return app.call(bearer, 'add_attachment', {
    key,
    fileName,
    contentBase64: toBase64(PNG_1X1),
    confirmNoPersonalData: true,
  });
}

function blockOfType<T extends ContentBlockOf['type']>(blocks: ContentBlockOf[], type: T) {
  return blocks.find((block): block is Extract<ContentBlockOf, { type: T }> => block.type === type);
}

const BatchResult = z.object({
  id: z.number(),
  result: z.object({
    isError: z.boolean().nullish(),
    structuredContent: z.record(z.string(), z.unknown()).nullish(),
  }),
});

type BatchResult = z.infer<typeof BatchResult>;

function batchReader(response: Response): (enough: (found: BatchResult[]) => boolean) => Promise<BatchResult[]> {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const results = () =>
    text
      .split('\n')
      .slice(0, -1)
      .filter((line) => line.startsWith('data:') && line.slice('data:'.length).trim() !== '')
      .map((line) => BatchResult.parse(JSON.parse(line.slice('data:'.length))));
  return async (enough) => {
    while (!enough(results())) {
      const read = await reader?.read();
      if (read === undefined || read.done) break;
      text += decoder.decode(read.value, { stream: true });
    }
    return results();
  };
}

const busy = (results: BatchResult[]) =>
  results.filter((entry) => entry.result.structuredContent?.error === 'attachments_busy');

function stalledStream(signal: AbortSignal | undefined, onStopped: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener(
        'abort',
        () => {
          onStopped();
          controller.error(signal.reason);
        },
        { once: true },
      );
    },
    cancel: onStopped,
  });
}

describe('attachment MCP tools over the real endpoint', () => {
  test.concurrent('add, list, get and remove an image round trip in both protocol eras', async () => {
    await withAttachmentApp(async (app) => {
      for (const era of ERAS) {
        const added = await app.call(
          app.memberToken,
          'add_attachment',
          {
            key: app.ticketKey,
            fileName: `shot-${era}.png`,
            contentBase64: toBase64(PNG_1X1),
            confirmNoPersonalData: true,
          },
          era,
        );
        expect(added.isError).toBe(false);
        const { attachment } = Added.parse(added.structured);
        expect(attachment).toMatchObject({
          fileName: `shot-${era}.png`,
          contentType: 'image/png',
          sizeBytes: PNG_1X1.byteLength,
          uploadedBy: { userId: app.memberId, handle: 'bob' },
        });
        expect(JSON.stringify(added.structured)).not.toContain(toBase64(PNG_1X1));
        expect(app.store.objects.get(`tickets/${await ticketId(app)}/${attachment.id}`)?.bytes).toEqual(PNG_1X1);

        const fetched = await app.call(
          app.adminToken,
          'get_attachment',
          { key: app.ticketKey, attachmentId: attachment.id },
          era,
        );
        expect(fetched.isError).toBe(false);
        expect(fetched.blocks.map((block) => block.type)).toEqual(['text', 'image']);
        const image = blockOfType(fetched.blocks, 'image');
        expect(image?.mimeType).toBe('image/png');
        expect(Buffer.from(image?.data ?? '', 'base64')).toEqual(Buffer.from(PNG_1X1));
        expect(fetched.structured).toEqual(fetched.meta);
        expect(fetched.meta).toMatchObject({
          key: app.ticketKey,
          uri: `desk://tickets/${app.ticketKey}/attachments/${attachment.id}`,
          attachment: { id: attachment.id, contentType: 'image/png' },
        });
        expect(JSON.stringify(fetched.structured)).not.toContain(image?.data ?? 'no-data');
        expect(fetched.text).not.toContain(image?.data ?? 'no-data');
      }

      const listed = await app.call(app.adminToken, 'list_attachments', { key: app.ticketKey });
      expect(z.object({ attachments: z.array(AttachmentMeta) }).parse(listed.structured).attachments).toHaveLength(2);
      expect(listed.structured).toMatchObject({ key: app.ticketKey, limits: { maxBytes: 1_048_576, perTicket: 5 } });

      const first = z.object({ attachments: z.array(AttachmentMeta) }).parse(listed.structured).attachments[0];
      const removed = await app.call(app.adminToken, 'remove_attachment', {
        key: app.ticketKey,
        attachmentId: first?.id,
      });
      expect(removed.structured).toEqual({
        key: app.ticketKey,
        removed: { id: first?.id, contentType: 'image/png', sizeBytes: PNG_1X1.byteLength },
      });
      const after = await app.call(app.adminToken, 'list_attachments', { key: app.ticketKey });
      expect(z.object({ attachments: z.array(AttachmentMeta) }).parse(after.structured).attachments).toHaveLength(1);
      const gone = await app.call(app.adminToken, 'get_attachment', { key: app.ticketKey, attachmentId: first?.id });
      expect(gone.structured).toEqual({ error: 'attachment_not_found' });
    });
  });

  test.concurrent('a pdf comes back as an embedded resource with its uri, type and bytes', async () => {
    await withAttachmentApp(async (app) => {
      const added = await app.call(app.memberToken, 'add_attachment', {
        key: app.ticketKey,
        fileName: 'report.pdf',
        contentBase64: toBase64(PDF_MINIMAL),
        confirmNoPersonalData: true,
      });
      const { attachment } = Added.parse(added.structured);
      const fetched = await app.call(app.memberToken, 'get_attachment', {
        key: app.ticketKey,
        attachmentId: attachment.id,
      });
      expect(fetched.blocks.map((block) => block.type)).toEqual(['text', 'resource']);
      const resource = blockOfType(fetched.blocks, 'resource')?.resource;
      expect(resource?.uri).toBe(`desk://tickets/${app.ticketKey}/attachments/${attachment.id}`);
      expect(resource?.mimeType).toBe('application/pdf');
      expect(Buffer.from(resource?.blob ?? '', 'base64')).toEqual(Buffer.from(PDF_MINIMAL));
      expect(JSON.stringify(fetched.structured)).not.toContain(resource?.blob ?? 'no-blob');
    });
  });

  test.concurrent('a markdown file comes back as an embedded text resource with its uri and type', async () => {
    await withAttachmentApp(async (app) => {
      const added = await app.call(app.memberToken, 'add_attachment', {
        key: app.ticketKey,
        fileName: 'notes.md',
        contentBase64: toBase64(MARKDOWN_DOCUMENT),
        confirmNoPersonalData: true,
      });
      const { attachment } = Added.parse(added.structured);
      expect(attachment.contentType).toBe('text/markdown');
      const fetched = await app.call(app.memberToken, 'get_attachment', {
        key: app.ticketKey,
        attachmentId: attachment.id,
      });
      expect(fetched.blocks.map((block) => block.type)).toEqual(['text', 'resource']);
      const resource = blockOfType(fetched.blocks, 'resource')?.resource;
      expect(resource?.uri).toBe(`desk://tickets/${app.ticketKey}/attachments/${attachment.id}`);
      expect(resource?.mimeType).toBe('text/markdown');
      expect(resource?.text).toBe(new TextDecoder().decode(MARKDOWN_DOCUMENT));
      expect(resource?.blob).toBeUndefined();
    });
  });

  test.concurrent('a text file up to 256 KiB comes back inline and a larger one as its metadata only', async () => {
    await withAttachmentApp(
      async (app) => {
        const fetch = async (fileName: string, sizeBytes: number) => {
          const added = await app.call(app.memberToken, 'add_attachment', {
            key: app.ticketKey,
            fileName,
            contentBase64: toBase64(new TextEncoder().encode('a'.repeat(sizeBytes))),
            confirmNoPersonalData: true,
          });
          const { attachment } = Added.parse(added.structured);
          return app.call(app.memberToken, 'get_attachment', { key: app.ticketKey, attachmentId: attachment.id });
        };

        const atCap = await fetch('at-cap.md', MAX_INLINE_TEXT_BYTES);
        const overCap = await fetch('over-cap.md', MAX_INLINE_TEXT_BYTES + 1);

        expect(atCap.blocks.map((block) => block.type)).toEqual(['text', 'resource']);
        expect(blockOfType(atCap.blocks, 'resource')?.resource?.text).toHaveLength(MAX_INLINE_TEXT_BYTES);
        expect(overCap.isError).toBe(false);
        expect(overCap.blocks.map((block) => block.type)).toEqual(['text']);
        expect(overCap.structured).toMatchObject({
          attachment: { fileName: 'over-cap.md', sizeBytes: MAX_INLINE_TEXT_BYTES + 1 },
          inline: false,
          maxInlineBytes: MAX_INLINE_TEXT_BYTES,
        });
      },
      { maxBytes: LARGE_MAX_BYTES },
    );
  });

  test.concurrent(
    'an A2UI prototype comes back the way the A2UI MCP binding carries one, and a broken one says why',
    async () => {
      await withAttachmentApp(async (app) => {
        const added = await app.call(app.memberToken, 'add_attachment', {
          key: app.ticketKey,
          fileName: 'checkout.a2ui.json',
          contentBase64: toBase64(A2UI_PROTOTYPE),
          confirmNoPersonalData: true,
        });
        const { attachment } = Added.parse(added.structured);
        expect(attachment).toMatchObject({ fileName: 'checkout.a2ui.json', contentType: 'application/a2ui+json' });
        const fetched = await app.call(app.memberToken, 'get_attachment', {
          key: app.ticketKey,
          attachmentId: attachment.id,
        });
        const resource = blockOfType(fetched.blocks, 'resource')?.resource;
        expect(resource?.mimeType).toBe('application/a2ui+json');
        expect(JSON.parse(resource?.text ?? 'null')).toEqual(A2UI_MESSAGES);

        const broken = await app.call(app.memberToken, 'add_attachment', {
          key: app.ticketKey,
          fileName: 'broken.a2ui.json',
          contentBase64: toBase64(new TextEncoder().encode('[{"version":"0.8","createSurface":{"surfaceId":"s"}}]')),
          confirmNoPersonalData: true,
        });
        expect(broken.structured).toEqual({
          error: 'attachment_malformed',
          problems: [{ index: 0, reason: 'version' }],
        });
      });
    },
  );

  test.concurrent('the ticket history records who added and removed it, and get_ticket counts it', async () => {
    await withAttachmentApp(async (app) => {
      const { attachment } = Added.parse((await addPng(app, 'internal-name.png')).structured);
      const counted = await app.call(app.memberToken, 'get_ticket', { key: app.ticketKey, compact: true });
      expect(counted.meta).toMatchObject({ attachmentCount: 1 });
      await app.call(app.adminToken, 'remove_attachment', { key: app.ticketKey, attachmentId: attachment.id });
      const recounted = await app.call(app.memberToken, 'get_ticket', { key: app.ticketKey, compact: true });
      expect(recounted.meta).toMatchObject({ attachmentCount: 0 });

      const history = await getTicketHistory(app.ticketDeps, app.ticketKey, { limit: 100, offset: 0 });
      const entries = (history ?? []).filter((entry) => entry.field.startsWith('attachment_'));
      expect(entries.map((entry) => [entry.field, entry.actor.userId, entry.via])).toEqual([
        ['attachment_added', app.memberId, 'mcp'],
        ['attachment_removed', app.adminId, 'mcp'],
      ]);
      expect(JSON.stringify(entries)).not.toContain('internal-name');
    });
  });

  test.concurrent('a list of nothing and a ticket that has none are plain, not errors', async () => {
    await withAttachmentApp(async (app) => {
      const empty = await app.call(app.memberToken, 'list_attachments', { key: app.ticketKey });
      expect(empty.isError).toBe(false);
      expect(empty.structured).toMatchObject({ attachments: [] });
    });
  });

  describe('refusals carry fixed codes', () => {
    const reference = (app: AttachmentApp, attachmentId: string) => ({ key: app.ticketKey, attachmentId });

    test.concurrent.each<[string, (app: AttachmentApp) => Record<string, unknown>, string, Record<string, unknown>]>([
      [
        'the acknowledgement is false',
        (app) => ({
          key: app.ticketKey,
          fileName: 'a.png',
          contentBase64: toBase64(PNG_1X1),
          confirmNoPersonalData: false,
        }),
        'confirmation_required',
        {},
      ],
      [
        'the content is not base64',
        (app) => ({ key: app.ticketKey, fileName: 'a.png', contentBase64: 'not base64!', confirmNoPersonalData: true }),
        'invalid_base64',
        {},
      ],
      [
        'the content is an svg',
        (app) => ({
          key: app.ticketKey,
          fileName: 'a.svg',
          contentBase64: toBase64(SVG_DOCUMENT),
          confirmNoPersonalData: true,
        }),
        'attachment_type_refused',
        {
          accepted: [
            'image/png',
            'image/jpeg',
            'image/gif',
            'image/webp',
            'application/pdf',
            'text/markdown',
            'text/html',
            'application/a2ui+json',
          ],
        },
      ],
      [
        'the content is html named like an image',
        (app) => ({
          key: app.ticketKey,
          fileName: 'a.png',
          contentBase64: toBase64(HTML_DOCUMENT),
          confirmNoPersonalData: true,
        }),
        'attachment_type_refused',
        {
          accepted: [
            'image/png',
            'image/jpeg',
            'image/gif',
            'image/webp',
            'application/pdf',
            'text/markdown',
            'text/html',
            'application/a2ui+json',
          ],
        },
      ],
      [
        'a gif is named like a pdf',
        (app) => ({
          key: app.ticketKey,
          fileName: 'a.pdf',
          contentBase64: toBase64(GIF_1X1),
          confirmNoPersonalData: true,
        }),
        'attachment_type_mismatch',
        {},
      ],
      [
        'the content is empty',
        (app) => ({ key: app.ticketKey, fileName: 'a.png', contentBase64: '', confirmNoPersonalData: true }),
        'attachment_empty',
        {},
      ],
      [
        'the ticket does not exist',
        () => ({
          key: 'DESK-999999',
          fileName: 'a.png',
          contentBase64: toBase64(PNG_1X1),
          confirmNoPersonalData: true,
        }),
        'ticket_not_found',
        {},
      ],
    ])('add_attachment answers %s', async (_name, args, code, details) => {
      await withAttachmentApp(async (app) => {
        const refused = await app.call(app.memberToken, 'add_attachment', args(app));
        expect(refused.isError).toBe(true);
        expect(refused.structured).toEqual({ error: code, ...details });
        expect(app.store.calls).toEqual([]);
      });
    });

    test.concurrent('an attachment of another ticket or an unknown id is not found, never revealed', async () => {
      await withAttachmentApp(async (app) => {
        const other = await app.newTicket('another ticket');
        const { attachment } = Added.parse((await addPng(app)).structured);
        for (const tool of ['get_attachment', 'remove_attachment']) {
          const crossed = await app.call(app.memberToken, tool, { key: other, attachmentId: attachment.id });
          expect(crossed.structured).toEqual({ error: 'attachment_not_found' });
          const unknown = await app.call(app.memberToken, tool, reference(app, 'att-does-not-exist'));
          expect(unknown.structured).toEqual({ error: 'attachment_not_found' });
        }
        const missing = await app.call(app.memberToken, 'list_attachments', { key: 'DESK-999999' });
        expect(missing.structured).toEqual({ error: 'ticket_not_found' });
        const stillThere = await app.call(app.memberToken, 'list_attachments', { key: app.ticketKey });
        expect(
          z.object({ attachments: z.array(AttachmentMeta) }).parse(stillThere.structured).attachments,
        ).toHaveLength(1);
      });
    });

    test.concurrent('the per ticket cap and the lost object are reported with their codes', async () => {
      await withAttachmentApp(
        async (app) => {
          const first = Added.parse((await addPng(app, 'one.png')).structured).attachment;
          await addPng(app, 'two.png');
          const capped = await addPng(app, 'three.png');
          expect(capped.structured).toEqual({ error: 'attachment_limit_reached', perTicket: 2 });

          app.store.objects.clear();
          const lost = await app.call(app.memberToken, 'get_attachment', reference(app, first.id));
          expect(lost.structured).toEqual({ error: 'attachment_missing' });

          app.store.failures.open.push(new Error('connect ECONNREFUSED minio:9000 secret-host'));
          const down = await app.call(app.memberToken, 'get_attachment', reference(app, first.id));
          expect(down.structured).toEqual({ error: 'attachment_storage_unavailable' });
        },
        { perTicket: 2 },
      );
    });
  });

  describe('an object that is not the size of its row', () => {
    test.concurrent(
      'get_attachment answers attachment_integrity, not attachment_missing, for a shorter object',
      async () => {
        await withAttachmentApp(async (app) => {
          const { attachment } = Added.parse((await addPng(app)).structured);
          const [key] = [...app.store.objects.keys()];
          app.store.objects.set(key ?? '', {
            bytes: PNG_1X1.slice(0, PNG_1X1.byteLength - 1),
            contentType: 'image/png',
          });

          const fetched = await app.call(app.memberToken, 'get_attachment', {
            key: app.ticketKey,
            attachmentId: attachment.id,
          });

          expect(fetched.isError).toBe(true);
          expect(fetched.structured).toEqual({ error: 'attachment_integrity' });
          expect(fetched.blocks.map((block) => block.type)).toEqual(['text']);
        });
      },
    );

    test.concurrent('a stream that ends before the size it announced is the same integrity answer', async () => {
      await withAttachmentApp(
        async (app) => {
          const { attachment } = Added.parse((await addPng(app)).structured);

          const fetched = await app.call(app.memberToken, 'get_attachment', {
            key: app.ticketKey,
            attachmentId: attachment.id,
          });

          expect(fetched.structured).toEqual({ error: 'attachment_integrity' });
        },
        {
          wrapStore: (store) => ({
            put: (key, bytes, contentType) => store.put(key, bytes, contentType),
            delete: (key) => store.delete(key),
            async open(key) {
              const opened = await store.open(key);
              if (opened === null) return null;
              const reader = opened.stream.getReader();
              const first = await reader.read();
              await reader.cancel();
              const half = first.value?.slice(0, 10) ?? new Uint8Array(0);
              return {
                size: opened.size,
                stream: new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(half);
                    controller.close();
                  },
                }),
              };
            },
          }),
        },
      );
    });
  });

  describe('size limits through the real endpoint', () => {
    test.concurrent('exactly the limit is stored, one byte more is payload_too_large', async () => {
      await withAttachmentApp(
        async (app) => {
          const exact = sizedPng(MAX_BYTES);
          const stored = await app.call(app.memberToken, 'add_attachment', {
            key: app.ticketKey,
            fileName: 'exact.png',
            contentBase64: toBase64(exact),
            confirmNoPersonalData: true,
          });
          expect(stored.isError).toBe(false);
          expect(Added.parse(stored.structured).attachment.sizeBytes).toBe(MAX_BYTES);

          const over = await app.call(app.memberToken, 'add_attachment', {
            key: app.ticketKey,
            fileName: 'over.png',
            contentBase64: toBase64(sizedPng(MAX_BYTES + 1)),
            confirmNoPersonalData: true,
          });
          expect(over.structured).toEqual({ error: 'payload_too_large', maxBytes: MAX_BYTES });
          const overPdf = await app.call(app.memberToken, 'add_attachment', {
            key: app.ticketKey,
            fileName: 'over.pdf',
            contentBase64: toBase64(sizedPdf(MAX_BYTES + 1)),
            confirmNoPersonalData: true,
          });
          expect(overPdf.structured).toEqual({ error: 'payload_too_large', maxBytes: MAX_BYTES });
          expect(app.store.calls.filter((entry) => entry.startsWith('put '))).toHaveLength(1);
        },
        { maxBytes: MAX_BYTES },
      );
    });

    test.concurrent(
      'a limit above the 4 MiB request default still fits, a body beyond its base64 size is a 413',
      async () => {
        await withAttachmentApp(
          async (app) => {
            const stored = await app.call(app.memberToken, 'add_attachment', {
              key: app.ticketKey,
              fileName: 'big.png',
              contentBase64: toBase64(sizedPng(LARGE_MAX_BYTES)),
              confirmNoPersonalData: true,
            });
            expect(stored.isError).toBe(false);
            expect(Added.parse(stored.structured).attachment.sizeBytes).toBe(LARGE_MAX_BYTES);

            const body = JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'add_attachment',
                arguments: { key: app.ticketKey, fileName: 'huge.png', contentBase64: 'A'.repeat(LARGE_MAX_BYTES * 2) },
              },
            });
            const response = await app.raw({ bearer: app.memberToken, body });
            expect(response.status).toBe(413);
            expect(app.store.calls.filter((entry) => entry.startsWith('put '))).toHaveLength(1);
            expect(JSON.stringify(app.logs)).not.toContain('huge.png');
          },
          { maxBytes: LARGE_MAX_BYTES },
        );
      },
    );
  });

  describe('storage switched off', () => {
    test.concurrent(
      'every attachment tool answers attachments_disabled and the ticket tools keep working',
      async () => {
        await withAttachmentApp(
          async (app) => {
            for (const [tool, args] of [
              [
                'add_attachment',
                {
                  key: app.ticketKey,
                  fileName: 'a.png',
                  contentBase64: toBase64(PNG_1X1),
                  confirmNoPersonalData: true,
                },
              ],
              ['list_attachments', { key: app.ticketKey }],
              ['get_attachment', { key: app.ticketKey, attachmentId: 'att-1' }],
              ['remove_attachment', { key: app.ticketKey, attachmentId: 'att-1' }],
            ] as const) {
              const outcome = await app.call(app.memberToken, tool, args);
              expect(outcome.isError).toBe(true);
              expect(outcome.structured).toEqual({ error: 'attachments_disabled' });
            }
            const ticket = await app.call(app.memberToken, 'get_ticket', { key: app.ticketKey, compact: true });
            expect(ticket.isError).toBe(false);
            expect(ticket.meta).toMatchObject({ attachmentCount: 0 });
          },
          { storage: 'off' },
        );
      },
    );

    test.concurrent.each<[string, Record<string, unknown>]>([
      ['an unconfirmed acknowledgement', { confirmNoPersonalData: false }],
      ['text that is not base64', { contentBase64: 'not base64!' }],
      ['a hostile run of padding', { contentBase64: `${'='.repeat(3_999)}A` }],
      ['content too large for any limit', { contentBase64: 'A'.repeat(40_000) }],
    ])('add_attachment answers attachments_disabled first, whatever the arguments: %s', async (_name, override) => {
      await withAttachmentApp(
        async (app) => {
          for (const era of ERAS) {
            const outcome = await app.call(
              app.memberToken,
              'add_attachment',
              {
                key: app.ticketKey,
                fileName: 'a.png',
                contentBase64: toBase64(PNG_1X1),
                confirmNoPersonalData: true,
                ...override,
              },
              era,
            );
            expect(outcome.isError).toBe(true);
            expect(outcome.structured).toEqual({ error: 'attachments_disabled' });
          }
          expect(app.store.calls).toEqual([]);
        },
        { storage: 'off' },
      );
    });
  });

  describe('the buffer gate', () => {
    test.concurrent(
      'a second upload while the only slot is busy is attachments_busy, then the slot frees',
      async () => {
        const release: { open: () => void } = { open: () => undefined };
        const gateOpen = new Promise<void>((resolve) => {
          release.open = resolve;
        });
        const started: { put: () => void } = { put: () => undefined };
        const putStarted = new Promise<void>((resolve) => {
          started.put = resolve;
        });
        await withAttachmentApp(
          async (app) => {
            const first = addPng(app, 'first.png');
            await putStarted;
            const refused = await addPng(app, 'second.png');
            expect(refused.isError).toBe(true);
            expect(refused.structured).toEqual({ error: 'attachments_busy' });
            const listed = await app.call(app.memberToken, 'list_attachments', { key: app.ticketKey });
            expect(listed.isError).toBe(false);
            release.open();
            expect((await first).isError).toBe(false);
            const later = await addPng(app, 'third.png');
            expect(later.isError).toBe(false);
          },
          {
            bufferSlots: 1,
            wrapStore: (store) => ({
              open: (key) => store.open(key),
              delete: (key) => store.delete(key),
              async put(key, bytes, contentType) {
                started.put();
                await gateOpen;
                await store.put(key, bytes, contentType);
              },
            }),
          },
        );
      },
    );
  });

  describe('request bodies are bounded before the SDK reads them', () => {
    const BULKY = sizedPng(100_000);
    const GARBAGE = 'x'.repeat(100_000);
    const modernHeaders = {
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'list_attachments',
    };

    test.concurrent.each<Era>(ERAS)(
      'in the %s protocol, bulky bodies beyond the slots are turned away before parsing',
      async (era) => {
        const release: { open: () => void } = { open: () => undefined };
        const gateOpen = new Promise<void>((resolve) => {
          release.open = resolve;
        });
        const inFlight: { puts: number; reached: () => void } = { puts: 0, reached: () => undefined };
        const bothInFlight = new Promise<void>((resolve) => {
          inFlight.reached = resolve;
        });
        await withAttachmentApp(
          async (app) => {
            const upload = (name: string) =>
              app.call(
                app.memberToken,
                'add_attachment',
                { key: app.ticketKey, fileName: name, contentBase64: toBase64(BULKY), confirmNoPersonalData: true },
                era,
              );
            const first = upload('first.png');
            const second = upload('second.png');
            await bothInFlight;
            const putsBefore = app.store.calls.filter((entry) => entry.startsWith('put ')).length;

            const turnedAway = await app.raw({
              bearer: app.memberToken,
              body: GARBAGE,
              headers: era === 'modern' ? modernHeaders : {},
            });
            expect(turnedAway.status).toBe(503);
            expect(turnedAway.headers.get('retry-after')).toBe('2');
            expect(await turnedAway.json()).toMatchObject({ error: { message: 'attachments_busy' } });
            const declared = await app.raw({
              bearer: app.memberToken,
              body: GARBAGE,
              headers: { ...(era === 'modern' ? modernHeaders : {}), 'content-length': String(GARBAGE.length) },
            });
            expect(declared.status).toBe(503);

            const small = await app.call(app.memberToken, 'list_attachments', { key: app.ticketKey }, era);
            expect(small.isError).toBe(false);
            expect(app.store.calls.filter((entry) => entry.startsWith('put ')).length).toBe(putsBefore);

            release.open();
            expect([(await first).isError, (await second).isError]).toEqual([false, false]);
            const parsed = await app.raw({
              bearer: app.memberToken,
              body: GARBAGE,
              headers: era === 'modern' ? modernHeaders : {},
            });
            expect(parsed.status).toBe(400);
          },
          {
            bufferSlots: 2,
            maxBytes: 262_144,
            wrapStore: (store) => ({
              open: (key) => store.open(key),
              delete: (key) => store.delete(key),
              async put(key, bytes, contentType) {
                inFlight.puts += 1;
                if (inFlight.puts === 2) inFlight.reached();
                await gateOpen;
                await store.put(key, bytes, contentType);
              },
            }),
          },
        );
      },
    );

    test.concurrent('one batch request takes a further slot for every further file it stores at once', async () => {
      const release: { open: () => void } = { open: () => undefined };
      const gateOpen = new Promise<void>((resolve) => {
        release.open = resolve;
      });
      const started: { first: () => void; second: () => void } = {
        first: () => undefined,
        second: () => undefined,
      };
      const firstPut = new Promise<void>((resolve) => {
        started.first = resolve;
      });
      const secondPut = new Promise<void>((resolve) => {
        started.second = resolve;
      });
      const puts = { active: 0, peak: 0 };
      await withAttachmentApp(
        async (app) => {
          const uploadArguments = (fileName: string) => ({
            key: app.ticketKey,
            fileName,
            contentBase64: toBase64(BULKY),
            confirmNoPersonalData: true,
          });
          const upload = (fileName: string) =>
            app.call(app.memberToken, 'add_attachment', uploadArguments(fileName), 'legacy');
          const competing = upload('competing.png');
          await firstPut;

          const batch = await app.raw({
            bearer: app.memberToken,
            body: JSON.stringify(
              [1, 2, 3].map(
                (id) => toolCallMessage('legacy', id, 'add_attachment', uploadArguments(`batch-${id}.png`)).message,
              ),
            ),
          });
          expect(batch.headers.get('content-type')).toContain('text/event-stream');
          const read = batchReader(batch);
          await read((found) => busy(found).length === 2);
          await secondPut;
          release.open();
          const results = await read((found) => found.length === 3);
          await read(() => false);

          expect(puts.peak).toBe(2);
          expect(busy(results)).toHaveLength(2);
          expect(results.filter((entry) => entry.result.isError !== true)).toHaveLength(1);
          expect((await competing).isError).toBe(false);
          const after = await Promise.all([upload('after-1.png'), upload('after-2.png')]);
          expect(after.map((entry) => entry.isError)).toEqual([false, false]);
        },
        {
          bufferSlots: 2,
          maxBytes: 262_144,
          wrapStore: (store) => ({
            open: (key) => store.open(key),
            delete: (key) => store.delete(key),
            async put(key, bytes, contentType) {
              puts.active += 1;
              puts.peak = Math.max(puts.peak, puts.active);
              started.first();
              if (puts.active === 2) started.second();
              if (puts.active > 2) release.open();
              await gateOpen;
              try {
                await store.put(key, bytes, contentType);
              } finally {
                puts.active -= 1;
              }
            },
          }),
        },
      );
    });

    test.concurrent('a bulky upload does not need a second slot for its own tool call', async () => {
      await withAttachmentApp(
        async (app) => {
          const stored = await app.call(app.memberToken, 'add_attachment', {
            key: app.ticketKey,
            fileName: 'bulky.png',
            contentBase64: toBase64(BULKY),
            confirmNoPersonalData: true,
          });
          expect(stored.isError).toBe(false);
        },
        { bufferSlots: 1, maxBytes: 262_144 },
      );
    });

    test.concurrent('without storage no request is held back, whatever its size', async () => {
      await withAttachmentApp(
        async (app) => {
          const parsed = await app.raw({ bearer: app.memberToken, body: GARBAGE });
          expect(parsed.status).toBe(400);
        },
        { storage: 'off', bufferSlots: 1 },
      );
    });
  });

  describe('a download that fails or is abandoned', () => {
    test.concurrent.each<[Era, 'request' | 'response body']>([
      ['modern', 'request'],
      ['legacy', 'request'],
      ['legacy', 'response body'],
    ])(
      'in the %s protocol, a client that gives up on the %s stops the store read and frees the slot',
      async (era, givesUpOn) => {
        const store = { stall: true, stopped: 0 };
        const countStop = () => {
          store.stopped += 1;
        };
        const opened: { signal: () => void } = { signal: () => undefined };
        const readStarted = new Promise<void>((resolve) => {
          opened.signal = resolve;
        });
        await withAttachmentApp(
          async (app) => {
            const { attachment } = Added.parse((await addPng(app)).structured);
            const reference = { key: app.ticketKey, attachmentId: attachment.id };
            const { headers, message } = toolCallMessage(era, 41, 'get_attachment', reference);
            const client = new AbortController();
            const pending = app
              .raw({ bearer: app.memberToken, headers, body: JSON.stringify(message), signal: client.signal })
              .catch(() => null);
            await readStarted;
            const refused = await app.call(app.memberToken, 'get_attachment', reference);
            expect(refused.structured).toEqual({ error: 'attachments_busy' });

            if (givesUpOn === 'request') client.abort();
            else await (await pending)?.body?.cancel();

            await vi.waitFor(() => expect(store.stopped).toBeGreaterThan(0));
            store.stall = false;
            await vi.waitFor(async () => {
              const again = await app.call(app.memberToken, 'get_attachment', reference);
              expect(again.isError).toBe(false);
            });
            await pending;
          },
          {
            bufferSlots: 1,
            wrapStore: (fake) => ({
              put: (key, bytes, contentType) => fake.put(key, bytes, contentType),
              delete: (key) => fake.delete(key),
              async open(key, options) {
                const object = await fake.open(key);
                if (object === null || !store.stall) return object;
                opened.signal();
                return { size: object.size, stream: stalledStream(options?.signal, countStop) };
              },
            }),
          },
        );
      },
    );

    test.concurrent('a store read that breaks off is attachment_storage_unavailable and frees the slot', async () => {
      const store = { broken: true };
      await withAttachmentApp(
        async (app) => {
          const { attachment } = Added.parse((await addPng(app)).structured);
          const reference = { key: app.ticketKey, attachmentId: attachment.id };

          const failed = await app.call(app.memberToken, 'get_attachment', reference);
          expect(failed.structured).toEqual({ error: 'attachment_storage_unavailable' });
          expect(failed.blocks.map((block) => block.type)).toEqual(['text']);

          store.broken = false;
          expect((await app.call(app.memberToken, 'get_attachment', reference)).isError).toBe(false);
        },
        {
          bufferSlots: 1,
          wrapStore: (fake) => ({
            put: (key, bytes, contentType) => fake.put(key, bytes, contentType),
            delete: (key) => fake.delete(key),
            async open(key) {
              const object = await fake.open(key);
              if (object === null || !store.broken) return object;
              return {
                size: object.size,
                stream: new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.error(new Error('connection reset'));
                  },
                }),
              };
            },
          }),
        },
      );
    });
  });

  describe('nothing about the file reaches a log line or the model-facing error text', () => {
    const SENTINEL_NAME = 'SENTINEL-patient-chart-4711.png';
    const READABLE_NAME = 'Patient-Chart-Mueller-Report.png';
    const SENTINEL_BYTES = Buffer.from('SENTINEL-bytes-0815').toString('base64');

    test.concurrent('malformed input and storage failures leave only fixed codes behind', async () => {
      await withAttachmentApp(async (app) => {
        const garbage = await app.call(app.memberToken, 'add_attachment', {
          key: app.ticketKey,
          fileName: SENTINEL_NAME,
          contentBase64: SENTINEL_BYTES,
          confirmNoPersonalData: true,
        });
        expect(garbage.structured).toEqual({ error: 'attachment_type_refused', accepted: expect.anything() });

        app.store.failures.put.push({
          error: new Error(`s3 refused ${SENTINEL_NAME} ${SENTINEL_BYTES}`),
          stored: false,
        });
        const down = await app.call(app.memberToken, 'add_attachment', {
          key: app.ticketKey,
          fileName: SENTINEL_NAME,
          contentBase64: toBase64(PNG_1X1),
          confirmNoPersonalData: true,
        });
        expect(down.structured).toEqual({ error: 'attachment_storage_unavailable' });

        const bad = await app.call(app.memberToken, 'add_attachment', {
          key: app.ticketKey,
          fileName: SENTINEL_NAME,
          contentBase64: `${SENTINEL_BYTES}!`,
          confirmNoPersonalData: true,
        });
        expect(bad.structured).toEqual({ error: 'invalid_base64' });

        const everything = JSON.stringify([app.logs, garbage.text, down.text, bad.text]);
        expect(everything).not.toContain('SENTINEL');
      });
    });

    describe('an unexpected failure inside a tool is logged by type only and answered internal_error', () => {
      const injections = (message: string): Record<'the redaction gate' | 'the database', Injection> => ({
        'the redaction gate': {
          wrapRedact: (redact) => ({
            ...redact,
            forProfile: (profile) => ({
              ...redact.forProfile(profile),
              gate: () => {
                throw new Error(message);
              },
            }),
          }),
        },
        'the database': {
          wrapDb: (db) =>
            new Proxy(db, {
              get(target, property) {
                if (property === 'transaction') {
                  return () => {
                    throw new Error(message);
                  };
                }
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
        },
      });

      test.concurrent.each([
        ['the redaction gate', SENTINEL_NAME],
        ['the database', SENTINEL_NAME],
        ['the redaction gate', READABLE_NAME],
        ['the database', READABLE_NAME],
      ] as const)('%s failing on %s', async (where, name) => {
        const message = `could not handle ${name}`;
        await withAttachmentApp(async (app) => {
          const outcome = await app.call(app.memberToken, 'add_attachment', {
            key: app.ticketKey,
            fileName: name,
            contentBase64: toBase64(PNG_1X1),
            confirmNoPersonalData: true,
          });
          expect(outcome.structured).toEqual({ error: 'internal_error' });
          expect(outcome.isError).toBe(true);
          const failures = app.logs.filter((line) => line.level === 'error');
          expect(failures).toHaveLength(1);
          expect(failures[0]?.attributes).toMatchObject({
            'error.source': 'attachments.boundary',
            code: 'attachment_tool_failed',
            tool: 'add_attachment',
            'exception.type': 'Error',
          });
          const everything = JSON.stringify([app.logs, outcome.blocks, outcome.structured, outcome.text]);
          expect(everything).not.toContain('SENTINEL');
          expect(everything).not.toContain('Mueller');
          expect(everything).not.toContain('could not handle');
        }, injections(message)[where]);
      });
    });
  });

  describe('the tool contract', () => {
    test.concurrent(
      'the four tools are listed with strict schemas, annotations and the exposure statement',
      async () => {
        await withAttachmentApp(async (app) => {
          const listed = z
            .object({
              tools: z.array(
                z.object({
                  name: z.string(),
                  description: z.string(),
                  inputSchema: z.object({
                    additionalProperties: z.literal(false),
                    required: z.array(z.string()).nullish(),
                    properties: z.record(z.string(), z.unknown()),
                  }),
                  annotations: z.record(z.string(), z.unknown()).nullish(),
                }),
              ),
            })
            .parse(await app.rpc(app.memberToken, 'tools/list'));
          const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
          const names = ['add_attachment', 'list_attachments', 'get_attachment', 'remove_attachment'];
          expect(names.map((name) => byName.has(name))).toEqual([true, true, true, true]);
          expect(byName.get('add_attachment')?.inputSchema.required?.sort()).toEqual([
            'contentBase64',
            'fileName',
            'key',
          ]);
          expect(byName.get('get_attachment')?.inputSchema.required?.sort()).toEqual(['attachmentId', 'key']);
          expect(byName.get('get_attachment')?.annotations).toMatchObject({ readOnlyHint: true });
          expect(byName.get('list_attachments')?.annotations).toMatchObject({ readOnlyHint: true });
          expect(byName.get('remove_attachment')?.annotations).toMatchObject({
            readOnlyHint: false,
            destructiveHint: true,
          });
          expect(byName.get('add_attachment')?.annotations).toMatchObject({
            readOnlyHint: false,
            destructiveHint: false,
          });
          expect(byName.get('get_attachment')?.description).toContain(
            'The file is returned to you, the client, and may be forwarded to your model provider; the desk itself never sends it to GitHub, a log or its AI agent.',
          );
          expect(byName.get('add_attachment')?.description).toContain(
            'Set confirmNoPersonalData to true only when the file shows test data or has been redacted',
          );
          expect(byName.get('add_attachment')?.description).toContain(
            'png, jpeg, gif, webp, pdf, markdown (.md), html (.html) or an A2UI prototype (.a2ui.json)',
          );
        });
      },
    );

    test.concurrent('the server instructions name the attachment tools', async () => {
      await withAttachmentApp(async (app) => {
        const initialized = z
          .object({ instructions: z.string() })
          .parse(
            await app.rpc(
              app.memberToken,
              'initialize',
              { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
              'legacy',
            ),
          );
        for (const name of ['add_attachment', 'list_attachments', 'get_attachment', 'remove_attachment']) {
          expect(initialized.instructions).toContain(name);
        }
      });
    });
  });

  describe('the call telemetry of messages larger than 64 KiB', () => {
    const FILE_BYTES = 60_000;
    const ENCODER = new TextEncoder();

    const callEvents = (app: AttachmentApp) =>
      app.logs.filter((line) => line.msg === CALL_EVENT).map((line) => line.attributes);

    async function send(
      app: AttachmentApp,
      era: Era,
      name: string,
      args: Record<string, unknown>,
      bearer = app.memberToken,
    ): Promise<string> {
      const { headers, message } = toolCallMessage(era, 7, name, args);
      const response = await app.raw({ bearer, headers, body: JSON.stringify(message) });
      expect(response.status).toBe(200);
      return response.text();
    }

    test.concurrent(
      'an upload above 64 KiB is logged under its own name and refusal, and the file reaches no log line',
      async () => {
        await withAttachmentApp(async (app) => {
          const data = toBase64(sizedPng(FILE_BYTES));
          expect(data.length).toBeGreaterThan(70_000);

          for (const era of ERAS) {
            const answered = await send(app, era, 'add_attachment', {
              key: app.ticketKey,
              fileName: 'big.png',
              contentBase64: data,
              confirmNoPersonalData: false,
            });
            expect(answered, era).toContain('confirmation_required');
          }

          expect(callEvents(app)).toMatchObject([
            { tool: 'add_attachment', outcome: 'confirmation_required', httpStatus: 200 },
            { tool: 'add_attachment', outcome: 'confirmation_required', httpStatus: 200 },
          ]);
          expect(JSON.stringify(app.logs)).not.toContain(data.slice(4_000, 4_064));
        });
      },
    );

    test.concurrent(
      'a download above 64 KiB is logged as ok with the bytes sent, and the file reaches no log line',
      async () => {
        await withAttachmentApp(async (app) => {
          const data = toBase64(sizedPng(FILE_BYTES));
          const added = await app.call(app.memberToken, 'add_attachment', {
            key: app.ticketKey,
            fileName: 'big.png',
            contentBase64: data,
            confirmNoPersonalData: true,
          });
          const { attachment } = Added.parse(added.structured);

          for (const era of ERAS) {
            const body = await send(app, era, 'get_attachment', { key: app.ticketKey, attachmentId: attachment.id });
            const event = callEvents(app).at(-1);

            expect(ENCODER.encode(body).byteLength, era).toBeGreaterThan(65_536);
            expect(event, era).toMatchObject({
              tool: 'get_attachment',
              outcome: 'ok',
              httpStatus: 200,
              responseBytes: ENCODER.encode(body).byteLength,
            });
          }

          expect(callEvents(app).filter((event) => event?.tool === 'get_attachment')).toHaveLength(2);
          expect(JSON.stringify(app.logs)).not.toContain(data.slice(4_000, 4_064));
        });
      },
    );

    test.concurrent('a large request that is no tool call logs no event', async () => {
      await withAttachmentApp(async (app) => {
        const filler = 'x'.repeat(70_000);
        for (const era of ERAS) {
          const listed = await app.rpc(app.memberToken, 'tools/list', { filler }, era);
          expect(Array.isArray(listed.tools), era).toBe(true);
        }

        expect(callEvents(app)).toEqual([]);
      });
    });
  });
});

async function ticketId(app: AttachmentApp): Promise<string> {
  const [row] = await app.ticketDeps.db
    .select({ ticketId: ticketAttachments.ticketId })
    .from(ticketAttachments)
    .limit(1);
  if (row === undefined) throw new Error('no attachment row yet');
  return row.ticketId;
}
