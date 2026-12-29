import { Temporal } from 'temporal-polyfill';

export function initials(name: string): string {
  const parts = name.split(/[\s._-]+/).filter((part) => part !== '');
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

export function nowIso(): string {
  return Temporal.Now.instant().toString();
}

export function epochMs(iso: string): number {
  return Temporal.Instant.from(iso).epochMilliseconds;
}

const COUNT_FORMAT = new Intl.NumberFormat('en-GB');

export function formatCount(count: number): string {
  return COUNT_FORMAT.format(count);
}

const BYTES_PER_KB = 1024;

function trimmed(value: number): string {
  return value >= 10 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
}

export function formatBytes(bytes: number): string {
  if (bytes < BYTES_PER_KB) return `${bytes} B`;
  const kilobytes = bytes / BYTES_PER_KB;
  if (kilobytes < BYTES_PER_KB) return `${trimmed(kilobytes)} KB`;
  return `${trimmed(kilobytes / BYTES_PER_KB)} MB`;
}

const FILE_TYPE_LABELS = new Map<string, string>(
  Object.entries({
    'image/png': 'PNG image',
    'image/jpeg': 'JPEG image',
    'image/gif': 'GIF image',
    'image/webp': 'WEBP image',
    'application/pdf': 'PDF document',
    'text/markdown': 'Markdown document',
    'text/html': 'HTML document',
    'application/a2ui+json': 'A2UI prototype',
  }),
);

export function fileTypeLabel(contentType: string): string {
  return FILE_TYPE_LABELS.get(contentType) ?? 'file';
}
