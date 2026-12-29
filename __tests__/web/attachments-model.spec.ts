import type { ApiError, Attachment } from '@web/api.ts';
import {
  ATTACHMENT_ACCEPT,
  attachmentHref,
  canvasScale,
  checkUpload,
  describeAttachmentError,
  isAttachmentsDisabled,
  isImage,
  limitsSentence,
  MAX_CANVAS_PIXELS,
  MAX_PREVIEW_PAGES,
  MAX_TEXT_PREVIEW_BYTES,
  mediaHost,
  PREVIEW_CONTENT_SECURITY_POLICY,
  PREVIEW_FORBIDDEN_ATTRIBUTES,
  PREVIEW_FORBIDDEN_TAGS,
  pagesToRender,
  parseA2uiMessages,
  previewDocument,
  previewKindOf,
  textTooLargeToPreview,
  uploadFailure,
  wrongContent,
} from '@web/attachments-model.ts';
import { describe, expect, test } from 'vitest';

const LIMITS = { maxBytes: 10_485_760, perTicket: 20 };

const failed = (code: string, status = 400): ApiError => ({ kind: 'request_failed', status, code });

describe('checkUpload', () => {
  const png = { name: 'screenshot.png', size: 2_048, type: 'image/png' };

  test.concurrent(
    'accepts each type the desk stores, by declared type or by extension when the browser sends none',
    () => {
      expect(checkUpload(png, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'report.PDF', size: 10, type: 'application/pdf' }, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'photo.jpeg', size: 10, type: '' }, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'photo.webp', size: 10, type: 'application/octet-stream' }, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'notes.md', size: 10, type: 'text/markdown' }, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'notes.markdown', size: 10, type: '' }, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'notes.md', size: 10, type: 'text/plain' }, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'report.htm', size: 10, type: 'text/html' }, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'checkout.a2ui.json', size: 10, type: 'application/json' }, LIMITS, 0)).toBeNull();
      expect(checkUpload({ name: 'checkout.a2ui', size: 10, type: '' }, LIMITS, 0)).toBeNull();
    },
  );

  test.each<[string, { name: string; size: number; type: string }, number, string]>([
    ['an empty file', { ...png, size: 0 }, 0, 'The file is empty.'],
    ['a file over the size limit', { ...png, size: 12_582_912 }, 0, 'Too large: 12 MB. The limit is 10 MB.'],
    [
      'a svg',
      { name: 'logo.svg', size: 10, type: 'image/svg+xml' },
      0,
      'Only PNG, JPEG, GIF, WEBP, PDF, Markdown, HTML, A2UI.',
    ],
    [
      'a plain text file',
      { name: 'notes.txt', size: 10, type: 'text/plain' },
      0,
      'Only PNG, JPEG, GIF, WEBP, PDF, Markdown, HTML, A2UI.',
    ],
    [
      'a document without a known extension',
      { name: 'notes', size: 10, type: '' },
      0,
      'Only PNG, JPEG, GIF, WEBP, PDF, Markdown, HTML, A2UI.',
    ],
    ['a full ticket', png, 20, 'A ticket holds at most 20 files. Remove 1 first.'],
  ])('refuses %s before sending it', (_name, file, count, message) => {
    expect(checkUpload(file, LIMITS, count)).toBe(message);
  });

  test.concurrent('a file of exactly the limit passes into the last free slot and one byte more does not', () => {
    expect(checkUpload({ ...png, size: LIMITS.maxBytes }, LIMITS, 19)).toBeNull();
    expect(checkUpload({ ...png, size: LIMITS.maxBytes + 1 }, LIMITS, 19)).not.toBeNull();
  });
});

describe('describeAttachmentError', () => {
  test.each<[string, string]>([
    ['attachments_disabled', 'This desk stores no files.'],
    ['confirmation_required', 'Confirm it shows test data or is redacted.'],
    ['payload_too_large', 'Too large. The limit is 10 MB.'],
    ['attachment_empty', 'The file is empty.'],
    ['attachment_type_refused', 'Only PNG, JPEG, GIF, WEBP, PDF, Markdown, HTML, A2UI.'],
    ['attachment_type_mismatch', 'The content does not match the file name. Rename it or pick another file.'],
    ['attachment_malformed', 'The file is damaged.'],
    ['attachment_limit_reached', 'A ticket holds at most 20 files. Remove 1 first.'],
    ['attachment_storage_unavailable', 'The file store did not answer. Try again in a moment.'],
    ['attachment_unavailable', 'The file store did not answer. Try again in a moment.'],
    ['attachments_busy', 'The desk is handling other uploads right now. Try again in a few seconds.'],
    ['attachment_missing', 'The file is gone from the store. Remove it and add it again.'],
    ['attachment_not_found', 'This file is gone. Reload the page.'],
    ['attachment_integrity', 'The stored file does not match what was uploaded. Remove it and add it again.'],
    ['ticket_not_found', 'This ticket is gone.'],
  ])('%s is explained in words', (code, message) => {
    expect(describeAttachmentError(failed(code), LIMITS)).toBe(message);
  });

  test.concurrent('without limits the size and count messages stay general', () => {
    expect(describeAttachmentError(failed('payload_too_large', 413), null)).toBe('The file is too large.');
    expect(describeAttachmentError(failed('attachment_limit_reached', 409), null)).toBe(
      'The ticket holds as many files as allowed.',
    );
  });

  test.concurrent('an unknown code and the transport failures fall back to the shared wording', () => {
    expect(describeAttachmentError(failed('surprise', 500), LIMITS)).toBe('The desk made a mistake. Try again.');
    expect(describeAttachmentError({ kind: 'network' }, LIMITS)).toContain('The desk does not answer.');
    expect(describeAttachmentError({ kind: 'unauthorized' }, LIMITS)).toBe('You are signed out.');
  });

  test.concurrent('only attachments_disabled switches the section off', () => {
    expect(isAttachmentsDisabled(failed('attachments_disabled', 503))).toBe(true);
    expect(isAttachmentsDisabled(failed('attachment_storage_unavailable', 503))).toBe(false);
    expect(isAttachmentsDisabled({ kind: 'network' })).toBe(false);
  });
});

describe('what the section shows of an attachment', () => {
  const base: Attachment = {
    id: 'a1',
    fileName: 'screenshot.png',
    contentType: 'image/png',
    sizeBytes: 1,
    uploadedBy: { userId: 'u1', handle: 'bob' },
    createdAt: '2026-12-14T10:00:00Z',
  };

  test.concurrent('images get a thumbnail, and a pdf, markdown or html file a preview instead', () => {
    expect(isImage(base.contentType)).toBe(true);
    expect(previewKindOf(base.contentType)).toBeNull();
    expect(isImage('application/pdf')).toBe(false);
    expect(previewKindOf('application/pdf')).toBe('pdf');
    expect(isImage('text/markdown')).toBe(false);
    expect(previewKindOf('text/markdown')).toBe('markdown');
    expect(isImage('text/html')).toBe(false);
    expect(previewKindOf('text/html')).toBe('html');
    expect(previewKindOf('application/a2ui+json')).toBe('a2ui');
  });

  test.concurrent('the link of a file is the same-origin route, with the key and id encoded', () => {
    expect(attachmentHref('DESK-12', 'a/1 b')).toBe('/api/tickets/DESK-12/attachments/a%2F1%20b');
  });

  test.concurrent('the file picker offers exactly the stored types', () => {
    expect(ATTACHMENT_ACCEPT.split(',')).toEqual([
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'application/pdf',
      'text/markdown',
      'text/html',
      'application/a2ui+json',
      '.md',
      '.markdown',
      '.html',
      '.htm',
      '.a2ui.json',
      '.a2ui',
    ]);
  });
});

describe('an A2UI prototype', () => {
  test.concurrent('a refusal with problems names each message in words and never more than three', () => {
    const error: ApiError = {
      kind: 'request_failed',
      status: 422,
      code: 'attachment_malformed',
      detail: {
        problems: [
          { index: 0, reason: 'version' },
          { index: 3, reason: 'component_type' },
          { index: null, reason: 'no_root' },
          { index: 7, reason: 'surface_unknown' },
        ],
      },
    };
    expect(describeAttachmentError(error, LIMITS)).toBe(
      'Message 1: not A2UI version 1.0. Message 4: a component outside the basic catalog. It has no component with the id root. 1 more.',
    );
  });

  test.concurrent('a property the renderer refuses is named by where it sits', () => {
    const error: ApiError = {
      kind: 'request_failed',
      status: 422,
      code: 'attachment_malformed',
      detail: { problems: [{ index: 1, reason: 'invalid_component', path: '/components/2/variant' }] },
    };
    expect(describeAttachmentError(error, LIMITS)).toBe(
      'Message 2: a property the catalog does not allow (/components/2/variant).',
    );
  });

  test.concurrent('a plain malformed file keeps the general sentence', () => {
    expect(describeAttachmentError(failed('attachment_malformed', 422), LIMITS)).toBe('The file is damaged.');
  });

  test.concurrent.each([
    ['not_json', 'It is not valid JSON.'],
    ['not_a_list', 'It is not a list of A2UI messages.'],
    ['no_messages', 'It has no message.'],
    ['too_many_messages', 'It has too many messages.'],
    ['too_large', 'It is larger than 256 KiB.'],
  ])('a refusal of the whole file says why once: %s', (reason, said) => {
    const error: ApiError = {
      kind: 'request_failed',
      status: 422,
      code: 'attachment_malformed',
      detail: { problems: [{ index: null, reason }] },
    };

    expect(describeAttachmentError(error, LIMITS)).toBe(said);
  });

  test.concurrent('remote media is named by its host only', () => {
    expect(mediaHost('https://cdn.example.com/a/b.png?user=1')).toBe('from cdn.example.com');
    expect(mediaHost('not a url')).toBe('with an address the desk cannot read');
    expect(mediaHost(undefined)).toBe('with no address');
  });

  test.concurrent('the messages are read as JSON and anything else is refused', () => {
    expect(parseA2uiMessages('[{"version":"1.0"}]')).toEqual({ ok: true, messages: [{ version: '1.0' }] });
    expect(parseA2uiMessages('[{')).toEqual({ ok: false });
  });
});

describe('the preview of a text document', () => {
  const policyMeta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CONTENT_SECURITY_POLICY}">`;

  test.concurrent('the preview policy allows no script, no remote load and no form', () => {
    expect(PREVIEW_CONTENT_SECURITY_POLICY).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
    );
  });

  test.concurrent('rendered markdown goes into a body after the policy and the reading style', () => {
    const html = previewDocument('markdown', '<h1>Title</h1>', 'body{margin:0}');
    expect(html.startsWith(`<!doctype html>${policyMeta}`)).toBe(true);
    expect(html.indexOf('<style>')).toBeLessThan(html.indexOf('<body><h1>Title</h1></body>'));
  });

  test.concurrent('the safe markdown drops every element and attribute that loads or styles from elsewhere', () => {
    expect(PREVIEW_FORBIDDEN_TAGS).toEqual(
      expect.arrayContaining(['img', 'video', 'audio', 'iframe', 'svg', 'style', 'link', 'form']),
    );
    expect(PREVIEW_FORBIDDEN_ATTRIBUTES).toEqual(expect.arrayContaining(['style', 'srcset', 'background', 'poster']));
  });

  test.concurrent('a text file over the preview limit is offered as a download only', () => {
    expect(textTooLargeToPreview(MAX_TEXT_PREVIEW_BYTES)).toBe(false);
    expect(textTooLargeToPreview(MAX_TEXT_PREVIEW_BYTES + 1)).toBe(true);
  });

  test.concurrent('a pdf page is drawn sharp at the dialog width but never above the pixel budget', () => {
    const a4 = { width: 595, height: 842 };
    expect(canvasScale(a4, 976, 2)).toBeCloseTo((976 / 595) * 2);
    const tall = { width: 100, height: 1640 };
    const scale = canvasScale(tall, 976, 2);
    expect(tall.width * tall.height * scale * scale).toBeLessThanOrEqual(MAX_CANVAS_PIXELS + 1);
  });

  test.concurrent('an html file keeps its markup but comes after the policy, so the policy governs it', () => {
    const page = '<!doctype html><html><body><h1>Report</h1><script>alert(1)</script></body></html>';
    const html = previewDocument('html', page);
    expect(html.indexOf(policyMeta)).toBeLessThan(html.indexOf(page));
    expect(html.endsWith(page)).toBe(true);
  });

  test.concurrent('a long pdf shows its first pages and says how many are left out', () => {
    expect(pagesToRender(3)).toEqual({ pages: [1, 2, 3], hidden: 0 });
    expect(pagesToRender(MAX_PREVIEW_PAGES).pages).toHaveLength(MAX_PREVIEW_PAGES);
    expect(pagesToRender(MAX_PREVIEW_PAGES).hidden).toBe(0);
    expect(pagesToRender(MAX_PREVIEW_PAGES + 5).pages.at(-1)).toBe(MAX_PREVIEW_PAGES);
    expect(pagesToRender(MAX_PREVIEW_PAGES + 5).hidden).toBe(5);
  });
});

describe('what the desk says before and after a file goes up', () => {
  test.concurrent('the limits stand beside the paperclip, with the numbers of the desk', () => {
    expect(limitsSentence(LIMITS)).toBe('Up to 10 MB each, 20 on a ticket.');
    expect(limitsSentence({ maxBytes: 2_097_152, perTicket: 5 })).toBe('Up to 2 MB each, 5 on a ticket.');
  });

  test.concurrent.each<[string, ApiError, boolean]>([
    ['the desk does not answer', { kind: 'network' }, true],
    ['the session ended', { kind: 'unauthorized' }, true],
    ['the desk made a mistake', failed('internal', 500), true],
    ['the store does not answer', failed('attachment_storage_unavailable', 503), true],
    ['other uploads are running', failed('attachments_busy', 503), true],
    ['too many requests', failed('rate_limited', 429), true],
    ['the file is damaged', failed('attachment_malformed', 422), false],
    ['the content is another type', failed('attachment_type_mismatch', 415), false],
    ['the file is too large', failed('payload_too_large', 413), false],
    ['the ticket is full', failed('attachment_limit_reached', 409), false],
  ])('a second try helps when %s: %o', (_name, error, again) => {
    expect(uploadFailure(error, LIMITS).again).toBe(again);
  });

  test.concurrent('a failed upload speaks as every failure does, without a code', () => {
    expect(uploadFailure({ kind: 'network' }, LIMITS).problem).toBe('The desk does not answer.');
    expect(uploadFailure(failed('internal', 500), LIMITS).problem).toBe('The desk made a mistake. Try again.');
    expect(uploadFailure({ kind: 'unauthorized' }, LIMITS).problem).toBe('You are signed out.');
  });
});

describe('what a file really is', () => {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const jpeg = [0xff, 0xd8, 0xff, 0xe0];
  const pdf = [...'%PDF-1.7'].map((letter) => letter.charCodeAt(0));
  const gif = [...'GIF89a'].map((letter) => letter.charCodeAt(0));
  const webp = [...'RIFF1234WEBPVP8 '].map((letter) => letter.charCodeAt(0));
  const words = [...'just words'].map((letter) => letter.charCodeAt(0));
  const MISMATCH = 'The content does not match the file name. Rename it or pick another file.';

  test.concurrent.each<[string, string, string, number[], string | null]>([
    ['a PNG picture', 'a.png', 'image/png', png, null],
    ['a JPEG picture', 'a.jpg', 'image/jpeg', jpeg, null],
    ['a GIF picture', 'a.gif', 'image/gif', gif, null],
    ['a WEBP picture', 'a.webp', 'image/webp', webp, null],
    ['a PDF', 'a.pdf', '', pdf, null],
    ['a note', 'a.md', 'text/markdown', words, null],
    ['words named as a picture', 'lying.png', 'image/png', words, MISMATCH],
    ['a JPEG named as a PNG', 'b.png', 'image/png', jpeg, MISMATCH],
    ['words named as a PDF', 'c.pdf', 'application/pdf', words, MISMATCH],
    ['a picture named as a page', 'd.html', 'text/html', png, MISMATCH],
  ])('%s', (_name, name, type, bytes, said) => {
    expect(wrongContent({ name, type }, new Uint8Array(bytes))).toBe(said);
  });
});
