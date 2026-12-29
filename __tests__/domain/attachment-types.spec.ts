import {
  ATTACHMENT_TYPES,
  type AttachmentType,
  decodeBase64,
  detectAttachment,
  nameWithExtension,
  sanitizeFileName,
} from '@desk/domain/attachment-types.ts';
import {
  A2UI_PROTOTYPE,
  emptyTableSection,
  GIF_1X1,
  GIF_EMPTY_IMAGE_DATA,
  GIF_NO_IMAGE,
  HTML_DOCUMENT,
  HTML_REPORT,
  JPEG_MINIMAL,
  MARKDOWN_DOCUMENT,
  PDF_MINIMAL,
  PDF_XREF_STREAM,
  PLAIN_TEXT,
  PNG_1X1,
  PNG_IDAT,
  PNG_IEND,
  PNG_IHDR,
  pdfStreamSection,
  pdfWithSection,
  pdfWithUpdates,
  pngChunk,
  pngOf,
  SVG_DOCUMENT,
  sizedPdf,
  sizedPng,
  WEBP_MINIMAL,
  webpOf,
  XREF_ENTRIES,
  XREF_STREAM_DICTIONARY,
  xrefTableSection,
  ZIP_ARCHIVE,
} from '@tests/fixtures/attachment-files.ts';
import { describe, expect, test } from 'vitest';

const truncated = (bytes: Uint8Array, by: number): Uint8Array => bytes.slice(0, bytes.length - by);

describe('detectAttachment of text documents', () => {
  test.each<[string, Uint8Array, { contentType?: string | null; fileName?: string | null }, AttachmentType]>([
    ['markdown by its .md name', MARKDOWN_DOCUMENT, { fileName: 'notes.md' }, 'text/markdown'],
    [
      'markdown by its .markdown name, declared as plain text',
      MARKDOWN_DOCUMENT,
      { fileName: 'README.markdown', contentType: 'text/plain' },
      'text/markdown',
    ],
    [
      'markdown by its declared type alone',
      MARKDOWN_DOCUMENT,
      { contentType: 'text/x-markdown; charset=utf-8' },
      'text/markdown',
    ],
    ['html by its .htm name', HTML_REPORT, { fileName: 'report.HTM' }, 'text/html'],
    [
      'html by its name and agreeing type',
      HTML_REPORT,
      { fileName: 'report.html', contentType: 'text/html' },
      'text/html',
    ],
    [
      'markdown with a byte order mark',
      Uint8Array.from([0xef, 0xbb, 0xbf, ...MARKDOWN_DOCUMENT]),
      { fileName: 'bom.md' },
      'text/markdown',
    ],
  ])('accepts %s', (_name, bytes, declared, contentType) => {
    expect(detectAttachment(bytes, declared)).toEqual({ status: 'ok', contentType });
  });

  test.each<[string, Uint8Array, { contentType?: string | null; fileName?: string | null }]>([
    ['text with no name and no type', MARKDOWN_DOCUMENT, {}],
    ['text named .txt', PLAIN_TEXT, { fileName: 'notes.txt' }],
    ['text declared as plain text with no name', PLAIN_TEXT, { contentType: 'text/plain' }],
    ['text named like an image', HTML_DOCUMENT, { fileName: 'shot.png' }],
    ['text declared as json', MARKDOWN_DOCUMENT, { fileName: 'notes.md', contentType: 'application/json' }],
    ['an svg', SVG_DOCUMENT, { fileName: 'logo.svg' }],
  ])('refuses %s', (_name, bytes, declared) => {
    expect(detectAttachment(bytes, declared)).toEqual({ status: 'refused' });
  });

  test.concurrent('a name and a declared type that name the two different text types are a mismatch', () => {
    expect(detectAttachment(HTML_REPORT, { fileName: 'report.md', contentType: 'text/html' })).toEqual({
      status: 'mismatch',
    });
  });

  test.concurrent('a binary file named like a text document is a mismatch, as for the other types', () => {
    expect(detectAttachment(PNG_1X1, { fileName: 'notes.md' })).toEqual({ status: 'mismatch' });
    expect(detectAttachment(PDF_MINIMAL, { fileName: 'page.html' })).toEqual({ status: 'mismatch' });
  });

  test.each<[string, Uint8Array]>([
    ['invalid utf-8', Uint8Array.from([0x23, 0x20, 0xc3, 0x28, 0x0a])],
    ['a NUL byte', Uint8Array.from([0x23, 0x20, 0x00, 0x0a])],
    ['an escape character', Uint8Array.from([0x23, 0x20, 0x1b, 0x5b, 0x0a])],
  ])('a text document holding %s is malformed', (_name, bytes) => {
    expect(detectAttachment(bytes, { fileName: 'broken.md' })).toEqual({ status: 'malformed' });
  });

  test.concurrent('a text document keeps its extension and gets the canonical one when it has none', () => {
    expect(nameWithExtension('notes.markdown', 'text/markdown')).toBe('notes.markdown');
    expect(nameWithExtension('notes', 'text/markdown')).toBe('notes.md');
    expect(nameWithExtension('page.htm', 'text/html')).toBe('page.htm');
    expect(nameWithExtension('page', 'text/html')).toBe('page.html');
  });
});

describe('detectAttachment of an A2UI prototype', () => {
  test.each<[string, { contentType?: string | null; fileName?: string | null }]>([
    ['its .a2ui.json name', { fileName: 'Checkout.A2UI.json' }],
    ['its .a2ui name', { fileName: 'checkout.a2ui' }],
    [
      'its name, sent as plain json the way a browser does',
      { fileName: 'checkout.a2ui.json', contentType: 'application/json' },
    ],
    ['its declared type alone', { contentType: 'application/a2ui+json' }],
    ['the older spelling of its type', { contentType: 'application/json+a2ui' }],
  ])('is recognised by %s', (_name, declared) => {
    expect(detectAttachment(A2UI_PROTOTYPE, declared)).toEqual({ status: 'ok', contentType: 'application/a2ui+json' });
  });

  test.concurrent('plain json is not a prototype, and a prototype named as markdown is a mismatch', () => {
    expect(detectAttachment(A2UI_PROTOTYPE, { fileName: 'checkout.json' })).toEqual({ status: 'refused' });
    expect(detectAttachment(A2UI_PROTOTYPE, { fileName: 'checkout.md', contentType: 'application/a2ui+json' })).toEqual(
      {
        status: 'mismatch',
      },
    );
  });

  test.concurrent('a prototype that breaks the A2UI rules is malformed and says where', () => {
    const broken = new TextEncoder().encode(
      JSON.stringify([{ version: '1.0', updateComponents: { surfaceId: 's', components: [] } }]),
    );
    expect(detectAttachment(broken, { fileName: 'broken.a2ui.json' })).toEqual({
      status: 'malformed',
      problems: [{ index: 0, reason: 'surface_unknown' }],
    });
  });

  test.concurrent('a prototype over the size limit is refused before its text is read', () => {
    const large = new Uint8Array(262_145).fill(0x20);
    expect(detectAttachment(large, { fileName: 'large.a2ui.json' })).toEqual({
      status: 'malformed',
      problems: [{ index: null, reason: 'too_large' }],
    });
  });

  test.concurrent('keeps its double extension and gets it when it has none', () => {
    expect(nameWithExtension('checkout.a2ui.json', 'application/a2ui+json')).toBe('checkout.a2ui.json');
    expect(nameWithExtension('checkout', 'application/a2ui+json')).toBe('checkout.a2ui.json');
  });
});

describe('detectAttachment', () => {
  test.each<[string, Uint8Array, AttachmentType]>([
    ['png', PNG_1X1, 'image/png'],
    ['jpeg', JPEG_MINIMAL, 'image/jpeg'],
    ['gif', GIF_1X1, 'image/gif'],
    ['webp', WEBP_MINIMAL, 'image/webp'],
    ['pdf', PDF_MINIMAL, 'application/pdf'],
  ])('accepts a real minimal %s from its bytes alone', (_name, bytes, contentType) => {
    expect(detectAttachment(bytes, {})).toEqual({ status: 'ok', contentType });
  });

  test.concurrent('every accepted type has one fixture above', () => {
    expect(ATTACHMENT_TYPES).toEqual([
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'application/pdf',
      'text/markdown',
      'text/html',
      'application/a2ui+json',
    ]);
  });

  test.each<[string, Uint8Array]>([
    ['png without its IEND chunk', truncated(PNG_1X1, 12)],
    ['png cut inside the header', PNG_1X1.slice(0, 20)],
    ['png with a zero width', Uint8Array.from(PNG_1X1, (value, index) => (index >= 16 && index < 20 ? 0 : value))],
    ['jpeg without EOI', truncated(JPEG_MINIMAL, 2)],
    ['gif without its trailer', truncated(GIF_1X1, 1)],
    ['webp cut short of its riff size', truncated(WEBP_MINIMAL, 4)],
    ['webp with an unknown first chunk', webpOf([1, 2, 3, 4], 'JUNK')],
    ['pdf without %%EOF', PDF_MINIMAL.slice(0, 30)],
    ['pdf with a header but no version', Uint8Array.from([...Buffer.from('%PDF-x.y\n%%EOF')])],
  ])('refuses a recognised signature that is truncated or malformed: %s', (_name, bytes) => {
    expect(detectAttachment(bytes, {})).toEqual({ status: 'malformed' });
  });

  test.concurrent('a png header followed by a pdf trailer is malformed, not a pdf', () => {
    const mixed = Uint8Array.from([...PNG_1X1.slice(0, 40), ...PDF_MINIMAL.slice(-12)]);
    expect(detectAttachment(mixed, {})).toEqual({ status: 'malformed' });
  });

  test.each<[string, Uint8Array]>([
    ['svg', SVG_DOCUMENT],
    ['html', HTML_DOCUMENT],
    ['zip', ZIP_ARCHIVE],
    ['plain text', PLAIN_TEXT],
    ['pdf after leading text', Uint8Array.from([...Buffer.from(' '), ...PDF_MINIMAL])],
  ])('refuses what is not an accepted type: %s', (_name, bytes) => {
    expect(detectAttachment(bytes, {})).toEqual({ status: 'refused' });
  });

  test.concurrent('refuses an empty file', () => {
    expect(detectAttachment(new Uint8Array(0), {})).toEqual({ status: 'empty' });
  });

  test.concurrent('a declared type that agrees, or says nothing, is accepted in any case and with parameters', () => {
    expect(detectAttachment(PNG_1X1, { contentType: 'image/png' })).toEqual({ status: 'ok', contentType: 'image/png' });
    expect(detectAttachment(PNG_1X1, { contentType: 'IMAGE/PNG; charset=binary' })).toEqual({
      status: 'ok',
      contentType: 'image/png',
    });
    expect(detectAttachment(PNG_1X1, { contentType: 'application/octet-stream' })).toEqual({
      status: 'ok',
      contentType: 'image/png',
    });
    expect(detectAttachment(PNG_1X1, { contentType: '' })).toEqual({ status: 'ok', contentType: 'image/png' });
    expect(detectAttachment(PNG_1X1, { contentType: null })).toEqual({ status: 'ok', contentType: 'image/png' });
  });

  test.each(['application/pdf', 'image/svg+xml', 'text/html', 'image/jpeg'])(
    'a png declared as %s is a mismatch',
    (contentType) => {
      expect(detectAttachment(PNG_1X1, { contentType })).toEqual({ status: 'mismatch' });
    },
  );

  test.concurrent('a file name whose extension names another accepted type is a mismatch', () => {
    expect(detectAttachment(PNG_1X1, { fileName: 'invoice.pdf' })).toEqual({ status: 'mismatch' });
    expect(detectAttachment(PDF_MINIMAL, { fileName: 'scan.PNG' })).toEqual({ status: 'mismatch' });
    expect(detectAttachment(JPEG_MINIMAL, { fileName: 'photo.JPG' })).toEqual({
      status: 'ok',
      contentType: 'image/jpeg',
    });
    expect(detectAttachment(JPEG_MINIMAL, { fileName: 'photo.jpeg' })).toEqual({
      status: 'ok',
      contentType: 'image/jpeg',
    });
  });

  test.concurrent('a file name with no known extension does not decide the type', () => {
    expect(detectAttachment(PNG_1X1, { fileName: 'screenshot' })).toEqual({ status: 'ok', contentType: 'image/png' });
    expect(detectAttachment(PNG_1X1, { fileName: 'notes.txt' })).toEqual({ status: 'ok', contentType: 'image/png' });
  });
});

const bytesOf = (...parts: (Uint8Array | string | readonly number[])[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((part) => (typeof part === 'string' ? [...Buffer.from(part, 'latin1')] : [...part])));

const flipped = (bytes: Uint8Array, at: number): Uint8Array =>
  Uint8Array.from(bytes, (value, index) => (index === at ? value ^ 0xff : value));

const JPEG_SOI_APP0 = [
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x00,
];
const JPEG_FRAME = [0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00];
const JPEG_SCAN = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0xff, 0x00, 0x55];
const JPEG_END = [0xff, 0xd9];

const PDF_VALID_TAIL = 'startxref\n9\n%%EOF\n';

describe('the structure of each accepted type, not only its signature and tail', () => {
  test.each<[string, Uint8Array]>([
    ['a png with one flipped bit in its image data', flipped(PNG_1X1, 45)],
    ['a png with a flipped crc', flipped(PNG_1X1, 31)],
    ['a png with no image data', pngOf(PNG_IHDR, PNG_IEND)],
    ['a png whose first chunk is not IHDR', pngOf(PNG_IDAT, PNG_IHDR, PNG_IEND)],
    ['a png with a second IHDR', pngOf(PNG_IHDR, PNG_IHDR, PNG_IDAT, PNG_IEND)],
    [
      'a png whose image data is split by another chunk',
      pngOf(PNG_IHDR, PNG_IDAT, pngChunk('tEXt', [65]), PNG_IDAT, PNG_IEND),
    ],
    [
      'a png with a critical chunk the format does not define',
      pngOf(PNG_IHDR, pngChunk('ABCD', [1]), PNG_IDAT, PNG_IEND),
    ],
    [
      'a png with an impossible colour type',
      pngOf(pngChunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 5, 0, 0, 0]), PNG_IDAT, PNG_IEND),
    ],
    ['a png with a chunk that runs past the end', bytesOf(PNG_1X1.slice(0, 33), [0x7f, 0xff, 0xff, 0xff], 'IDAT')],
    ['a png with a chunk after IEND', pngOf(PNG_IHDR, PNG_IDAT, PNG_IEND, pngChunk('tEXt', [65, 66, 67, 68]))],
    ['a png followed by a html page', bytesOf(PNG_1X1, HTML_DOCUMENT)],
    ['a png followed by more than the allowed padding', bytesOf(PNG_1X1, new Array<number>(17).fill(0))],
    ['a jpeg with only a header and an end marker', bytesOf(JPEG_SOI_APP0, JPEG_END)],
    ['a jpeg with a scan but no frame header', bytesOf(JPEG_SOI_APP0, JPEG_SCAN, JPEG_END)],
    ['a jpeg with a frame header but no scan', bytesOf(JPEG_SOI_APP0, JPEG_FRAME, JPEG_END)],
    [
      'a jpeg whose frame has no height',
      bytesOf(JPEG_SOI_APP0, [0xff, 0xc0, 0x00, 0x0b, 0x08, 0, 0, 0, 1, 1, 1, 0x11, 0], JPEG_SCAN, JPEG_END),
    ],
    ['a jpeg whose segment length runs past the end', bytesOf(JPEG_SOI_APP0, [0xff, 0xc4, 0x7f, 0xff, 0x00])],
    ['a jpeg whose scan never ends', bytesOf(JPEG_SOI_APP0, JPEG_FRAME, JPEG_SCAN)],
    ['a jpeg followed by a html page', bytesOf(JPEG_MINIMAL, HTML_DOCUMENT)],
    ['a jpeg followed by more than the allowed padding', bytesOf(JPEG_MINIMAL, new Array<number>(17).fill(0))],
    ['a gif with no image in it', GIF_NO_IMAGE],
    ['a gif with a zero sized image', Uint8Array.from(GIF_1X1, (value, index) => (index === 32 ? 0 : value))],
    ['a gif whose image data is not terminated before its trailer', bytesOf(GIF_1X1.slice(0, 40), [0x3b])],
    ['a gif with an unknown block', bytesOf(GIF_1X1.slice(0, 13), [0x99, 0x01, 0x3b])],
    ['a gif followed by a html page', bytesOf(GIF_1X1, HTML_DOCUMENT)],
    ['a webp followed by a html page', bytesOf(WEBP_MINIMAL, HTML_DOCUMENT)],
    ['a webp whose lossless signature byte is wrong', webpOf([0x2e, 0, 0, 0, 0x10, 0x07])],
    ['a webp with only an extended header and no image', webpOf(new Array<number>(10).fill(0), 'VP8X')],
    ['a webp whose lossy frame has no start code', webpOf(new Array<number>(12).fill(0), 'VP8 ')],
    ['a pdf of nothing but its two markers', bytesOf('%PDF-1.4\n%%EOF\n')],
    [
      'a pdf that is a html page between the markers',
      bytesOf('%PDF-1.4\n<html><script>alert(1)</script></html>\n', PDF_VALID_TAIL),
    ],
    ['a pdf that is an svg between the markers', bytesOf('%PDF-1.4\n<SVG onload=alert(1)></SVG>\n', PDF_VALID_TAIL)],
    [
      'a pdf whose startxref points past the end',
      bytesOf('%PDF-1.4\n1 0 obj\n<<>>\nendobj\nstartxref\n99999\n%%EOF\n'),
    ],
    ['a pdf whose startxref points into its header', bytesOf('%PDF-1.4\n1 0 obj\n<<>>\nendobj\nstartxref\n0\n%%EOF\n')],
    ['a pdf whose startxref points at text', bytesOf('%PDF-1.4\n%some text here\nendobj\nstartxref\n10\n%%EOF\n')],
    ['a gif whose image data is empty', GIF_EMPTY_IMAGE_DATA],
    [
      'a pdf with no cross-reference section, startxref pointing at an ordinary object',
      bytesOf('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n9\n%%EOF\n'),
    ],
    ['a pdf whose xref keyword is not followed by a table', pdfWithSection('xref\nnothing here\n')],
    ['a pdf whose table has no subsection', pdfWithSection(xrefTableSection(''))],
    ['a pdf whose table has an empty subsection and no earlier section', pdfWithSection(xrefTableSection('0 0\n'))],
    ['a pdf whose table lists fewer entries than it announces', pdfWithSection(xrefTableSection(XREF_ENTRIES, ''))],
    [
      'a pdf whose table announces one entry more than it lists',
      pdfWithSection(xrefTableSection(XREF_ENTRIES.replace('0 2', '0 3'))),
    ],
    ['a pdf whose table entry is not ten and five digits', pdfWithSection(xrefTableSection('0 1\n00000 65535 f \n'))],
    ['a pdf whose table has no trailer dictionary', pdfWithSection(xrefTableSection(XREF_ENTRIES, 'trailer\n'))],
    [
      'a pdf whose trailer dictionary is never closed',
      pdfWithSection(xrefTableSection(XREF_ENTRIES, 'trailer\n<< /Size 2 /Root 1 0 R\n')),
    ],
    [
      'a pdf whose trailer dictionary has no root',
      pdfWithSection(xrefTableSection(XREF_ENTRIES, 'trailer\n<< /Size 2 >>\n')),
    ],
    [
      'a pdf whose xref stream has another type',
      pdfWithSection(pdfStreamSection('<< /Type /ObjStm /Size 3 /Root 1 0 R /W [1 2 1] >>')),
    ],
    [
      'a pdf whose xref stream has no field widths',
      pdfWithSection(pdfStreamSection('<< /Type /XRef /Size 3 /Root 1 0 R >>')),
    ],
    ['a pdf whose xref stream object has no stream', pdfWithSection(pdfStreamSection(XREF_STREAM_DICTIONARY, null))],
    ['a pdf whose xref stream is empty', pdfWithSection(pdfStreamSection(XREF_STREAM_DICTIONARY, ''))],
    ['a pdf whose xref stream never ends', pdfWithSection(`2 0 obj\n${XREF_STREAM_DICTIONARY}\nstream\nxrefdata\n`)],
    [
      'a pdf whose xref stream has no length',
      pdfWithSection(pdfStreamSection(XREF_STREAM_DICTIONARY.replace(' /Length 8', ''))),
    ],
    [
      'a pdf whose xref stream object is not closed',
      pdfWithSection(`2 0 obj\n${XREF_STREAM_DICTIONARY}\nstream\nxrefdata\nendstream\n`),
    ],
    [
      'a pdf whose empty last table points before the file starts',
      pdfWithUpdates(xrefTableSection(XREF_ENTRIES), emptyTableSection('/Prev 0')),
    ],
    [
      'a pdf whose empty last table points past the end of the file',
      pdfWithUpdates(xrefTableSection(XREF_ENTRIES), emptyTableSection('/Prev 99999')),
    ],
    [
      'a pdf whose empty last table points at an ordinary object',
      pdfWithUpdates(xrefTableSection(XREF_ENTRIES), emptyTableSection('/Prev 9')),
    ],
    [
      'a pdf whose empty last table points at itself',
      pdfWithUpdates(xrefTableSection(XREF_ENTRIES), emptyTableSection('/Prev {self}')),
    ],
    [
      'a pdf whose empty last table points at an empty table with nothing before it',
      pdfWithUpdates(xrefTableSection('0 0\n'), emptyTableSection('/Prev {prev}')),
    ],
    [
      'a pdf whose empty last table has a second earlier section that is not one',
      pdfWithUpdates(xrefTableSection(XREF_ENTRIES), emptyTableSection('/Prev {prev} /XRefStm 9')),
    ],
    [
      'a pdf whose empty last table names an earlier section without an offset',
      pdfWithUpdates(xrefTableSection(XREF_ENTRIES), emptyTableSection('/Prev {prev} /XRefStm /none')),
    ],
    [
      'a pdf whose empty tables chain through more sections than are followed',
      pdfWithUpdates(
        xrefTableSection(XREF_ENTRIES),
        ...Array.from({ length: 8 }, () => emptyTableSection('/Prev {prev}')),
      ),
    ],
    [
      'a pdf with a script in a comment right after the header',
      bytesOf(PDF_MINIMAL.slice(0, 9), '%<script>alert(1)</script>\n', PDF_MINIMAL.slice(9)),
    ],
    ['a pdf followed by a html page after its end marker', bytesOf(PDF_MINIMAL, HTML_DOCUMENT)],
  ])('refuses %s as malformed', (_name, bytes) => {
    expect(detectAttachment(bytes, {})).toEqual({ status: 'malformed' });
  });

  test.each<[string, Uint8Array, AttachmentType]>([
    [
      'a png with a text chunk and a final newline',
      bytesOf(pngOf(PNG_IHDR, pngChunk('tEXt', [65, 0, 66]), PNG_IDAT, PNG_IEND), [0x0a]),
      'image/png',
    ],
    ['a png with its image data in two chunks', pngOf(PNG_IHDR, PNG_IDAT, PNG_IDAT, PNG_IEND), 'image/png'],
    ['a jpeg with a final newline', bytesOf(JPEG_MINIMAL, [0x0a]), 'image/jpeg'],
    [
      'a hand-built jpeg with a frame, a scan with a stuffed byte and an end marker',
      bytesOf(JPEG_SOI_APP0, JPEG_FRAME, JPEG_SCAN, JPEG_END),
      'image/jpeg',
    ],
    ['a gif with a final newline', bytesOf(GIF_1X1, [0x0a]), 'image/gif'],
    ['a webp whose first chunk has an odd size and is padded', webpOf([0x2f, 0, 0, 0, 0x10, 0x07, 0x10]), 'image/webp'],
    ['a pdf with spaces after its end marker', bytesOf(PDF_MINIMAL, '   \n'), 'application/pdf'],
    [
      'a pdf whose startxref points at the line break before the table',
      bytesOf(Buffer.from(PDF_MINIMAL).toString('latin1').replace('startxref\n45', 'startxref\n44')),
      'application/pdf',
    ],
    ['a pdf whose cross-reference is a stream object', PDF_XREF_STREAM, 'application/pdf'],
    [
      'a pdf whose table and trailer use CR LF line ends',
      pdfWithSection(
        xrefTableSection(
          '0 2\r\n0000000000 65535 f\r\n0000000009 00000 n\r\n',
          'trailer\r\n<< /Size 2 /Root 1 0 R /ID [<6D65> <6469>] /Info 3 0 R >>\r\n',
        ),
      ),
      'application/pdf',
    ],
    [
      'a pdf whose trailer dictionary holds a string with angle brackets and a nested dictionary',
      pdfWithSection(
        xrefTableSection(XREF_ENTRIES, 'trailer\n<< /Note (a >> b \\) c) /Sub << /K 1 >> /Size 2 /Root 1 0 R >>\n'),
      ),
      'application/pdf',
    ],
    [
      'a pdf whose last table is an empty update pointing at the section before it',
      pdfWithUpdates(xrefTableSection(XREF_ENTRIES), emptyTableSection('/Prev {prev} /XRefStm {prev}')),
      'application/pdf',
    ],
    [
      'a pdf whose incremental update lists its own entries and the table before it',
      pdfWithUpdates(
        xrefTableSection(XREF_ENTRIES),
        xrefTableSection('0 1\n0000000000 65535 f \n', 'trailer\n<< /Size 2 /Root 1 0 R /Prev {prev} >>\n'),
      ),
      'application/pdf',
    ],
    [
      'a pdf whose empty last table points at an xref stream',
      pdfWithUpdates(pdfStreamSection(XREF_STREAM_DICTIONARY), emptyTableSection('/XRefStm {prev}')),
      'application/pdf',
    ],
    [
      'a pdf whose empty tables chain through as many sections as are followed',
      pdfWithUpdates(
        xrefTableSection(XREF_ENTRIES),
        ...Array.from({ length: 7 }, () => emptyTableSection('/Prev {prev}')),
      ),
      'application/pdf',
    ],
  ])('accepts %s', (_name, bytes, contentType) => {
    expect(detectAttachment(bytes, {})).toEqual({ status: 'ok', contentType });
  });

  test.each([1_024, 262_144, 262_145, 6 * 1_048_576])('the size-limit fixtures are valid files at %i bytes', (size) => {
    const png = sizedPng(Math.max(size, PNG_1X1.length + 12));
    const pdf = sizedPdf(Math.max(size, PDF_MINIMAL.length + 12));
    expect(detectAttachment(png, {})).toEqual({ status: 'ok', contentType: 'image/png' });
    expect(detectAttachment(pdf, {})).toEqual({ status: 'ok', contentType: 'application/pdf' });
    expect([png.length, pdf.length]).toEqual([
      Math.max(size, PNG_1X1.length + 12),
      Math.max(size, PDF_MINIMAL.length + 12),
    ]);
  });

  test.concurrent('a file a few bytes short of its declared structure is refused in linear time', () => {
    const started = performance.now();
    const hostile = bytesOf(PNG_1X1.slice(0, 33), new Array<number>(2_000_000).fill(0x49));
    expect(detectAttachment(hostile, {})).toEqual({ status: 'malformed' });
    const noEnd = bytesOf(JPEG_SOI_APP0, JPEG_FRAME, JPEG_SCAN.slice(0, 10), new Array<number>(2_000_000).fill(0xff));
    expect(detectAttachment(noEnd, {})).toEqual({ status: 'malformed' });
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('sanitizeFileName', () => {
  test.each([
    ['screenshot.png', 'screenshot.png'],
    ['  spaced   out  name.png  ', 'spaced out name.png'],
    ['/etc/passwd', 'passwd'],
    ['C:\\Users\\someone\\shot.png', 'shot.png'],
    ['..\\..\\up.png', 'up.png'],
    ['.hidden.png', 'hidden.png'],
    ['tab\tand\nnewline.png', 'tab_and_newline.png'],
    ['semi;colon&<tag>.png', 'semi_colon__tag_.png'],
    ['bidi\u202Egnp.exe', 'bidi_gnp.exe'],
    ['ümlaut-ß.png', 'ümlaut-ß.png'],
  ])('%j becomes %j', (raw, expected) => {
    expect(sanitizeFileName(raw)).toBe(expected);
  });

  test.each(['', '   ', '...', '/', '\\', '\u0000'])('%j has no usable name', (raw) => {
    expect(sanitizeFileName(raw)).toBeNull();
  });

  test.concurrent('is at most 120 characters and keeps the extension', () => {
    const name = sanitizeFileName(`${'a'.repeat(300)}.png`);
    expect(name?.length).toBe(120);
    expect(name?.endsWith('.png')).toBe(true);
  });
});

describe('nameWithExtension', () => {
  test.concurrent('keeps an extension that belongs to the detected type', () => {
    expect(nameWithExtension('shot.png', 'image/png')).toBe('shot.png');
    expect(nameWithExtension('shot.JPEG', 'image/jpeg')).toBe('shot.JPEG');
  });

  test.concurrent('adds the canonical extension when the name has none that belongs to the type', () => {
    expect(nameWithExtension('shot', 'image/png')).toBe('shot.png');
    expect(nameWithExtension('shot.svg', 'image/png')).toBe('shot.svg.png');
    expect(nameWithExtension('report.final', 'application/pdf')).toBe('report.final.pdf');
  });

  test.concurrent('stays within 120 characters', () => {
    expect(nameWithExtension('a'.repeat(120), 'image/webp').length).toBe(120);
    expect(nameWithExtension('a'.repeat(120), 'image/webp').endsWith('.webp')).toBe(true);
  });
});

describe('decodeBase64', () => {
  test.concurrent('decodes canonical padded base64 to the original bytes', () => {
    for (const bytes of [
      PNG_1X1,
      PDF_MINIMAL,
      Uint8Array.from([1]),
      Uint8Array.from([1, 2]),
      Uint8Array.from([1, 2, 3]),
    ]) {
      const decoded = decodeBase64(Buffer.from(bytes).toString('base64'), 1_000);
      expect(decoded).toEqual({ status: 'ok', bytes: expect.anything() });
      expect(decoded.status === 'ok' ? Array.from(decoded.bytes) : []).toEqual(Array.from(bytes));
    }
  });

  test.concurrent('an empty text decodes to no bytes', () => {
    const decoded = decodeBase64('', 10);
    expect(decoded.status === 'ok' ? decoded.bytes.byteLength : -1).toBe(0);
  });

  test.each<[string, string]>([
    ['whitespace inside', 'AAEC AwQF'],
    ['a line break', 'AAEC\nAwQF'],
    ['the url-safe alphabet', 'AA-_AwQF'],
    ['no padding where it is needed', 'AAECAw'],
    ['three padding characters', 'AAECA==='],
    ['padding in the middle', 'AA==AwQF'],
    ['a length that is not a multiple of four', 'AAECA'],
    ['a character outside ASCII', 'AAE\u00e9AwQF'],
    ['a data url prefix', 'data:image/png;base64,AAECAwQF'],
  ])('refuses %s as invalid_base64 without decoding', (_name, text) => {
    expect(decodeBase64(text, 1_000)).toEqual({ status: 'invalid_base64' });
  });

  test.concurrent('measures the decoded size from the text before decoding it', () => {
    const exact = Buffer.from(new Uint8Array(30)).toString('base64');
    expect(decodeBase64(exact, 30).status).toBe('ok');
    expect(decodeBase64(exact, 29)).toEqual({ status: 'payload_too_large' });
    const padded = Buffer.from(new Uint8Array(29)).toString('base64');
    expect(decodeBase64(padded, 29).status).toBe('ok');
    expect(decodeBase64(padded, 28)).toEqual({ status: 'payload_too_large' });
    expect(decodeBase64('!'.repeat(40), 3)).toEqual({ status: 'payload_too_large' });
  });

  test.concurrent('refuses a long run of padding that ends in another character in linear time', () => {
    const hostile = `${'='.repeat(99_999)}A`;
    const started = performance.now();
    expect(decodeBase64(hostile, 10 * 1_048_576)).toEqual({ status: 'invalid_base64' });
    expect(decodeBase64(hostile, 1_000)).toEqual({ status: 'payload_too_large' });
    expect(decodeBase64('='.repeat(100_000), 10 * 1_048_576)).toEqual({ status: 'invalid_base64' });
    expect(performance.now() - started).toBeLessThan(250);
  });

  test.concurrent('rejects text longer than any file of the limit can encode to before it reads one character', () => {
    expect(decodeBase64(`${'='.repeat(99_999)}A`, 3)).toEqual({ status: 'payload_too_large' });
    expect(decodeBase64('AAAAAAAA', 5)).toEqual({ status: 'payload_too_large' });
    expect(decodeBase64('AAAAAAAA', 6).status).toBe('ok');
  });

  test.concurrent('looks at no more than two trailing characters for padding', () => {
    const bytesOf = (text: string): number[] | string => {
      const decoded = decodeBase64(text, 10);
      return decoded.status === 'ok' ? Array.from(decoded.bytes) : decoded.status;
    };
    expect(bytesOf('AAE=')).toEqual([0, 1]);
    expect(bytesOf('AA==')).toEqual([0]);
    expect(decodeBase64('A===', 10)).toEqual({ status: 'invalid_base64' });
    expect(decodeBase64('====', 10)).toEqual({ status: 'invalid_base64' });
    expect(decodeBase64('AA=A', 10)).toEqual({ status: 'invalid_base64' });
  });
});
