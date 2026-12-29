const TRAILING_TOLERANCE = 16;
const PDF_HTML_WINDOW = 1_024;
const PDF_TAIL_WINDOW = 1_024;
const PDF_HEADER_LENGTH = 8;
const PDF_VERSION = /^\d\.\d$/;
const PDF_TRAILER = /^startxref\s+(\d{1,10})\s+%%EOF\s*$/;
const PDF_ACTIVE_CONTENT = ['<html', '<script', '<svg'] as const;
const PDF_DICTIONARY_WINDOW = 65_536;
const PDF_SPACE = /(?:\s|%[^\r\n]*)*/y;
const PDF_SUBSECTION = /(\d{1,10})[ \t]+(\d{1,10})(?=\s)/y;
const PDF_XREF_ENTRY = /\s*\d{10}\s+\d{5}\s+[nf](?![A-Za-z0-9])/y;
const PDF_OBJECT_HEADER = /\d{1,10}\s+\d{1,5}\s+obj/y;
const PDF_STREAM_START = /stream\r?\n/y;
const PDF_DICTIONARY_TOKEN = /<<|>>|<[^<>]*>|%[^\r\n]*|[^<>()%]+/y;
const PDF_SIZE_ENTRY = /\/Size\s+\d/u;
const PDF_ROOT_ENTRY = /\/Root\s+\d+\s+\d+\s+R(?![A-Za-z0-9])/u;
const PDF_EARLIER_SECTION = /\/(?:Prev|XRefStm)(?![A-Za-z0-9])(?:\s+(\d{1,10})(?![\d.]))?/gu;
const PDF_EARLIER_SECTION_LIMIT = 8;
const PDF_OBJECT_END = /endobj(?![A-Za-z0-9])/y;
const PDF_XREF_STREAM_ENTRIES = [
  /\/Type\s*\/XRef(?![A-Za-z0-9])/u,
  PDF_SIZE_ENTRY,
  PDF_ROOT_ENTRY,
  /\/W\s*\[\s*\d+\s+\d+\s+\d+\s*\]/u,
  /\/Length\s+\d/u,
];

const PNG_SIGNATURE_LENGTH = 8;
const PNG_CHUNK_OVERHEAD = 12;
const PNG_HEADER_LENGTH = 13;
const PNG_MAX_DIMENSION = 0x7fffffff;
const PNG_CRITICAL = ['IHDR', 'PLTE', 'IDAT', 'IEND'];
const PNG_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

const WEBP_IMAGE_CHUNKS = ['VP8 ', 'VP8L', 'ANMF'];
const WEBP_FIRST_CHUNKS = ['VP8 ', 'VP8L', 'VP8X'];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, from: number, to: number): number {
  let value = 0xffffffff;
  for (let at = from; at < to; at += 1) value = (CRC_TABLE[(value ^ (bytes[at] ?? 0)) & 0xff] ?? 0) ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

const byteAt = (bytes: Uint8Array, at: number): number => bytes[at] ?? 0;

function bigEndian16(bytes: Uint8Array, at: number): number {
  return byteAt(bytes, at) * 0x100 + byteAt(bytes, at + 1);
}

function bigEndian32(bytes: Uint8Array, at: number): number {
  return bigEndian16(bytes, at) * 0x10000 + bigEndian16(bytes, at + 2);
}

function littleEndian16(bytes: Uint8Array, at: number): number {
  return byteAt(bytes, at) + byteAt(bytes, at + 1) * 0x100;
}

function littleEndian32(bytes: Uint8Array, at: number): number {
  return littleEndian16(bytes, at) + littleEndian16(bytes, at + 2) * 0x10000;
}

function latin1(bytes: Uint8Array, from: number, to: number): string {
  let out = '';
  for (let at = from; at < Math.min(to, bytes.length); at += 1) out += String.fromCharCode(byteAt(bytes, at));
  return out;
}

function endsWithPadding(bytes: Uint8Array, from: number): boolean {
  if (bytes.length - from > TRAILING_TOLERANCE) return false;
  for (let at = from; at < bytes.length; at += 1) {
    const value = byteAt(bytes, at);
    if (value !== 0 && value !== 0x09 && value !== 0x0a && value !== 0x0d && value !== 0x20) return false;
  }
  return true;
}

function isAsciiLetters(text: string): boolean {
  return /^[A-Za-z]{4}$/u.test(text);
}

function validPngHeader(bytes: Uint8Array, at: number): boolean {
  const width = bigEndian32(bytes, at);
  const height = bigEndian32(bytes, at + 4);
  const depth = byteAt(bytes, at + 8);
  const colorType = byteAt(bytes, at + 9);
  return (
    width > 0 &&
    width <= PNG_MAX_DIMENSION &&
    height > 0 &&
    height <= PNG_MAX_DIMENSION &&
    (PNG_DEPTHS[colorType]?.includes(depth) ?? false) &&
    byteAt(bytes, at + 10) === 0 &&
    byteAt(bytes, at + 11) === 0 &&
    byteAt(bytes, at + 12) <= 1
  );
}

export function wellFormedPng(bytes: Uint8Array): boolean {
  let at = PNG_SIGNATURE_LENGTH;
  let first = true;
  let data: 'before' | 'in' | 'after' = 'before';
  while (at + PNG_CHUNK_OVERHEAD <= bytes.length) {
    const length = bigEndian32(bytes, at);
    if (length > bytes.length - at - PNG_CHUNK_OVERHEAD) return false;
    const type = latin1(bytes, at + 4, at + 8);
    if (!isAsciiLetters(type)) return false;
    const bodyEnd = at + 8 + length;
    if (crc32(bytes, at + 4, bodyEnd) !== bigEndian32(bytes, bodyEnd)) return false;
    if (first) {
      if (type !== 'IHDR' || length !== PNG_HEADER_LENGTH || !validPngHeader(bytes, at + 8)) return false;
      first = false;
    } else if (type === 'IHDR') {
      return false;
    }
    if (type === 'IDAT') {
      if (data === 'after') return false;
      data = 'in';
    } else if (data === 'in') {
      data = 'after';
    }
    if (type === 'IEND') return length === 0 && data !== 'before' && endsWithPadding(bytes, bodyEnd + 4);
    const critical = byteAt(bytes, at + 4) < 0x61;
    if (critical && !PNG_CRITICAL.includes(type)) return false;
    at = bodyEnd + 4;
  }
  return false;
}

const JPEG_SOI = 0xd8;
const JPEG_EOI = 0xd9;
const JPEG_SOS = 0xda;
const JPEG_FILL = 0xff;

function isJpegFrameMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

export function wellFormedJpeg(bytes: Uint8Array): boolean {
  if (byteAt(bytes, 0) !== JPEG_FILL || byteAt(bytes, 1) !== JPEG_SOI) return false;
  let at = 2;
  let frame = false;
  let scans = 0;
  while (at < bytes.length) {
    if (byteAt(bytes, at) !== JPEG_FILL) return false;
    while (byteAt(bytes, at + 1) === JPEG_FILL && at + 1 < bytes.length) at += 1;
    const marker = bytes[at + 1];
    if (marker === undefined) return false;
    at += 2;
    if (marker === JPEG_EOI) return frame && scans > 0 && endsWithPadding(bytes, at);
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= JPEG_SOI)) return false;
    const length = bigEndian16(bytes, at);
    if (length < 2 || at + length > bytes.length) return false;
    if (isJpegFrameMarker(marker)) {
      if (frame || length < 8 || bigEndian16(bytes, at + 3) === 0 || bigEndian16(bytes, at + 5) === 0) return false;
      frame = true;
    }
    at += length;
    if (marker !== JPEG_SOS) continue;
    if (!frame) return false;
    scans += 1;
    while (at < bytes.length) {
      if (byteAt(bytes, at) !== JPEG_FILL) {
        at += 1;
        continue;
      }
      const next = byteAt(bytes, at + 1);
      if (next === 0x00 || (next >= 0xd0 && next < JPEG_SOI)) at += 2;
      else if (next === JPEG_FILL) at += 1;
      else break;
    }
  }
  return false;
}

function skipGifSubBlocks(bytes: Uint8Array, from: number): number | null {
  let at = from;
  while (at < bytes.length) {
    const size = byteAt(bytes, at);
    at += 1 + size;
    if (size === 0) return at <= bytes.length ? at : null;
  }
  return null;
}

function gifColorTableBytes(flags: number): number {
  return (flags & 0x80) === 0 ? 0 : 3 * 2 ** ((flags & 0x07) + 1);
}

export function wellFormedGif(bytes: Uint8Array): boolean {
  if (bytes.length < 14 || littleEndian16(bytes, 6) === 0 || littleEndian16(bytes, 8) === 0) return false;
  let at = 13 + gifColorTableBytes(byteAt(bytes, 10));
  let images = 0;
  while (at < bytes.length) {
    const block = byteAt(bytes, at);
    if (block === 0x3b) return images > 0 && endsWithPadding(bytes, at + 1);
    if (block === 0x21) {
      const after = skipGifSubBlocks(bytes, at + 2);
      if (after === null) return false;
      at = after;
    } else if (block === 0x2c) {
      if (at + 10 > bytes.length || littleEndian16(bytes, at + 5) === 0 || littleEndian16(bytes, at + 7) === 0) {
        return false;
      }
      const dataAt = at + 10 + gifColorTableBytes(byteAt(bytes, at + 9));
      const minimumCodeSize = bytes[dataAt];
      if (minimumCodeSize === undefined || minimumCodeSize < 1 || minimumCodeSize > 8) return false;
      if (byteAt(bytes, dataAt + 1) === 0) return false;
      const after = skipGifSubBlocks(bytes, dataAt + 1);
      if (after === null) return false;
      images += 1;
      at = after;
    } else {
      return false;
    }
  }
  return false;
}

function validWebpImage(bytes: Uint8Array, type: string, at: number, size: number): boolean {
  if (type === 'VP8L') return size >= 5 && byteAt(bytes, at) === 0x2f;
  if (type === 'VP8 ') {
    return (
      size >= 10 &&
      (byteAt(bytes, at) & 1) === 0 &&
      byteAt(bytes, at + 3) === 0x9d &&
      byteAt(bytes, at + 4) === 0x01 &&
      byteAt(bytes, at + 5) === 0x2a &&
      (littleEndian16(bytes, at + 6) & 0x3fff) > 0 &&
      (littleEndian16(bytes, at + 8) & 0x3fff) > 0
    );
  }
  if (type === 'VP8X') return size >= 10;
  return true;
}

export function wellFormedWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 20 || littleEndian32(bytes, 4) + 8 !== bytes.length) return false;
  let at = 12;
  let image = false;
  let first = true;
  while (at + 8 <= bytes.length) {
    const type = latin1(bytes, at, at + 4);
    const size = littleEndian32(bytes, at + 4);
    const next = at + 8 + size + (size & 1);
    if (next > bytes.length) return false;
    if (first && !WEBP_FIRST_CHUNKS.includes(type)) return false;
    first = false;
    if (!validWebpImage(bytes, type, at + 8, size)) return false;
    if (WEBP_IMAGE_CHUNKS.includes(type)) image = true;
    at = next;
  }
  return at === bytes.length && image;
}

function isPdfWhitespace(value: number): boolean {
  return value === 0x00 || value === 0x09 || value === 0x0a || value === 0x0c || value === 0x0d || value === 0x20;
}

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

const pdfSpaceEnd = (text: string, at: number): number => at + (matchAt(PDF_SPACE, text, at)?.[0].length ?? 0);

function pdfStringEnd(text: string, from: number, limit: number): number | null {
  let open = 0;
  for (let at = from; at < limit; at += 1) {
    const value = text[at];
    if (value === '\\') at += 1;
    else if (value === '(') open += 1;
    else if (value === ')') {
      open -= 1;
      if (open === 0) return at + 1;
    }
  }
  return null;
}

function pdfDictionary(text: string, from: number): { body: string; end: number } | null {
  if (!text.startsWith('<<', from)) return null;
  const limit = Math.min(text.length, from + PDF_DICTIONARY_WINDOW);
  let depth = 0;
  let body = '';
  let at = from;
  while (at < limit) {
    if (text[at] === '(') {
      const after = pdfStringEnd(text, at, limit);
      if (after === null) return null;
      body += ' ';
      at = after;
      continue;
    }
    const token = matchAt(PDF_DICTIONARY_TOKEN, text, at)?.[0];
    if (token === undefined) return null;
    at += token.length;
    if (token === '<<') depth += 1;
    else if (token === '>>') {
      depth -= 1;
      if (depth === 0) return { body, end: at };
    } else if (!token.startsWith('<') && !token.startsWith('%')) body += token;
  }
  return null;
}

type PdfXrefSection = { listsEntries: boolean; earlier: readonly number[] };

function pdfEarlierOffsets(trailer: string): number[] | null {
  const offsets: number[] = [];
  for (const key of trailer.matchAll(PDF_EARLIER_SECTION)) {
    if (key[1] === undefined) return null;
    offsets.push(Number(key[1]));
  }
  return offsets;
}

function pdfXrefTable(section: string): PdfXrefSection | null {
  if (!/^xref\s/u.test(section)) return null;
  let at = pdfSpaceEnd(section, 'xref'.length);
  let subsections = 0;
  let listed = 0;
  while (!section.startsWith('trailer', at)) {
    const header = matchAt(PDF_SUBSECTION, section, at);
    if (header === null) return null;
    at += header[0].length;
    const announced = Number(header[2]);
    for (let entry = 0; entry < announced; entry += 1) {
      const line = matchAt(PDF_XREF_ENTRY, section, at);
      if (line === null) return null;
      at += line[0].length;
    }
    subsections += 1;
    listed += announced;
    at = pdfSpaceEnd(section, at);
  }
  const trailer = pdfDictionary(section, pdfSpaceEnd(section, at + 'trailer'.length));
  if (subsections === 0 || trailer === null) return null;
  if (!PDF_SIZE_ENTRY.test(trailer.body) || !PDF_ROOT_ENTRY.test(trailer.body)) return null;
  if (listed > 0) return { listsEntries: true, earlier: [] };
  const earlier = pdfEarlierOffsets(trailer.body);
  return earlier === null ? null : { listsEntries: false, earlier };
}

function pdfXrefStream(section: string): PdfXrefSection | null {
  const object = matchAt(PDF_OBJECT_HEADER, section, 0);
  if (object === null) return null;
  const dictionary = pdfDictionary(section, pdfSpaceEnd(section, object[0].length));
  if (dictionary === null || !PDF_XREF_STREAM_ENTRIES.every((entry) => entry.test(dictionary.body))) return null;
  const opening = matchAt(PDF_STREAM_START, section, pdfSpaceEnd(section, dictionary.end));
  if (opening === null) return null;
  const from = opening.index + opening[0].length;
  const closing = section.indexOf('endstream', from);
  if (closing <= from || section.slice(from, closing).replace(/\r?\n$|\r$/u, '') === '') return null;
  if (matchAt(PDF_OBJECT_END, section, pdfSpaceEnd(section, closing + 'endstream'.length)) === null) return null;
  return { listsEntries: true, earlier: [] };
}

function pdfSectionStart(text: string, offset: number): number {
  let at = offset;
  while (at < text.length && isPdfWhitespace(text.charCodeAt(at))) at += 1;
  return at;
}

function pdfSectionUsable(text: string, start: number, seen: Set<number>): boolean {
  if (seen.has(start)) return true;
  if (seen.size >= PDF_EARLIER_SECTION_LIMIT) return false;
  seen.add(start);
  const section = text.slice(start);
  const parsed = section.startsWith('xref') ? pdfXrefTable(section) : pdfXrefStream(section);
  if (parsed === null) return false;
  if (parsed.listsEntries) return true;
  return (
    parsed.earlier.length > 0 &&
    parsed.earlier.every((offset) => {
      const earlier = pdfSectionStart(text, offset);
      return offset >= PDF_HEADER_LENGTH && earlier < start && pdfSectionUsable(text, earlier, seen);
    })
  );
}

export function wellFormedPdf(bytes: Uint8Array): boolean {
  if (!PDF_VERSION.test(latin1(bytes, 5, PDF_HEADER_LENGTH))) return false;
  if (!isPdfWhitespace(byteAt(bytes, PDF_HEADER_LENGTH)) && byteAt(bytes, PDF_HEADER_LENGTH) !== 0x25) return false;
  const opening = latin1(bytes, PDF_HEADER_LENGTH, PDF_HEADER_LENGTH + PDF_HTML_WINDOW).toLowerCase();
  if (PDF_ACTIVE_CONTENT.some((marker) => opening.includes(marker))) return false;
  const tail = latin1(bytes, Math.max(0, bytes.length - PDF_TAIL_WINDOW), bytes.length);
  const keyword = tail.lastIndexOf('startxref');
  if (keyword < 0) return false;
  const trailer = PDF_TRAILER.exec(tail.slice(keyword));
  if (trailer === null) return false;
  const offset = Number(trailer[1]);
  const keywordAt = bytes.length - tail.length + keyword;
  if (offset < PDF_HEADER_LENGTH || offset >= keywordAt) return false;
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1', 0, keywordAt);
  return pdfSectionUsable(text, pdfSectionStart(text, offset), new Set());
}

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });
const TAB = 0x09;
const LINE_FEED = 0x0a;
const FORM_FEED = 0x0c;
const CARRIAGE_RETURN = 0x0d;
const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;
const TEXT_CONTROLS = new Set([TAB, LINE_FEED, FORM_FEED, CARRIAGE_RETURN]);

export function wellFormedText(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = TEXT_DECODER.decode(bytes);
  } catch {
    return false;
  }
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === DELETE || (code < FIRST_PRINTABLE && !TEXT_CONTROLS.has(code))) return false;
  }
  return true;
}
