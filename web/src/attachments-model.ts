import type { ApiError, ApiErrorDetail, Attachment } from '@web/api.ts';
import { canRetry, describeApiError } from '@web/board-model.ts';
import { formatBytes } from '@web/format.ts';
import type { Failure } from '@web/upload-queue.ts';

export type AttachmentLimits = { maxBytes: number; perTicket: number };

type ContentType = Attachment['contentType'];

const ACCEPTED_TYPES: readonly ContentType[] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/markdown',
  'text/html',
  'application/a2ui+json',
];

const TEXT_EXTENSIONS = ['md', 'markdown', 'html', 'htm', 'a2ui.json', 'a2ui'];

const ACCEPTED_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', ...TEXT_EXTENSIONS];

const UNTYPED = ['', 'application/octet-stream', 'text/plain', 'text/x-markdown', 'application/json'];

export const ATTACHMENT_ACCEPT = [...ACCEPTED_TYPES, ...TEXT_EXTENSIONS.map((extension) => `.${extension}`)].join(',');

const TYPE_REFUSED = 'Only PNG, JPEG, GIF, WEBP, PDF, Markdown, HTML, A2UI.';

const TYPE_MISMATCH = 'The content does not match the file name. Rename it or pick another file.';

export function isImage(contentType: ContentType): boolean {
  return contentType.startsWith('image/');
}

export type PreviewKind = 'pdf' | 'markdown' | 'html' | 'a2ui';

const PREVIEW_KINDS = new Map<ContentType, PreviewKind>([
  ['application/pdf', 'pdf'],
  ['text/markdown', 'markdown'],
  ['text/html', 'html'],
  ['application/a2ui+json', 'a2ui'],
]);

export function previewKindOf(contentType: ContentType): PreviewKind | null {
  return PREVIEW_KINDS.get(contentType) ?? null;
}

export const PREVIEW_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export const PREVIEW_SANDBOX = 'allow-popups allow-popups-to-escape-sandbox';

function previewHead(style: string): string {
  return [
    '<!doctype html>',
    `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CONTENT_SECURITY_POLICY}">`,
    '<meta name="referrer" content="no-referrer">',
    '<base target="_blank">',
    style === '' ? '' : `<style>${style}</style>`,
  ].join('');
}

export function previewDocument(kind: 'markdown' | 'html', body: string, style = ''): string {
  if (kind === 'markdown') return `${previewHead(style)}<body>${body}</body>`;
  return `${previewHead('')}${body}`;
}

export const PREVIEW_FORBIDDEN_TAGS = [
  'img',
  'picture',
  'source',
  'video',
  'audio',
  'track',
  'iframe',
  'frame',
  'object',
  'embed',
  'svg',
  'math',
  'link',
  'style',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'base',
  'meta',
];

export const PREVIEW_FORBIDDEN_ATTRIBUTES = ['style', 'srcset', 'background', 'poster', 'action', 'formaction', 'ping'];

export const MAX_TEXT_PREVIEW_BYTES = 2_097_152;

export function textTooLargeToPreview(sizeBytes: number): boolean {
  return sizeBytes > MAX_TEXT_PREVIEW_BYTES;
}

export const MAX_CANVAS_PIXELS = 6_000_000;

export function canvasScale(
  page: { width: number; height: number },
  widthPx: number,
  pixelRatio: number,
  maxPixels: number = MAX_CANVAS_PIXELS,
): number {
  const wanted = (widthPx / page.width) * pixelRatio;
  const area = page.width * page.height;
  if (area <= 0) return wanted;
  return Math.min(wanted, Math.sqrt(maxPixels / area));
}

export function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

export function mediaHost(url: unknown): string {
  if (typeof url !== 'string') return 'with no address';
  try {
    return `from ${new URL(url).host}`;
  } catch {
    return 'with an address the desk cannot read';
  }
}

export function parseA2uiMessages(text: string): { ok: true; messages: unknown } | { ok: false } {
  try {
    return { ok: true, messages: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export const MAX_PREVIEW_PAGES = 30;

export function pagesToRender(total: number): { pages: number[]; hidden: number } {
  const shown = Math.min(Math.max(total, 0), MAX_PREVIEW_PAGES);
  return { pages: Array.from({ length: shown }, (_, index) => index + 1), hidden: Math.max(total, 0) - shown };
}

export function attachmentHref(key: string, id: string): string {
  return `/api/tickets/${encodeURIComponent(key)}/attachments/${encodeURIComponent(id)}`;
}

function hasAcceptedExtension(name: string): boolean {
  const folded = name.toLowerCase();
  return ACCEPTED_EXTENSIONS.some((extension) => folded.endsWith(`.${extension}`));
}

function typeIsAccepted(file: { name: string; type: string }): boolean {
  if (ACCEPTED_TYPES.some((type) => type === file.type)) return true;
  return UNTYPED.includes(file.type) && hasAcceptedExtension(file.name);
}

export function checkUpload(
  file: { name: string; size: number; type: string },
  limits: AttachmentLimits,
  count: number,
): string | null {
  if (count >= limits.perTicket) return `A ticket holds at most ${limits.perTicket} files. Remove 1 first.`;
  if (file.size === 0) return 'The file is empty.';
  if (file.size > limits.maxBytes) {
    return `Too large: ${formatBytes(file.size)}. The limit is ${formatBytes(limits.maxBytes)}.`;
  }
  return typeIsAccepted(file) ? null : TYPE_REFUSED;
}

export function limitsSentence({ maxBytes, perTicket }: AttachmentLimits): string {
  return `Up to ${formatBytes(maxBytes)} each, ${perTicket} on a ticket.`;
}

export const HEAD_BYTES = 12;

const bytesOf = (text: string): number[] => [...text].map((letter) => letter.charCodeAt(0));

const PNG = [0x89, 0x50, 0x4e, 0x47];
const JPEG = [0xff, 0xd8, 0xff];

const SIGNATURES: readonly (readonly [ContentType, (head: Uint8Array) => boolean])[] = [
  ['image/png', (head) => startsAt(head, 0, PNG)],
  ['image/jpeg', (head) => startsAt(head, 0, JPEG)],
  ['image/gif', (head) => startsAt(head, 0, bytesOf('GIF8'))],
  ['image/webp', (head) => startsAt(head, 0, bytesOf('RIFF')) && startsAt(head, 8, bytesOf('WEBP'))],
  ['application/pdf', (head) => startsAt(head, 0, bytesOf('%PDF'))],
];

const EXTENSION_TYPES = new Map<string, ContentType>([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['pdf', 'application/pdf'],
]);

function startsAt(head: Uint8Array, at: number, expected: readonly number[]): boolean {
  return head.length >= at + expected.length && expected.every((value, index) => head[at + index] === value);
}

export function wrongContent(file: { name: string; type: string }, head: Uint8Array): string | null {
  const extension = file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
  const declared = ACCEPTED_TYPES.find((type) => type === file.type) ?? EXTENSION_TYPES.get(extension);
  const found = SIGNATURES.find(([, matches]) => matches(head))?.[0];
  const binary = declared !== undefined && SIGNATURES.some(([type]) => type === declared);
  return (binary && found !== declared) || (!binary && found !== undefined) ? TYPE_MISMATCH : null;
}

export function uploadFailure(error: ApiError, limits: AttachmentLimits | null): Failure {
  return { problem: describeAttachmentError(error, limits), again: canRetry(error) || error.kind === 'unauthorized' };
}

export function isAttachmentsDisabled(error: ApiError): boolean {
  return error.kind === 'request_failed' && error.code === 'attachments_disabled';
}

const STORE_UNAVAILABLE = 'The file store did not answer. Try again in a moment.';

const FIXED_MESSAGES = new Map<string, string>(
  Object.entries({
    attachments_disabled: 'This desk stores no files.',
    confirmation_required: 'Confirm it shows test data or is redacted.',
    attachment_empty: 'The file is empty.',
    attachment_type_refused: TYPE_REFUSED,
    attachment_type_mismatch: TYPE_MISMATCH,
    attachment_malformed: 'The file is damaged.',
    attachment_storage_unavailable: STORE_UNAVAILABLE,
    attachment_unavailable: STORE_UNAVAILABLE,
    attachments_busy: 'The desk is handling other uploads right now. Try again in a few seconds.',
    attachment_missing: 'The file is gone from the store. Remove it and add it again.',
    attachment_integrity: 'The stored file does not match what was uploaded. Remove it and add it again.',
    attachment_not_found: 'This file is gone. Reload the page.',
  }),
);

const A2UI_REASONS = new Map<string, string>(
  Object.entries({
    not_json: 'not valid JSON',
    not_a_list: 'not a list of A2UI messages',
    no_messages: 'no message in it',
    too_many_messages: 'too many messages',
    not_a_message: 'not an A2UI message',
    version: 'not A2UI version 1.0',
    message_type: 'not a known kind of message',
    surface_id: 'no surface id',
    surface_exists: 'the surface exists already',
    surface_unknown: 'the surface was never created',
    catalog: 'not the basic catalog',
    components: 'the components are not a list',
    component_id: 'a component has no id',
    component_type: 'a component outside the basic catalog',
    duplicate_component: '2 components share an id',
    path: 'the data path is not a JSON Pointer',
    no_root: 'no component with the id root',
    too_large: 'larger than 256 KiB',
    too_complex: 'more than a prototype may hold',
    invalid_component: 'a property the catalog does not allow',
    unallowed_child: 'a child the component may not hold',
    renderer_error: 'the renderer cannot show it',
  }),
);

const A2UI_OF_THE_FILE = new Map<string, string>(
  Object.entries({
    not_json: 'It is not valid JSON.',
    not_a_list: 'It is not a list of A2UI messages.',
    no_messages: 'It has no message.',
    too_many_messages: 'It has too many messages.',
    too_large: 'It is larger than 256 KiB.',
    too_complex: 'It holds more than a prototype may.',
    path: 'A data path is not a JSON Pointer.',
    no_root: 'It has no component with the id root.',
    renderer_error: 'The renderer cannot show it.',
  }),
);

const MAX_A2UI_REASONS_SHOWN = 3;

type A2uiProblem = NonNullable<ApiErrorDetail['problems']>[number];

function problemSentence({ index, reason, path }: A2uiProblem): string {
  const known = A2UI_REASONS.get(reason) ?? reason;
  const text = path == null ? known : `${known} (${path})`;
  if (index !== null) return `Message ${index + 1}: ${text}.`;
  return A2UI_OF_THE_FILE.get(reason) ?? `The file: ${text}.`;
}

function describeA2uiProblems(problems: readonly A2uiProblem[]): string {
  const lines = problems.slice(0, MAX_A2UI_REASONS_SHOWN).map(problemSentence);
  const more = problems.length > MAX_A2UI_REASONS_SHOWN ? ` ${problems.length - MAX_A2UI_REASONS_SHOWN} more.` : '';
  return `${lines.join(' ')}${more}`;
}

export function describeAttachmentError(error: ApiError, limits: AttachmentLimits | null): string {
  if (error.kind !== 'request_failed') return describeApiError(error);
  const problems = error.detail?.problems;
  if (error.code === 'attachment_malformed' && problems !== undefined && problems.length > 0) {
    return describeA2uiProblems(problems);
  }
  switch (error.code) {
    case 'payload_too_large':
      return limits === null ? 'The file is too large.' : `Too large. The limit is ${formatBytes(limits.maxBytes)}.`;
    case 'attachment_limit_reached':
      return limits === null
        ? 'The ticket holds as many files as allowed.'
        : `A ticket holds at most ${limits.perTicket} files. Remove 1 first.`;
    default:
      return FIXED_MESSAGES.get(error.code) ?? describeApiError(error);
  }
}
