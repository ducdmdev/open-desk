import { isTextAttachment } from '@desk/domain/attachment-types.ts';
import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import {
  type AttachmentRefusal,
  type AttachmentSurface,
  type AttachmentView,
  addAttachment,
  attachmentRefusalDetails,
  listAttachments,
  needsConfirmation,
  openAttachment,
  removeAttachment,
} from '@desk/domain/ticket-attachments.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import type { Context, MiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

const MULTIPART_ALLOWANCE_BYTES = 64 * 1024;
const BUSY_RETRY_AFTER_SECONDS = '2';

const REFUSAL_STATUS = {
  attachments_disabled: 503,
  ticket_not_found: 404,
  attachment_not_found: 404,
  confirmation_required: 400,
  payload_too_large: 413,
  attachment_empty: 422,
  attachment_type_refused: 415,
  attachment_malformed: 422,
  attachment_type_mismatch: 422,
  attachment_limit_reached: 409,
  attachment_storage_unavailable: 503,
  attachment_unavailable: 503,
  attachment_missing: 410,
  attachment_integrity: 500,
  attachments_busy: 503,
} as const;

type RefusalCode =
  | AttachmentRefusal
  | 'attachment_not_found'
  | 'attachment_missing'
  | 'attachment_integrity'
  | 'attachments_busy'
  | 'attachment_storage_unavailable';

const refusalStatus = (code: RefusalCode) => REFUSAL_STATUS[code];

function refuse(
  c: Context,
  surface: AttachmentSurface,
  code: RefusalCode,
  extra: Record<string, unknown> = {},
): Response {
  const body = { error: code, ...attachmentRefusalDetails(code, surface.deps.limits), ...extra };
  if (code === 'attachments_busy') c.header('retry-after', BUSY_RETRY_AFTER_SECONDS);
  return c.json(body, refusalStatus(code));
}

const disabled = (c: Context): Response => c.json({ error: 'attachments_disabled' }, 503);

const invalidRequest = (c: Context): Response => c.json({ error: 'invalid_request' }, 400);

type Upload = { ok: true; file: File; confirmed: boolean } | { ok: false };

async function readUpload(c: Context): Promise<Upload> {
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return { ok: false };
  }
  const files: File[] = [];
  const confirmations: string[] = [];
  for (const [name, value] of form.entries()) {
    if (name === 'file' && typeof value !== 'string') files.push(value);
    else if (name === 'confirmNoPersonalData' && typeof value === 'string') confirmations.push(value);
    else return { ok: false };
  }
  const [file] = files;
  if (files.length !== 1 || file === undefined || confirmations.length > 1) return { ok: false };
  return { ok: true, file, confirmed: confirmations[0] === 'true' };
}

function contentDisposition(attachment: AttachmentView): string {
  const kind = attachment.contentType.startsWith('image/') ? 'inline' : 'attachment';
  const ascii = attachment.fileName.replace(/[^\x20-\x7e]|["\\]/gu, '_');
  const encoded = encodeURIComponent(attachment.fileName).replace(
    /['()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function contentTypeHeader(attachment: AttachmentView): string {
  return isTextAttachment(attachment.contentType) ? `${attachment.contentType}; charset=utf-8` : attachment.contentType;
}

function activeSurface(surface: AttachmentSurface | null): AttachmentSurface | null {
  return surface !== null && surface.deps.store !== null ? surface : null;
}

export function attachmentRoutes(configured: AttachmentSurface | null): Hono<PrincipalEnv> {
  const surface = activeSurface(configured);
  const routes = new Hono<PrincipalEnv>();
  const humans = requireRole(...HUMAN_ROLES);
  const maxBody = (surface?.deps.limits.maxBytes ?? 0) + MULTIPART_ALLOWANCE_BYTES;

  const buffered: MiddlewareHandler = async (c, next) => {
    if (surface === null) return disabled(c);
    const outcome = await surface.gate.run(next);
    if (outcome.status === 'busy') return refuse(c, surface, 'attachments_busy');
    return undefined;
  };

  routes.post(
    '/:key/attachments',
    humans,
    buffered,
    bodyLimit({
      maxSize: maxBody,
      onError: (c) => c.json({ error: 'payload_too_large', maxBytes: surface?.deps.limits.maxBytes ?? 0 }, 413),
    }),
    async (c) => {
      if (surface === null) return disabled(c);
      const upload = await readUpload(c);
      if (!upload.ok) return invalidRequest(c);
      const deps = scoped(c, surface.deps);
      if (!upload.confirmed && (await needsConfirmation(deps, c.req.param('key')))) {
        return refuse(c, surface, 'confirmation_required');
      }
      const added = await addAttachment(deps, {
        key: c.req.param('key'),
        fileName: upload.file.name === '' ? null : upload.file.name,
        contentType: upload.file.type === '' ? null : upload.file.type,
        bytes: new Uint8Array(await upload.file.arrayBuffer()),
        confirmNoPersonalData: upload.confirmed,
        actor: actorForPrincipal(c.var.principal),
      });
      if (added.status !== 'created') {
        return refuse(c, surface, added.status, 'problems' in added ? { problems: added.problems } : {});
      }
      return c.json({ attachment: added.attachment }, 201);
    },
  );

  routes.get('/:key/attachments', humans, async (c) => {
    if (surface === null) return disabled(c);
    const listed = await listAttachments(scoped(c, surface.deps), c.req.param('key'));
    if (listed.status !== 'ok') return refuse(c, surface, listed.status);
    const { maxBytes, perTicket } = surface.deps.limits;
    const { attachments, confirmationRequired } = listed;
    return c.json({ attachments, limits: { maxBytes, perTicket }, confirmationRequired });
  });

  routes.get('/:key/attachments/:id', humans, async (c) => {
    if (surface === null) return disabled(c);
    const opened = await openAttachment(scoped(c, surface.deps), {
      key: c.req.param('key'),
      attachmentId: c.req.param('id'),
      signal: c.req.raw.signal,
    });
    if (opened.status !== 'ok') return refuse(c, surface, opened.status);
    const { attachment, object } = opened;
    return new Response(object.stream, {
      status: 200,
      headers: {
        'content-type': contentTypeHeader(attachment),
        'content-length': String(object.size),
        'content-disposition': contentDisposition(attachment),
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cross-origin-resource-policy': 'same-origin',
        'cache-control': 'private, no-store',
      },
    });
  });

  routes.delete('/:key/attachments/:id', humans, async (c) => {
    if (surface === null) return disabled(c);
    const removed = await removeAttachment(scoped(c, surface.deps), {
      key: c.req.param('key'),
      attachmentId: c.req.param('id'),
      actor: actorForPrincipal(c.var.principal),
    });
    if (removed.status !== 'removed') return refuse(c, surface, removed.status);
    return c.json({ removed: removed.attachment });
  });

  return routes;
}
