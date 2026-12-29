import { tickets } from '@desk/database/schemas/tickets.ts';
import { revokeToken, verifyToken } from '@desk/domain/auth.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { getTicketHistory } from '@desk/domain/tickets.ts';
import { type AttachmentApp, type AttachmentAppOptions, withAttachmentApp } from '@tests/fixtures/attachment-app.ts';
import {
  A2UI_PROTOTYPE,
  emptyTableSection,
  GIF_1X1,
  GIF_EMPTY_IMAGE_DATA,
  HTML_DOCUMENT,
  HTML_REPORT,
  MARKDOWN_DOCUMENT,
  PDF_MINIMAL,
  PNG_1X1,
  pdfStreamSection,
  pdfWithSection,
  pdfWithUpdates,
  SVG_DOCUMENT,
  sizedPng,
  toBase64,
  XREF_ENTRIES,
  XREF_STREAM_DICTIONARY,
  xrefTableSection,
} from '@tests/fixtures/attachment-files.ts';
import { insertErrorSource, insertUser, mintTokenFor } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const MAX_BYTES = 262_144;

const AttachmentBody = z.object({
  id: z.string().nonempty(),
  fileName: z.string(),
  contentType: z.string(),
  sizeBytes: z.number(),
  uploadedBy: z.object({ userId: z.string().nonempty(), handle: z.string().nullable() }),
  createdAt: z.string(),
});
const Created = z.object({ attachment: AttachmentBody });
const Listed = z.object({
  attachments: z.array(AttachmentBody),
  limits: z.object({ maxBytes: z.number(), perTicket: z.number() }),
});

type UploadOptions = {
  key?: string;
  bearer?: string;
  fileName?: string;
  type?: string;
  bytes?: Uint8Array;
  confirm?: string | null;
  extra?: [string, string | File][];
  files?: number;
};

function formOf(options: UploadOptions): FormData {
  const form = new FormData();
  for (let index = 0; index < (options.files ?? 1); index += 1) {
    form.append(
      'file',
      new File([options.bytes ?? PNG_1X1], options.fileName ?? 'screenshot.png', { type: options.type ?? '' }),
    );
  }
  if (options.confirm !== null) form.append('confirmNoPersonalData', options.confirm ?? 'true');
  for (const [name, value] of options.extra ?? []) form.append(name, value);
  return form;
}

function upload(app: AttachmentApp, options: UploadOptions = {}): Promise<Response> {
  return app.fetch(`/api/tickets/${options.key ?? app.ticketKey}/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${options.bearer ?? app.memberToken}` },
    body: formOf(options),
  });
}

function get(app: AttachmentApp, path: string, bearer = app.memberToken): Promise<Response> {
  return app.fetch(path, { headers: { authorization: `Bearer ${bearer}` } });
}

async function created(response: Response) {
  expect(response.status).toBe(201);
  return Created.parse(await response.json()).attachment;
}

const withApp = (run: (app: AttachmentApp) => Promise<void>, options?: AttachmentAppOptions) =>
  withAttachmentApp(run, { maxBytes: MAX_BYTES, ...options });

describe('REST attachment routes', () => {
  test.concurrent('the ticket templates say before a ticket exists how big and how many files it takes', async () => {
    await withApp(
      async (app) => {
        const response = await get(app, '/api/ticket-templates');

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ attachments: { maxBytes: MAX_BYTES, perTicket: 3 } });
      },
      { perTicket: 3 },
    );
  });

  test.concurrent('upload, list, download and remove a png with the headers that keep it inert', async () => {
    await withApp(async (app) => {
      const attachment = await created(await upload(app, { fileName: 'screenshot.png', type: 'image/png' }));
      expect(attachment).toMatchObject({
        fileName: 'screenshot.png',
        contentType: 'image/png',
        sizeBytes: PNG_1X1.byteLength,
        uploadedBy: { userId: app.memberId, handle: 'bob' },
      });

      const listed = Listed.parse(await (await get(app, `/api/tickets/${app.ticketKey}/attachments`)).json());
      expect(listed).toEqual({ attachments: [attachment], limits: { maxBytes: MAX_BYTES, perTicket: 5 } });

      const download = await get(app, `/api/tickets/${app.ticketKey}/attachments/${attachment.id}`, app.adminToken);
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(Buffer.from(PNG_1X1));
      expect(Object.fromEntries(download.headers)).toMatchObject({
        'content-type': 'image/png',
        'content-length': String(PNG_1X1.byteLength),
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'private, no-store',
        'cross-origin-resource-policy': 'same-origin',
        'content-disposition': 'inline; filename="screenshot.png"; filename*=UTF-8\'\'screenshot.png',
      });

      const removed = await app.fetch(`/api/tickets/${app.ticketKey}/attachments/${attachment.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${app.adminToken}` },
      });
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({
        removed: { id: attachment.id, contentType: 'image/png', sizeBytes: PNG_1X1.byteLength },
      });
      const gone = await get(app, `/api/tickets/${app.ticketKey}/attachments/${attachment.id}`);
      expect(gone.status).toBe(404);
      expect(await gone.json()).toEqual({ error: 'attachment_not_found' });
      const again = await app.fetch(`/api/tickets/${app.ticketKey}/attachments/${attachment.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${app.adminToken}` },
      });
      expect(again.status).toBe(404);
      expect(app.store.objects.size).toBe(0);
    });
  });

  test.concurrent(
    'a pdf is served as an attachment and a name with spaces, brackets and umlauts is encoded',
    async () => {
      await withApp(async (app) => {
        const attachment = await created(
          await upload(app, { bytes: PDF_MINIMAL, fileName: 'Übersicht (1) final.pdf' }),
        );
        const download = await get(app, `/api/tickets/${app.ticketKey}/attachments/${attachment.id}`);
        expect(download.headers.get('content-type')).toBe('application/pdf');
        expect(download.headers.get('content-disposition')).toBe(
          'attachment; filename="_bersicht (1) final.pdf"; filename*=UTF-8\'\'%C3%9Cbersicht%20%281%29%20final.pdf',
        );
        expect(Buffer.from(await download.arrayBuffer())).toEqual(Buffer.from(PDF_MINIMAL));
      });
    },
  );

  test.concurrent.each<[string, Uint8Array, string, string, string]>([
    ['markdown', MARKDOWN_DOCUMENT, 'notes.md', '', 'text/markdown'],
    ['html', HTML_REPORT, 'report.html', 'text/html', 'text/html'],
    ['A2UI', A2UI_PROTOTYPE, 'checkout.a2ui.json', 'application/json', 'application/a2ui+json'],
  ])(
    'a %s file is stored as text and served as a utf-8 download that stays inert',
    async (_name, bytes, fileName, type, contentType) => {
      await withApp(async (app) => {
        const attachment = await created(await upload(app, { bytes, fileName, type }));
        expect(attachment).toMatchObject({ fileName, contentType, sizeBytes: bytes.byteLength });
        const download = await get(app, `/api/tickets/${app.ticketKey}/attachments/${attachment.id}`);
        expect(Object.fromEntries(download.headers)).toMatchObject({
          'content-type': `${contentType}; charset=utf-8`,
          'content-disposition': `attachment; filename="${fileName}"; filename*=UTF-8''${fileName}`,
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        });
        expect(Buffer.from(await download.arrayBuffer())).toEqual(Buffer.from(bytes));
      });
    },
  );

  test.concurrent('REST and MCP see the same attachments and the history says who used which surface', async () => {
    await withApp(async (app) => {
      const viaRest = await created(await upload(app, { fileName: 'from-rest.png' }));
      const fetched = await app.call(app.adminToken, 'get_attachment', {
        key: app.ticketKey,
        attachmentId: viaRest.id,
      });
      expect(fetched.blocks.map((block) => block.type)).toEqual(['text', 'image']);

      const viaMcp = z.object({ attachment: AttachmentBody }).parse(
        (
          await app.call(app.adminToken, 'add_attachment', {
            key: app.ticketKey,
            fileName: 'from-mcp.pdf',
            contentBase64: toBase64(PDF_MINIMAL),
            confirmNoPersonalData: true,
          })
        ).structured,
      ).attachment;
      const download = await get(app, `/api/tickets/${app.ticketKey}/attachments/${viaMcp.id}`);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(Buffer.from(PDF_MINIMAL));

      await app.call(app.adminToken, 'remove_attachment', { key: app.ticketKey, attachmentId: viaRest.id });
      const deleted = await app.fetch(`/api/tickets/${app.ticketKey}/attachments/${viaMcp.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${app.memberToken}` },
      });
      expect(deleted.status).toBe(200);

      const history = await getTicketHistory(app.ticketDeps, app.ticketKey, { limit: 100, offset: 0 });
      expect(
        (history ?? [])
          .filter((entry) => entry.field.startsWith('attachment_'))
          .map((entry) => [entry.field, entry.actor.userId, entry.via]),
      ).toEqual([
        ['attachment_added', app.memberId, 'api'],
        ['attachment_added', app.adminId, 'mcp'],
        ['attachment_removed', app.adminId, 'mcp'],
        ['attachment_removed', app.memberId, 'api'],
      ]);
    });
  });

  describe('refusals', () => {
    test.concurrent.each<[string, UploadOptions, number, Record<string, unknown>]>([
      ['no acknowledgement', { confirm: null }, 400, { error: 'confirmation_required' }],
      ['an acknowledgement that is not true', { confirm: 'false' }, 400, { error: 'confirmation_required' }],
      ['no file part', { files: 0 }, 400, { error: 'invalid_request' }],
      ['two file parts', { files: 2 }, 400, { error: 'invalid_request' }],
      ['an unknown field', { extra: [['note', 'hello']] }, 400, { error: 'invalid_request' }],
      ['a file sent as a text field', { files: 0, extra: [['file', 'not a file']] }, 400, { error: 'invalid_request' }],
      [
        'an svg',
        { bytes: SVG_DOCUMENT, fileName: 'logo.svg' },
        415,
        {
          error: 'attachment_type_refused',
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
        'html named like an image',
        { bytes: HTML_DOCUMENT, fileName: 'shot.png', type: 'image/png' },
        415,
        {
          error: 'attachment_type_refused',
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
      ['a gif named like a pdf', { bytes: GIF_1X1, fileName: 'shot.pdf' }, 422, { error: 'attachment_type_mismatch' }],
      [
        'an A2UI prototype that updates a surface it never created',
        {
          bytes: new TextEncoder().encode('[{"version":"1.0","deleteSurface":{"surfaceId":"s"}}]'),
          fileName: 'broken.a2ui.json',
        },
        422,
        { error: 'attachment_malformed', problems: [{ index: 0, reason: 'surface_unknown' }] },
      ],
      [
        'a truncated png',
        { bytes: PNG_1X1.slice(0, 20), fileName: 'shot.png' },
        422,
        { error: 'attachment_malformed' },
      ],
      ['an empty file', { bytes: new Uint8Array(0), fileName: 'shot.png' }, 422, { error: 'attachment_empty' }],
      [
        'a gif whose image holds no data',
        { bytes: GIF_EMPTY_IMAGE_DATA, fileName: 'empty.gif' },
        422,
        { error: 'attachment_malformed' },
      ],
      [
        'a pdf whose startxref points at no cross-reference data',
        { bytes: pdfWithSection(pdfStreamSection('<< /Type /Catalog >>', null)), fileName: 'hollow.pdf' },
        422,
        { error: 'attachment_malformed' },
      ],
      [
        'a pdf whose empty last cross-reference table points at no earlier section',
        {
          bytes: pdfWithUpdates(xrefTableSection(XREF_ENTRIES), emptyTableSection('/Prev 0')),
          fileName: 'dangling.pdf',
        },
        422,
        { error: 'attachment_malformed' },
      ],
      [
        'a pdf whose cross-reference stream object is not closed',
        {
          bytes: pdfWithSection(`2 0 obj\n${XREF_STREAM_DICTIONARY}\nstream\nxrefdata\nendstream\n`),
          fileName: 'unclosed.pdf',
        },
        422,
        { error: 'attachment_malformed' },
      ],
      [
        'a file one byte over the limit',
        { bytes: sizedPng(MAX_BYTES + 1) },
        413,
        { error: 'payload_too_large', maxBytes: MAX_BYTES },
      ],
    ])('an upload with %s is refused', async (_name, options, status, body) => {
      await withApp(async (app) => {
        const response = await upload(app, options);
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual(body);
        expect(app.store.calls).toEqual([]);
      });
    });

    test.concurrent('a file at the limit is stored and a body far beyond it is a 413 before it is parsed', async () => {
      await withApp(async (app) => {
        const exact = await created(await upload(app, { bytes: sizedPng(MAX_BYTES), fileName: 'exact.png' }));
        expect(exact.sizeBytes).toBe(MAX_BYTES);

        const huge = await app.fetch(`/api/tickets/${app.ticketKey}/attachments`, {
          method: 'POST',
          headers: { authorization: `Bearer ${app.memberToken}`, 'content-type': 'multipart/form-data; boundary=x' },
          body: new Uint8Array(MAX_BYTES * 2),
        });
        expect(huge.status).toBe(413);
        expect(await huge.json()).toEqual({ error: 'payload_too_large', maxBytes: MAX_BYTES });
        expect(app.store.calls.filter((entry) => entry.startsWith('put '))).toHaveLength(1);
      });
    });

    test.concurrent('a request that is not multipart is an invalid request', async () => {
      await withApp(async (app) => {
        const response = await app.fetch(`/api/tickets/${app.ticketKey}/attachments`, {
          method: 'POST',
          headers: { authorization: `Bearer ${app.memberToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ confirmNoPersonalData: true }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'invalid_request' });
      });
    });

    test.concurrent('an unknown ticket is a 404 on every route', async () => {
      await withApp(async (app) => {
        const missing = '/api/tickets/DESK-999999/attachments';
        const calls = [
          await upload(app, { key: 'DESK-999999' }),
          await get(app, missing),
          await get(app, `${missing}/anything`),
          await app.fetch(`${missing}/anything`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${app.memberToken}` },
          }),
        ];
        expect(calls.map((response) => response.status)).toEqual([404, 404, 404, 404]);
        expect(await Promise.all(calls.map((response) => response.json()))).toEqual(
          calls.map(() => ({ error: 'ticket_not_found' })),
        );
      });
    });

    test.concurrent('a soft-deleted ticket behaves like an unknown one', async () => {
      await withApp(async (app) => {
        const attachment = await created(await upload(app));
        await app.ticketDeps.db.update(tickets).set({ deletedAt: new Date() }).where(eq(tickets.key, app.ticketKey));
        const base = `/api/tickets/${app.ticketKey}/attachments`;
        const calls = [
          await upload(app),
          await get(app, base),
          await get(app, `${base}/${attachment.id}`),
          await app.fetch(`${base}/${attachment.id}`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${app.memberToken}` },
          }),
        ];
        expect(calls.map((response) => response.status)).toEqual([404, 404, 404, 404]);
      });
    });

    test.concurrent('an attachment id of another ticket is not found', async () => {
      await withApp(async (app) => {
        const other = await app.newTicket('another ticket');
        const attachment = await created(await upload(app));
        const response = await get(app, `/api/tickets/${other}/attachments/${attachment.id}`);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'attachment_not_found' });
        const removal = await app.fetch(`/api/tickets/${other}/attachments/${attachment.id}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${app.memberToken}` },
        });
        expect(removal.status).toBe(404);
        expect(app.store.objects.size).toBe(1);
      });
    });

    test.concurrent(
      'the per ticket cap is a 409 and a lost or unreachable object is a 410 or 503 before any bytes',
      async () => {
        await withApp(
          async (app) => {
            const first = await created(await upload(app, { fileName: 'one.png' }));
            await created(await upload(app, { fileName: 'two.png' }));
            const capped = await upload(app, { fileName: 'three.png' });
            expect(capped.status).toBe(409);
            expect(await capped.json()).toEqual({ error: 'attachment_limit_reached', perTicket: 2 });

            const path = `/api/tickets/${app.ticketKey}/attachments/${first.id}`;
            app.store.failures.open.push(new Error('connect ECONNREFUSED minio:9000'));
            const down = await get(app, path);
            expect(down.status).toBe(503);
            expect(await down.json()).toEqual({ error: 'attachment_storage_unavailable' });

            app.store.objects.clear();
            const lost = await get(app, path);
            expect(lost.status).toBe(410);
            expect(await lost.json()).toEqual({ error: 'attachment_missing' });
          },
          { perTicket: 2 },
        );
      },
    );

    test.concurrent(
      'an object of another size than its row is a 500 attachment_integrity, never streamed as a 200',
      async () => {
        await withApp(async (app) => {
          const stored = await created(await upload(app));
          const [key] = [...app.store.objects.keys()];
          app.store.objects.set(key ?? '', { bytes: PNG_1X1.slice(0, PNG_1X1.length - 1), contentType: 'image/png' });

          const response = await get(app, `/api/tickets/${app.ticketKey}/attachments/${stored.id}`);

          expect(response.status).toBe(500);
          expect(await response.json()).toEqual({ error: 'attachment_integrity' });
        });
      },
    );

    test.concurrent('a client that goes away stops the store read behind a streamed download', async () => {
      const signals: (AbortSignal | undefined)[] = [];
      await withApp(
        async (app) => {
          const stored = await created(await upload(app));
          const client = new AbortController();
          const response = await app.fetch(`/api/tickets/${app.ticketKey}/attachments/${stored.id}`, {
            headers: { authorization: `Bearer ${app.memberToken}` },
            signal: client.signal,
          });
          expect(response.status).toBe(200);

          client.abort();

          expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
          await expect(response.arrayBuffer()).rejects.toMatchObject({ name: 'AbortError' });
        },
        {
          wrapStore: (store) => ({
            put: (key, bytes, contentType) => store.put(key, bytes, contentType),
            delete: (key) => store.delete(key),
            async open(key, options) {
              const object = await store.open(key);
              if (object === null) return null;
              signals.push(options?.signal);
              return {
                size: object.size,
                stream: new ReadableStream<Uint8Array>({
                  start(controller) {
                    options?.signal?.addEventListener('abort', () => controller.error(options.signal?.reason));
                  },
                }),
              };
            },
          }),
        },
      );
    });

    test.concurrent('a store that rejects the object is a 503 and leaves no attachment behind', async () => {
      await withApp(async (app) => {
        app.store.failures.put.push({ error: new Error('S3 said no'), stored: false });
        const response = await upload(app);
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'attachment_storage_unavailable' });
        const listed = Listed.parse(await (await get(app, `/api/tickets/${app.ticketKey}/attachments`)).json());
        expect(listed.attachments).toEqual([]);
      });
    });
  });

  describe('access', () => {
    test.concurrent('anonymous, revoked and collector callers cannot touch any attachment route', async () => {
      await withApp(async (app) => {
        const attachment = await created(await upload(app));
        const errorSourceId = await insertErrorSource(app.auth, 'dev');
        const collectorId = await insertUser(app.auth, { login: 'collector-dev', role: 'collector' });
        const collectorToken = await mintTokenFor(app.auth, collectorId, { errorSourceId });
        const revokedToken = await mintTokenFor(app.auth, app.memberId);
        const principal = await verifyToken(app.auth, revokedToken);
        if (principal === null) throw new Error('fresh token did not verify');
        await revokeToken({ ...app.auth, access: SYSTEM_ACCESS }, { tokenId: principal.tokenId, principal });

        const base = `/api/tickets/${app.ticketKey}/attachments`;
        const routes: [string, string][] = [
          ['POST', base],
          ['GET', base],
          ['GET', `${base}/${attachment.id}`],
          ['DELETE', `${base}/${attachment.id}`],
        ];
        const statuses = async (bearer: string | null) =>
          Promise.all(
            routes.map(async ([method, path]) => {
              const response = await app.fetch(path, {
                method,
                headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
                ...(method === 'POST' ? { body: formOf({}) } : {}),
              });
              return response.status;
            }),
          );
        expect(await statuses(null)).toEqual([401, 401, 401, 401]);
        expect(await statuses(revokedToken)).toEqual([401, 401, 401, 401]);
        expect(await statuses(collectorToken)).toEqual([403, 403, 403, 403]);
        expect(app.store.objects.size).toBe(1);
      });
    });
  });

  describe('storage switched off', () => {
    test.concurrent('the ticket templates say before a ticket exists that no file can be added', async () => {
      await withApp(
        async (app) => {
          const response = await get(app, '/api/ticket-templates');

          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ attachments: null });
        },
        { storage: 'off' },
      );
    });

    test.concurrent(
      'an upload answers 503 attachments_disabled before its body is read, bounded or checked',
      async () => {
        await withApp(
          async (app) => {
            const path = `/api/tickets/${app.ticketKey}/attachments`;
            const headers = { authorization: `Bearer ${app.memberToken}` };
            const responses = [
              await app.fetch(path, { method: 'POST', headers, body: 'not a form' }),
              await upload(app, { confirm: null }),
              await upload(app, { confirm: 'false' }),
              await upload(app, { files: 2 }),
              await upload(app, { bytes: sizedPng(MAX_BYTES * 2) }),
            ];

            expect(responses.map((response) => response.status)).toEqual([503, 503, 503, 503, 503]);
            expect(await Promise.all(responses.map((response) => response.json()))).toEqual(
              responses.map(() => ({ error: 'attachments_disabled' })),
            );
          },
          { storage: 'off' },
        );
      },
    );

    test.concurrent('every route answers 503 attachments_disabled and the ticket itself still reads', async () => {
      await withApp(
        async (app) => {
          const base = `/api/tickets/${app.ticketKey}/attachments`;
          const responses = [
            await upload(app),
            await get(app, base),
            await get(app, `${base}/anything`),
            await app.fetch(`${base}/anything`, {
              method: 'DELETE',
              headers: { authorization: `Bearer ${app.memberToken}` },
            }),
          ];
          expect(responses.map((response) => response.status)).toEqual([503, 503, 503, 503]);
          expect(await Promise.all(responses.map((response) => response.json()))).toEqual(
            responses.map(() => ({ error: 'attachments_disabled' })),
          );
          expect((await get(app, `/api/tickets/${app.ticketKey}`)).status).toBe(200);
        },
        { storage: 'off' },
      );
    });
  });

  describe('the buffer gate', () => {
    test.concurrent('a second upload while the only slot is busy is a 503 with Retry-After', async () => {
      const release: { open: () => void } = { open: () => undefined };
      const gateOpen = new Promise<void>((resolve) => {
        release.open = resolve;
      });
      const started: { put: () => void } = { put: () => undefined };
      const putStarted = new Promise<void>((resolve) => {
        started.put = resolve;
      });
      await withApp(
        async (app) => {
          const first = upload(app, { fileName: 'first.png' });
          await putStarted;
          const refused = await upload(app, { fileName: 'second.png' });
          expect(refused.status).toBe(503);
          expect(refused.headers.get('retry-after')).toBe('2');
          expect(await refused.json()).toEqual({ error: 'attachments_busy' });
          release.open();
          expect((await first).status).toBe(201);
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
    });
  });

  describe('nothing about the file reaches a log line', () => {
    const SENTINEL_NAME = 'SENTINEL-patient-chart-4711.png';

    test.concurrent('storage and gate failures leave fixed codes and no file name in the logs', async () => {
      await withApp(
        async (app) => {
          const response = await upload(app, { fileName: SENTINEL_NAME });
          expect(response.status).toBe(500);
          expect(await response.json()).toEqual({ error: 'internal_error' });
          const failures = app.logs.filter((line) => line.level === 'error');
          expect(failures).toHaveLength(1);
          expect(JSON.stringify(app.logs)).not.toContain('SENTINEL');
        },
        {
          wrapRedact: (redact) => ({
            ...redact,
            forProfile: (profile) => ({
              ...redact.forProfile(profile),
              gate: () => {
                throw new Error(`gate blew up on ${SENTINEL_NAME}`);
              },
            }),
          }),
        },
      );
    });
  });
});
