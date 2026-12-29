const fromBase64 = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'base64'));

const ascii = (text: string): number[] => [...text].map((character) => character.charCodeAt(0));
const littleEndian32 = (value: number): number[] => [
  value & 0xff,
  (value >>> 8) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 24) & 0xff,
];

export const PNG_1X1 = fromBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
);

export const GIF_1X1 = fromBase64('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');

export const JPEG_MINIMAL = fromBase64(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A7iiiiv8AQA+XP//Z',
);

export function webpOf(payload: readonly number[], fourcc = 'VP8L'): Uint8Array {
  const chunk = [...ascii(fourcc), ...littleEndian32(payload.length), ...payload];
  const padded = payload.length % 2 === 0 ? chunk : [...chunk, 0];
  return Uint8Array.from([...ascii('RIFF'), ...littleEndian32(4 + padded.length), ...ascii('WEBP'), ...padded]);
}

export const WEBP_MINIMAL = webpOf([
  0x2f, 0x00, 0x00, 0x00, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0x00,
]);

const PDF_HEADER = '%PDF-1.4\n';
const PDF_OBJECT = '1 0 obj\n<< /Type /Catalog >>\nendobj\n';

function pdfAround(comment: string): Uint8Array {
  const body = `${PDF_HEADER}${PDF_OBJECT}${comment}`;
  const objectOffset = String(PDF_HEADER.length).padStart(10, '0');
  const table = `xref\n0 2\n0000000000 65535 f \n${objectOffset} 00000 n \n`;
  const trailer = `trailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`;
  return Uint8Array.from(ascii(`${body}${table}${trailer}`));
}

function pdfWithPadding(padding: number): Uint8Array {
  if (padding === 0) return pdfAround('');
  if (padding === 1) return pdfAround('\n');
  return pdfAround(`%${'x'.repeat(padding - 2)}\n`);
}

export const pdfWithComment = (text: string): Uint8Array => pdfAround(`% ${text}\n`);

export const PDF_MINIMAL = pdfWithPadding(0);

export const SVG_DOCUMENT = Uint8Array.from(
  ascii('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>alert(1)</script></svg>'),
);

export const HTML_DOCUMENT = Uint8Array.from(
  ascii('<!doctype html><html><body><script>alert(1)</script></body></html>'),
);

export const ZIP_ARCHIVE = Uint8Array.from([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00, 0x50, 0x4b, 0x05, 0x06,
]);

export const PLAIN_TEXT = Uint8Array.from(ascii('just some words, not a document\n'));

export const MARKDOWN_DOCUMENT = new TextEncoder().encode(
  '# Übersicht\n\n- step one\n- step two\n\n| a | b |\n| - | - |\n| 1 | 2 |\n',
);

export const A2UI_MESSAGES = [
  {
    version: '1.0',
    createSurface: {
      surfaceId: 'checkout',
      catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
    },
  },
  {
    version: '1.0',
    updateComponents: {
      surfaceId: 'checkout',
      components: [
        { id: 'root', component: 'Card', child: 'body' },
        { id: 'body', component: 'Column', children: ['title', 'pay'] },
        { id: 'title', component: 'Text', text: { '@path': '/title' } },
        { id: 'pay_label', component: 'Text', text: 'Pay' },
        { id: 'pay', component: 'Button', child: 'pay_label', action: { event: { name: 'pay' } } },
      ],
    },
  },
  { version: '1.0', updateDataModel: { surfaceId: 'checkout', path: '/title', value: 'Übersicht' } },
];

export const A2UI_PROTOTYPE = new TextEncoder().encode(JSON.stringify(A2UI_MESSAGES));

export const HTML_REPORT = new TextEncoder().encode(
  '<!doctype html><html><head><title>Report</title></head><body><h1>Größe</h1><p>ok</p></body></html>\n',
);

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(bytes: readonly number[]): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = (CRC_TABLE[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

const bigEndian32 = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];

export function pngChunk(type: string, data: readonly number[] = []): Uint8Array {
  const body = [...ascii(type), ...data];
  return Uint8Array.from([...bigEndian32(data.length), ...body, ...bigEndian32(crc32(body))]);
}

export const pngOf = (...parts: Uint8Array[]): Uint8Array =>
  Uint8Array.from([...PNG_1X1.slice(0, 8), ...parts.flatMap((part) => [...part])]);

export const PNG_IHDR = PNG_1X1.slice(8, 33);
export const PNG_IDAT = PNG_1X1.slice(33, PNG_1X1.length - 12);
export const PNG_IEND = PNG_1X1.slice(PNG_1X1.length - 12);

export function sizedPng(bytes: number): Uint8Array {
  if (bytes === PNG_1X1.length) return PNG_1X1;
  if (bytes < PNG_1X1.length + 12) throw new Error('sizedPng is smaller than the smallest png it can pad');
  return pngOf(
    PNG_IHDR,
    PNG_IDAT,
    pngChunk('paDd', new Array<number>(bytes - PNG_1X1.length - 12).fill(0x20)),
    PNG_IEND,
  );
}

export function sizedPdf(bytes: number): Uint8Array {
  let padding = bytes - PDF_MINIMAL.length;
  for (let attempt = 0; attempt < 4 && padding >= 0; attempt += 1) {
    const candidate = pdfWithPadding(padding);
    if (candidate.length === bytes) return candidate;
    padding += bytes - candidate.length;
  }
  throw new Error('sizedPdf is smaller than the smallest pdf');
}

export const GIF_NO_IMAGE = Uint8Array.from([...ascii('GIF89a'), 1, 0, 1, 0, 0, 0, 0, 0x3b]);

export const GIF_EMPTY_IMAGE_DATA = Uint8Array.from([...GIF_1X1.slice(0, 38), 0x00, 0x3b]);

const PDF_BODY = `${PDF_HEADER}${PDF_OBJECT}`;

export function pdfWithSection(section: string): Uint8Array {
  return Uint8Array.from(ascii(`${PDF_BODY}${section}startxref\n${PDF_BODY.length}\n%%EOF\n`));
}

export function pdfStreamSection(dictionary: string, data: string | null = 'xrefdata'): string {
  const stream = data === null ? '' : `stream\n${data}\nendstream\n`;
  return `2 0 obj\n${dictionary}\n${stream}endobj\n`;
}

export const XREF_STREAM_DICTIONARY = '<< /Type /XRef /Size 3 /Root 1 0 R /W [1 2 1] /Length 8 >>';

export const PDF_XREF_STREAM = pdfWithSection(pdfStreamSection(XREF_STREAM_DICTIONARY));

export const xrefTableSection = (entries: string, trailer = 'trailer\n<< /Size 2 /Root 1 0 R >>\n'): string =>
  `xref\n${entries}${trailer}`;

export const XREF_ENTRIES = '0 2\n0000000000 65535 f \n0000000009 00000 n \n';

export const emptyTableSection = (trailerEntries: string): string =>
  `xref\n0 0\ntrailer\n<< /Size 2 /Root 1 0 R ${trailerEntries} >>\n`;

export function pdfWithUpdates(...sections: string[]): Uint8Array {
  let text = PDF_BODY;
  let previous = 0;
  for (const section of sections) {
    const start = text.length;
    text += section.replaceAll('{self}', String(start)).replaceAll('{prev}', String(previous));
    previous = start;
  }
  return Uint8Array.from(ascii(`${text}startxref\n${previous}\n%%EOF\n`));
}

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
