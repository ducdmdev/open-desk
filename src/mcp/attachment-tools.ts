import { decodeBase64, isTextAttachment, MAX_FILE_NAME_LENGTH } from '@desk/domain/attachment-types.ts';
import type { TokenPrincipal } from '@desk/domain/auth.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import {
  type AttachmentRefusal,
  type AttachmentSurface,
  type AttachmentView,
  addAttachment,
  attachmentRefusalDetails,
  attachmentUri,
  listAttachments,
  needsConfirmation,
  openAttachment,
  readAttachmentBytes,
  removeAttachment,
} from '@desk/domain/ticket-attachments.ts';
import { canonicalTicketKey } from '@desk/domain/ticket-key.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import type { Connection } from '@desk/mcp/connection.ts';
import { ticketKeyField, toolInput } from '@desk/mcp/inputs.ts';
import type { AttachmentRequest } from '@desk/mcp/request-body-gate.ts';
import { fail, ok } from '@desk/mcp/tools.ts';
import type { ToolRegistrar } from '@desk/mcp/toolsets.ts';
import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';

export const ATTACHMENT_MCP_TOOL_NAMES = [
  'add_attachment',
  'list_attachments',
  'get_attachment',
  'remove_attachment',
] as const;
export type AttachmentMcpToolName = (typeof ATTACHMENT_MCP_TOOL_NAMES)[number];

export type AttachmentToolsContext = {
  attachments: AttachmentSurface | null;
  access: ProjectAccess;
  principal: TokenPrincipal;
  request: AttachmentRequest | null;
  connection: Connection;
  onBoundaryError(tool: AttachmentMcpToolName, exceptionType: string): void;
};

const MAX_ENCODED_FILE_NAME = 255;

export const MAX_INLINE_TEXT_BYTES = 256 * 1024;

const ATTACHMENT_EXPOSURE =
  'The file is returned to you, the client, and may be forwarded to your model provider; the desk itself never sends it to GitHub, a log or its AI agent.';

const attachmentIdInput = z
  .string()
  .nonempty()
  .max(64)
  .describe('Attachment id from list_attachments or add_attachment');

const AddInput = z
  .object({
    key: z.string(),
    fileName: z
      .string()
      .nonempty()
      .max(MAX_ENCODED_FILE_NAME)
      .describe(
        `Name of the file with its extension, e.g. checkout-error.png. The desk keeps at most ${MAX_FILE_NAME_LENGTH} characters of letters, digits, spaces and . _ ( ) + - and names the file attachment-<n>.<ext> when the name is empty or carries anything it will not keep`,
      ),
    contentBase64: z
      .string()
      .describe('The file, base64 with the standard alphabet and padding, no line breaks and no data: prefix'),
    confirmNoPersonalData: z
      .boolean()
      .nullish()
      .describe(
        'Asked only by a project with the healthcare-de privacy profile (list_attachments says confirmationRequired): true confirms the file shows test data or has been redacted; without it such a project answers confirmation_required',
      ),
  })
  .strict();

const ReferenceInput = z.object({ key: z.string(), attachmentId: attachmentIdInput }).strict();

const ListInput = z.object({ key: z.string() }).strict();

type Payload = Record<string, unknown>;

type RefusalCode =
  | AttachmentRefusal
  | 'invalid_base64'
  | 'attachments_busy'
  | 'attachment_not_found'
  | 'attachment_missing'
  | 'attachment_integrity'
  | 'attachment_storage_unavailable'
  | 'internal_error';

function refuse(surface: AttachmentSurface, code: RefusalCode, extra: Payload = {}): CallToolResult {
  return fail(code, { ...attachmentRefusalDetails(code, surface.deps.limits), ...extra });
}

function forClient(attachment: AttachmentView) {
  const { via: _via, ...shown } = attachment;
  return shown;
}

function metaOf(key: string, attachment: AttachmentView): Payload {
  return { key, attachment: forClient(attachment), uri: attachmentUri(key, attachment.id) };
}

function canonicalKey(key: string): string {
  return canonicalTicketKey(key) ?? key;
}

function exceptionType(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error thrown';
}

function fileBlock(
  uri: string,
  mimeType: AttachmentView['contentType'],
  bytes: Uint8Array,
): CallToolResult['content'][number] {
  if (isTextAttachment(mimeType)) {
    return { type: 'resource', resource: { uri, mimeType, text: Buffer.from(bytes).toString('utf8') } };
  }
  const data = Buffer.from(bytes).toString('base64');
  if (mimeType === 'application/pdf') return { type: 'resource', resource: { uri, mimeType, blob: data } };
  return { type: 'image', data, mimeType };
}

export function registerAttachmentTools(server: ToolRegistrar, context: AttachmentToolsContext): void {
  const { principal, attachments, access } = context;
  const actor = actorForPrincipal(principal, 'mcp');
  const key = ticketKeyField(context.connection);
  const referenceInput = toolInput(ReferenceInput.extend({ key }));

  const guarded =
    <A>(
      tool: AttachmentMcpToolName,
      run: (surface: AttachmentSurface, args: A, ctx: ServerContext) => Promise<CallToolResult>,
    ) =>
    async (args: A, ctx: ServerContext): Promise<CallToolResult> => {
      if (attachments === null || attachments.deps.store === null) return fail('attachments_disabled');
      try {
        return await run(attachments, args, ctx);
      } catch (error) {
        context.onBoundaryError(tool, exceptionType(error));
        return fail('internal_error');
      }
    };

  const holdingSlot = async (
    surface: AttachmentSurface,
    work: () => Promise<CallToolResult>,
  ): Promise<CallToolResult> => {
    const giveBack = context.request?.slot?.claim() ?? null;
    if (giveBack !== null) {
      try {
        return await work();
      } finally {
        giveBack();
      }
    }
    const gated = await surface.gate.run(work);
    return gated.status === 'busy' ? refuse(surface, 'attachments_busy') : gated.value;
  };

  server.registerTool(
    'add_attachment',
    {
      description:
        'Attach a file to a ticket as base64 in contentBase64: png, jpeg, gif, webp, pdf, markdown (.md), html (.html) or an A2UI prototype (.a2ui.json). Set confirmNoPersonalData to true only when the file shows test data or has been redacted.',
      inputSchema: toolInput(AddInput.extend({ key })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guarded('add_attachment', async (surface, args: z.infer<typeof AddInput>) => {
      const confirmed = args.confirmNoPersonalData === true;
      if (!confirmed && (await needsConfirmation({ ...surface.deps, access }, args.key))) {
        return refuse(surface, 'confirmation_required');
      }
      return holdingSlot(surface, async () => {
        const decoded = decodeBase64(args.contentBase64, surface.deps.limits.maxBytes);
        if (decoded.status !== 'ok') return refuse(surface, decoded.status);
        const added = await addAttachment(
          { ...surface.deps, access },
          {
            key: args.key,
            fileName: args.fileName,
            contentType: null,
            bytes: decoded.bytes,
            confirmNoPersonalData: confirmed,
            actor,
          },
        );
        if (added.status !== 'created') {
          return refuse(surface, added.status, 'problems' in added ? { problems: added.problems } : {});
        }
        return ok({ key: canonicalKey(args.key), attachment: forClient(added.attachment) });
      });
    }),
  );

  server.registerTool(
    'list_attachments',
    {
      description:
        'The files attached to a ticket, oldest first (id, fileName, contentType, sizeBytes, uploadedBy, createdAt), and the limits: maxBytes and perTicket. Read-only; get_attachment returns a file.',
      inputSchema: toolInput(ListInput.extend({ key })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_attachments', async (surface, args: z.infer<typeof ListInput>) => {
      const listed = await listAttachments({ ...surface.deps, access }, args.key);
      if (listed.status !== 'ok') return refuse(surface, listed.status);
      const { maxBytes, perTicket } = surface.deps.limits;
      return ok({
        key: canonicalKey(args.key),
        attachments: listed.attachments.map(forClient),
        limits: { maxBytes, perTicket },
        confirmationRequired: listed.confirmationRequired,
      });
    }),
  );

  server.registerTool(
    'get_attachment',
    {
      description: `Read one attachment: metadata, then the file; text over 256 KiB is metadata only (inline: false). ${ATTACHMENT_EXPOSURE}`,
      inputSchema: referenceInput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('get_attachment', async (surface, args: z.infer<typeof ReferenceInput>, ctx) =>
      holdingSlot(surface, async () => {
        const signal =
          context.request === null ? ctx.mcpReq.signal : AbortSignal.any([ctx.mcpReq.signal, context.request.signal]);
        const opened = await openAttachment(
          { ...surface.deps, access },
          {
            key: args.key,
            attachmentId: args.attachmentId,
            signal,
          },
        );
        if (opened.status !== 'ok') return refuse(surface, opened.status);
        const { attachment, object } = opened;
        if (isTextAttachment(attachment.contentType) && attachment.sizeBytes > MAX_INLINE_TEXT_BYTES) {
          await object.stream.cancel();
          return ok({
            ...metaOf(canonicalKey(args.key), attachment),
            inline: false,
            maxInlineBytes: MAX_INLINE_TEXT_BYTES,
          });
        }
        const bytes = await readAttachmentBytes(object, attachment.sizeBytes).catch(() => undefined);
        if (bytes === undefined) return refuse(surface, 'attachment_storage_unavailable');
        if (bytes === null || bytes.byteLength !== attachment.sizeBytes) return refuse(surface, 'attachment_integrity');
        const key = canonicalKey(args.key);
        const meta = metaOf(key, attachment);
        const file = fileBlock(attachmentUri(key, attachment.id), attachment.contentType, bytes);
        return { content: [{ type: 'text', text: JSON.stringify(meta) }, file], structuredContent: meta };
      }),
    ),
  );

  server.registerTool(
    'remove_attachment',
    {
      description:
        'Remove an attachment from a ticket: the file is deleted from the desk and the history records who removed it. Cannot be undone. Answers the id, contentType and sizeBytes.',
      inputSchema: referenceInput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guarded('remove_attachment', async (surface, args: z.infer<typeof ReferenceInput>) => {
      const removed = await removeAttachment(
        { ...surface.deps, access },
        {
          key: args.key,
          attachmentId: args.attachmentId,
          actor,
        },
      );
      if (removed.status !== 'removed') return refuse(surface, removed.status);
      return ok({ key: canonicalKey(args.key), removed: removed.attachment });
    }),
  );
}
