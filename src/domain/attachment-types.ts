import { A2UI_CONTENT_TYPE, type A2uiProblem, checkA2uiDocument, MAX_A2UI_LENGTH } from '@desk/domain/a2ui-document.ts';
import {
  wellFormedGif,
  wellFormedJpeg,
  wellFormedPdf,
  wellFormedPng,
  wellFormedText,
  wellFormedWebp,
} from '@desk/domain/attachment-formats.ts';

export const ATTACHMENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/markdown',
  'text/html',
  A2UI_CONTENT_TYPE,
] as const;

export type AttachmentType = (typeof ATTACHMENT_TYPES)[number];

export const TEXT_ATTACHMENT_TYPES = ['text/markdown', 'text/html', A2UI_CONTENT_TYPE] as const;

export type TextAttachmentType = (typeof TEXT_ATTACHMENT_TYPES)[number];

export function isTextAttachment(type: AttachmentType): type is TextAttachmentType {
  return TEXT_ATTACHMENT_TYPES.some((candidate) => candidate === type);
}

export const ATTACHMENT_EXTENSIONS: Record<AttachmentType, readonly string[]> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'application/pdf': ['pdf'],
  'text/markdown': ['md', 'markdown'],
  'text/html': ['html', 'htm'],
  [A2UI_CONTENT_TYPE]: ['a2ui.json', 'a2ui'],
};

const CANONICAL_EXTENSION: Record<AttachmentType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'text/markdown': 'md',
  'text/html': 'html',
  [A2UI_CONTENT_TYPE]: 'a2ui.json',
};

const TEXT_OF_DECLARED = new Map<string, TextAttachmentType>([
  ['text/markdown', 'text/markdown'],
  ['text/x-markdown', 'text/markdown'],
  ['text/html', 'text/html'],
  [A2UI_CONTENT_TYPE, A2UI_CONTENT_TYPE],
  ['application/json+a2ui', A2UI_CONTENT_TYPE],
]);

const NEUTRAL_DECLARATIONS: Record<TextAttachmentType, readonly string[]> = {
  'text/markdown': ['text/plain'],
  'text/html': ['text/plain'],
  [A2UI_CONTENT_TYPE]: ['text/plain', 'application/json'],
};

export const MAX_FILE_NAME_LENGTH = 120;

export type Detection =
  | { status: 'ok'; contentType: AttachmentType }
  | { status: 'empty' }
  | { status: 'refused' }
  | { status: 'malformed'; problems?: A2uiProblem[] }
  | { status: 'mismatch' };

export type Declared = { contentType?: string | null; fileName?: string | null };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function has(bytes: Uint8Array, at: number, expected: readonly number[]): boolean {
  return bytes.length >= at + expected.length && expected.every((value, index) => bytes[at + index] === value);
}

function text(bytes: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...bytes.subarray(from, to));
}

const SIGNATURES: [AttachmentType, (bytes: Uint8Array) => boolean, (bytes: Uint8Array) => boolean][] = [
  ['image/png', (bytes) => has(bytes, 0, PNG_SIGNATURE), wellFormedPng],
  ['image/jpeg', (bytes) => has(bytes, 0, [0xff, 0xd8, 0xff]), wellFormedJpeg],
  ['image/gif', (bytes) => ['GIF87a', 'GIF89a'].includes(text(bytes, 0, 6)), wellFormedGif],
  ['image/webp', (bytes) => text(bytes, 0, 4) === 'RIFF' && text(bytes, 8, 12) === 'WEBP', wellFormedWebp],
  ['application/pdf', (bytes) => text(bytes, 0, 5) === '%PDF-', wellFormedPdf],
];

const NAME_SUFFIXES: [string, AttachmentType][] = ATTACHMENT_TYPES.flatMap((type) =>
  ATTACHMENT_EXTENSIONS[type].map((extension): [string, AttachmentType] => [`.${extension}`, type]),
).sort(([left], [right]) => right.length - left.length);

function typeOfName(name: string): AttachmentType | undefined {
  const folded = name.toLowerCase();
  return NAME_SUFFIXES.find(([suffix]) => folded.endsWith(suffix) && folded.length > suffix.length)?.[1];
}

function declaredType(value: string | null | undefined): string | null {
  const type = (value ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return type === '' || type === 'application/octet-stream' ? null : type;
}

function wellFormedContent(bytes: Uint8Array, contentType: TextAttachmentType): Detection {
  if (contentType === A2UI_CONTENT_TYPE && bytes.byteLength > MAX_A2UI_LENGTH) {
    return { status: 'malformed', problems: [{ index: null, reason: 'too_large' }] };
  }
  if (!wellFormedText(bytes)) return { status: 'malformed' };
  if (contentType !== A2UI_CONTENT_TYPE) return { status: 'ok', contentType };
  const problems = checkA2uiDocument(new TextDecoder('utf-8').decode(bytes));
  return problems.length === 0 ? { status: 'ok', contentType } : { status: 'malformed', problems };
}

function detectText(bytes: Uint8Array, claimed: string | null, named: AttachmentType | undefined): Detection {
  if (named !== undefined && !isTextAttachment(named)) return { status: 'refused' };
  const claimedText = claimed === null ? undefined : TEXT_OF_DECLARED.get(claimed);
  const contentType = named ?? claimedText;
  if (contentType === undefined) return { status: 'refused' };
  if (claimed !== null && claimedText !== contentType) {
    if (claimedText !== undefined) return { status: 'mismatch' };
    if (!NEUTRAL_DECLARATIONS[contentType].includes(claimed)) return { status: 'refused' };
  }
  return wellFormedContent(bytes, contentType);
}

export function detectAttachment(bytes: Uint8Array, declared: Declared): Detection {
  if (bytes.length === 0) return { status: 'empty' };
  const claimed = declaredType(declared.contentType);
  const named = typeOfName(declared.fileName ?? '');
  const match = SIGNATURES.find(([, signature]) => signature(bytes));
  if (match === undefined) return detectText(bytes, claimed, named);
  const [contentType, , wellFormed] = match;
  if (!wellFormed(bytes)) return { status: 'malformed' };
  if (claimed !== null && claimed !== contentType) return { status: 'mismatch' };
  if (named !== undefined && named !== contentType) return { status: 'mismatch' };
  return { status: 'ok', contentType };
}

const NOT_ALLOWED_IN_NAME = /[^\p{L}\p{N} ._()+-]/gu;

export function fileBaseName(raw: string): string {
  return raw.normalize('NFC').split(/[\\/]/u).at(-1) ?? '';
}

export function sanitizeFileName(raw: string): string | null {
  const cleaned = fileBaseName(raw)
    .replace(/\p{C}/gu, '_')
    .replace(NOT_ALLOWED_IN_NAME, '_')
    .replace(/ +/gu, ' ')
    .trim()
    .replace(/^\.+/u, '');
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return null;
  if (cleaned.length <= MAX_FILE_NAME_LENGTH) return cleaned;
  const extension = /\.[\p{L}\p{N}]{1,10}$/u.exec(cleaned)?.[0] ?? '';
  return `${cleaned.slice(0, MAX_FILE_NAME_LENGTH - extension.length)}${extension}`;
}

export function nameWithExtension(name: string, type: AttachmentType): string {
  if (typeOfName(name) === type) return name;
  const suffix = `.${CANONICAL_EXTENSION[type]}`;
  return `${name.slice(0, MAX_FILE_NAME_LENGTH - suffix.length)}${suffix}`;
}

export function fallbackFileName(ordinal: number, type: AttachmentType): string {
  return `attachment-${ordinal}.${CANONICAL_EXTENSION[type]}`;
}

export type Base64Decoding = { status: 'ok'; bytes: Uint8Array } | { status: 'invalid_base64' | 'payload_too_large' };

const CHAR_PLUS = 43;
const CHAR_SLASH = 47;
const CHAR_ZERO = 48;
const CHAR_NINE = 57;
const CHAR_EQUALS = 61;
const CHAR_UPPER_A = 65;
const CHAR_UPPER_Z = 90;
const CHAR_LOWER_A = 97;
const CHAR_LOWER_Z = 122;

function isBase64Character(code: number): boolean {
  return (
    (code >= CHAR_UPPER_A && code <= CHAR_UPPER_Z) ||
    (code >= CHAR_LOWER_A && code <= CHAR_LOWER_Z) ||
    (code >= CHAR_ZERO && code <= CHAR_NINE) ||
    code === CHAR_PLUS ||
    code === CHAR_SLASH
  );
}

export function decodeBase64(text: string, maxBytes: number): Base64Decoding {
  const longestEncoding = Math.ceil(maxBytes / 3) * 4;
  if (text.length > longestEncoding) return { status: 'payload_too_large' };
  if (text.length % 4 !== 0) return { status: 'invalid_base64' };
  let padding = 0;
  if (text.length > 0 && text.charCodeAt(text.length - 1) === CHAR_EQUALS) {
    padding = text.charCodeAt(text.length - 2) === CHAR_EQUALS ? 2 : 1;
  }
  if ((text.length / 4) * 3 - padding > maxBytes) return { status: 'payload_too_large' };
  for (let at = 0; at < text.length - padding; at += 1) {
    if (!isBase64Character(text.charCodeAt(at))) return { status: 'invalid_base64' };
  }
  return { status: 'ok', bytes: Buffer.from(text, 'base64') };
}
