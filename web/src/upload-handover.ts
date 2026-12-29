import type { Left } from '@web/upload-queue.ts';

const held = new Map<string, readonly Left<File>[]>();

export function leaveUploads(ticketKey: string, files: readonly Left<File>[]): void {
  if (files.length > 0) held.set(ticketKey, files);
}

export function takeUploads(ticketKey: string): readonly Left<File>[] {
  const files = held.get(ticketKey) ?? [];
  held.delete(ticketKey);
  return files;
}
