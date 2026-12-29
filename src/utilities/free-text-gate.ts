import { LONG_DIGIT_RUN } from '@desk/utilities/allowlist-formats.ts';

export type FreeTextRule =
  | 'empty'
  | 'too_long'
  | 'secret'
  | 'iban'
  | 'card'
  | 'uuid'
  | 'email'
  | 'url_query'
  | 'markdown_image'
  | 'mention'
  | 'quoted'
  | 'date'
  | 'digit_run'
  | 'hex_id'
  | 'icd_code'
  | 'evidence_overlap'
  | 'proper_noun'
  | 'not_clean';

export type FreeTextVerdict = { ok: true } | { ok: false; rule: FreeTextRule };

export type FreeTextGateOptions = { ignoreLeadingListMarker?: boolean };

type CleanCheck = { isClean(value: string): boolean };

export const MAX_FREE_TEXT = 4_000;

export const FREE_TEXT_HINTS: Record<FreeTextRule, string> = {
  empty: 'Write something in this field.',
  too_long: `At most ${MAX_FREE_TEXT.toLocaleString('en-US')} characters.`,
  secret: 'Leave out passwords, tokens and keys.',
  iban: 'Leave out bank account numbers (IBAN).',
  card: 'Leave out payment card numbers.',
  uuid: 'Leave out ids such as UUIDs.',
  email: 'Leave out e-mail addresses.',
  url_query: 'Leave out what follows ? or # in links.',
  markdown_image: 'Leave out markdown images; attach the file with add_attachment.',
  mention: 'Leave out the @ before names.',
  quoted: 'Quote 1 word at most.',
  date: 'Leave out dates. Say which release, or how long ago.',
  digit_run: 'Leave out 6 or more digits in a row. Spaces do not split them.',
  hex_id: 'Leave out hex ids of 16 or more characters.',
  icd_code: 'Leave out diagnosis codes, such as J45.',
  evidence_overlap: 'Reword it. 4 words in a row repeat the error.',
  proper_noun: 'Only the first word takes a capital. Put code names in backticks.',
  not_clean: 'Remove personal data, such as names or addresses.',
};
const OVERLAP_WORDS = 4;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EMAIL = /[\p{L}\d._%+-]+@[\p{L}\d.-]+\.\p{L}{2,}/u;
const URL_WITH_QUERY = /https?:\/\/\S*[?#]/i;
const MARKDOWN_IMAGE = /!\[/;
const MENTION = /(?:^|[^\w`/])@[A-Za-z0-9][A-Za-z0-9-]{0,38}/;
const QUOTED = [
  /"([^"\n]*)"/g,
  /(?<![\p{L}\d])'([^'\n]*)'(?![\p{L}\d])/gu,
  /`([^`\n]*)`/g,
  /[„“”]([^„“”\n]*)[“”]/g,
  /(?<![\p{L}\d])[‘‚]([^‘’‚\n]*)[‘’](?![\p{L}\d])/gu,
  /«([^»\n]*)»/g,
  /‹([^›\n]*)›/g,
];
const DATE_DOTTED = /(?<!\d)\d{1,2}[./-]\d{1,2}[./-]\d{2,4}(?!\d)/;
const DATE_ISO = /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/;
const DATE_ISO_MONTH = /(?<![\p{L}\d.-])(?:19|20)\d{2}-(?:0[1-9]|1[0-2])(?![\d-])/u;
const MONTHS = [
  'jan(?:uary|uar)?|jänner|feb(?:ruary|ruar)?|mar(?:ch)?|märz|maerz|mär|mrz|apr(?:il)?|mai|jun[ei]?|jul[iy]?|aug(?:ust)?|sep(?:t(?:ember)?)?|o[ck]t(?:ober)?|nov(?:ember)?|de[cz](?:ember)?',
  'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre',
  'janvier|f[ée]vrier|mars|avril|juin|juillet|ao[uû]t|septembre|octobre|novembre|d[ée]cembre',
].join('|');
const WRITTEN_DAY = '\\d{1,2}(?:st|nd|rd|th|er)?';
const WRITTEN_YEAR = '(?:19|20)\\d{2}';

function writtenDate(month: string, separator: string, flags: string): RegExp {
  return new RegExp(
    [
      `(?<!\\d)${WRITTEN_DAY}(?:\\s+day)?(?:\\s+(?:of|de|del)\\s+|${separator})(?:${month})(?![\\p{L}])`,
      `(?<![\\p{L}\\d])(?:${month})\\.?\\s+(?:the\\s+)?${WRITTEN_DAY}(?![\\p{L}\\d])`,
      `(?<![\\p{L}\\d])(?:${month})\\.?,?\\s+(?:de\\s+)?${WRITTEN_YEAR}(?!\\d)`,
    ].join('|'),
    flags,
  );
}

const DATES_WRITTEN = [
  writtenDate(MONTHS, '[\\s./-]+', 'iu'),
  writtenDate('May|MAY', '[\\s/-]+', 'u'),
  new RegExp(`(?<!\\d)${WRITTEN_DAY}(?:\\s+of\\s+|[\\s/-]+)may,?\\s+${WRITTEN_YEAR}(?!\\d)`, 'iu'),
];
const SPACED_DIGIT_GROUPS = /(?<![\p{L}\d.,/:-])\d+(?:[\s\u0085]+\d+)+(?![\p{L}\d])/gu;
const MIN_SPACED_DIGITS = 6;
const HEX_ID = /(?<![0-9a-f])(?=[0-9a-f]*\d)[0-9a-f]{16,}(?![0-9a-f])/i;
const INVISIBLE = /[\p{Cf}\p{Variation_Selector}]/gu;
const NON_ASCII_DIGIT = /(?![0-9])\p{Nd}/gu;
const MIN_PHRASE_WORDS = 2;
const ICD_TOKEN = /^[A-Z]\d{2}(?:\.\d{1,2})?$/;
const TOKEN_SPLIT = /[\s,;:()[\]{}!?"'`«»„“”<>|*_~]+/;
const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

const CODE_SPAN = /`[^`\n]*`/g;
const CODE_SPAN_RUN = /(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;
const LEADING_LIST_MARKER = /^\s*(?:[-*]\s+|\d+[.)]\s+)/;
const SENTENCE_BREAK = /(?:[.!?:;]\s+|\n+\s*(?:[-*]\s+|\d+[.)]\s+)?)/;
const LIST_AWARE_SENTENCE_BREAK =
  /(?:[.!?:;]\s*(?:\r?\n)+\s*(?:[-*]\s+|\d+[.)]\s+)?|[.!?:;]\s+|(?:\r?\n)+\s*(?:[-*]\s+|\d+[.)]\s+)?)/;
const TITLE_CASE = /^\p{Lu}\p{Ll}+$/u;
const NAME_SEGMENT = /^\p{Lu}\p{Ll}/u;
const CODE_SPAN_WORD = ' codespan ';
const TOKEN_EDGE_PUNCTUATION = /^[.$-]+|[.$-]+$/g;
const TECH_TERMS = new Set(
  (
    'React Router Zod Postgres PostgreSQL Redis TypeScript JavaScript GitHub Drizzle Hono Vite Vitest Playwright ' +
    'Temporal Anthropic Claude Opus Sonnet Haiku Victoria Docker Traefik Jaeger Bun Node Biome ' +
    'Codex Desk Linux Chrome Safari Firefox Kubernetes Caddy Cloudflare Promtail Grafana ' +
    'Prometheus Loki Tailwind Radix Storybook Taskfile Markdown English German Germany Europe Error UTC Monday Tuesday ' +
    'Wednesday Thursday Friday Saturday Sunday January February March April May June July August September ' +
    'October November December'
  ).split(' '),
);
const DESK_TECH_TERMS = new Set(
  (
    'Content-Type Content-Length Content-Disposition Content-Encoding Cache-Control Set-Cookie User-Agent Retry-After ' +
    'Accept-Language Accept-Encoding If-None-Match If-Match If-Modified-Since Last-Modified Transfer-Encoding ' +
    'X-Request-Id X-Forwarded-For Access-Control-Allow-Origin WWW-Authenticate OpenTelemetry DevTools WebSocket ' +
    'Content-Security-Policy Referrer-Policy X-Frame-Options X-Content-Type-Options Strict-Transport-Security ' +
    'Permissions-Policy MCP-Protocol-Version X-RateLimit-Remaining X-RateLimit-Reset Authorization Origin Pragma ' +
    'Location Link'
  ).split(' '),
);

type ProperNounReading = {
  codeSpans: RegExp;
  codeSpan: string;
  sentenceBreak: RegExp;
  isName: (word: string) => boolean;
};

function isTitleCaseName(word: string): boolean {
  return TITLE_CASE.test(word) && !TECH_TERMS.has(word);
}

function isKnownTerm(word: string): boolean {
  return TECH_TERMS.has(word) || DESK_TECH_TERMS.has(word);
}

function isDeskName(word: string): boolean {
  return !isKnownTerm(word) && word.split('-').some((segment) => NAME_SEGMENT.test(segment) && !isKnownTerm(segment));
}

const PLAIN_READING: ProperNounReading = {
  codeSpans: CODE_SPAN,
  codeSpan: ' ',
  sentenceBreak: SENTENCE_BREAK,
  isName: isTitleCaseName,
};
const DESK_READING: ProperNounReading = {
  codeSpans: CODE_SPAN_RUN,
  codeSpan: CODE_SPAN_WORD,
  sentenceBreak: LIST_AWARE_SENTENCE_BREAK,
  isName: isDeskName,
};

export function normaliseTyped(text: string): string {
  return text.normalize('NFKC').replace(INVISIBLE, '').replace(NON_ASCII_DIGIT, '0');
}

function hasWrittenDate(text: string): boolean {
  return DATES_WRITTEN.some((pattern) => pattern.test(text));
}

function hasSpacedDigitRun(text: string): boolean {
  return [...text.matchAll(SPACED_DIGIT_GROUPS)].some(
    (match) => match[0].replace(/\D/g, '').length >= MIN_SPACED_DIGITS,
  );
}

function hasProperNoun(text: string, reading: ProperNounReading): boolean {
  const prose = text.replace(reading.codeSpans, reading.codeSpan);
  return prose.split(reading.sentenceBreak).some((sentence) =>
    sentence
      .split(/[^\p{L}\p{N}_.$-]+/u)
      .filter((word) => word.length > 0)
      .slice(1)
      .map((word) => word.replace(TOKEN_EDGE_PUNCTUATION, ''))
      .some(reading.isName),
  );
}

function words(text: string): string[] {
  return normaliseTyped(text)
    .toLowerCase()
    .split(WORD_SPLIT)
    .filter((word) => word !== '');
}

function ngrams(text: string): Set<string> {
  const list = words(text);
  const grams = new Set<string>();
  for (let start = 0; start + OVERLAP_WORDS <= list.length; start += 1) {
    grams.add(list.slice(start, start + OVERLAP_WORDS).join(' '));
  }
  return grams;
}

function hasMultiWordQuote(text: string): boolean {
  return QUOTED.some((pattern) => [...text.matchAll(pattern)].some((match) => /\s/.test((match[1] ?? '').trim())));
}

function hasIcdToken(text: string): boolean {
  return text
    .split(TOKEN_SPLIT)
    .map((token) => token.replace(/\.+$/, ''))
    .some((token) => ICD_TOKEN.test(token));
}

function unquoteSingleWords(text: string): string {
  return QUOTED.reduce((current, pattern) => current.replace(pattern, (_whole, inner: string) => inner), text);
}

function containsShortEvidence(text: string, evidence: string): boolean {
  const phrase = words(evidence);
  if (phrase.length < MIN_PHRASE_WORDS || phrase.length >= OVERLAP_WORDS) return false;
  return ` ${words(text).join(' ')} `.includes(` ${phrase.join(' ')} `);
}

function overlapsEvidence(text: string, evidenceTexts: readonly string[]): boolean {
  const grams = ngrams(text);
  return evidenceTexts.some(
    (evidence) => containsShortEvidence(text, evidence) || [...ngrams(evidence)].some((gram) => grams.has(gram)),
  );
}

export function freeTextGate(
  redact: CleanCheck,
  input: string,
  evidenceTexts: readonly string[],
  options: FreeTextGateOptions = {},
): FreeTextVerdict {
  const text = normaliseTyped(input);
  const checks: [FreeTextRule, () => boolean][] = [
    ['empty', () => text.trim() === ''],
    ['too_long', () => input.length > MAX_FREE_TEXT],
    ['uuid', () => UUID.test(text)],
    ['email', () => EMAIL.test(text)],
    ['url_query', () => URL_WITH_QUERY.test(text)],
    ['markdown_image', () => MARKDOWN_IMAGE.test(text)],
    ['mention', () => MENTION.test(text)],
    ['quoted', () => hasMultiWordQuote(text)],
    ['date', () => DATE_DOTTED.test(text) || DATE_ISO.test(text) || DATE_ISO_MONTH.test(text) || hasWrittenDate(text)],
    ['digit_run', () => LONG_DIGIT_RUN.test(text) || hasSpacedDigitRun(text)],
    ['hex_id', () => HEX_ID.test(text)],
    ['icd_code', () => hasIcdToken(text)],
    ['evidence_overlap', () => overlapsEvidence(text, evidenceTexts)],
    [
      'proper_noun',
      () =>
        options.ignoreLeadingListMarker === true
          ? hasProperNoun(text.replace(LEADING_LIST_MARKER, ''), DESK_READING)
          : hasProperNoun(text, PLAIN_READING),
    ],
    ['not_clean', () => !redact.isClean(unquoteSingleWords(text))],
  ];
  for (const [rule, failed] of checks) {
    if (failed()) return { ok: false, rule };
  }
  return { ok: true };
}

const ERROR_CODE_TOKEN = /^[A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)+$/;

export function hasCapitalisedWord(text: string): boolean {
  return normaliseTyped(text)
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((word) => word.length > 0)
    .some((word) => /\p{Lu}/u.test(word) && !TECH_TERMS.has(word) && !ERROR_CODE_TOKEN.test(word));
}

export function strictFreeTextGate(
  redact: CleanCheck,
  text: string,
  evidenceTexts: readonly string[],
): FreeTextVerdict {
  const verdict = freeTextGate(redact, text, evidenceTexts);
  if (!verdict.ok) return verdict;
  return hasCapitalisedWord(text) ? { ok: false, rule: 'proper_noun' } : verdict;
}
