import { fileTypeLabel, formatBytes } from '@web/format.ts';
import { describe, expect, test } from 'vitest';

describe('file sizes and types', () => {
  test.each<[number, string]>([
    [0, '0 B'],
    [1023, '1023 B'],
    [1024, '1 KB'],
    [1536, '1.5 KB'],
    [10_240, '10 KB'],
    [1_048_575, '1024 KB'],
    [1_048_576, '1 MB'],
    [10_485_760, '10 MB'],
    [26_214_400, '25 MB'],
  ])('%i bytes read as %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });

  test.concurrent('each stored type has a plain label and anything else is just a file', () => {
    expect(
      [
        'image/png',
        'image/jpeg',
        'image/gif',
        'image/webp',
        'application/pdf',
        'text/markdown',
        'text/html',
        'application/a2ui+json',
      ].map(fileTypeLabel),
    ).toEqual([
      'PNG image',
      'JPEG image',
      'GIF image',
      'WEBP image',
      'PDF document',
      'Markdown document',
      'HTML document',
      'A2UI prototype',
    ]);
    expect(fileTypeLabel('text/plain')).toBe('file');
  });
});
