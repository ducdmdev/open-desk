import { replaceEmails } from '@desk/utilities/email-addresses.ts';
import { maskTextSecrets } from '@desk/utilities/secret-mask.ts';

export type Detector = (text: string, kept: string[]) => string;

const PLACEHOLDER = /\uE000P([a-z]+)\uE000/g;
const PLACEHOLDER_ONLY = /^\uE000P[a-z]+\uE000$/;

function encodeIndex(index: number): string {
  let value = index;
  let out = '';
  do {
    out = String.fromCharCode(97 + (value % 26)) + out;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return out;
}

function decodeIndex(letters: string): number {
  let value = 0;
  for (const letter of letters) value = value * 26 + (letter.charCodeAt(0) - 96);
  return value - 1;
}

function shield(pattern: RegExp): Detector {
  return (text, kept) =>
    text.replace(pattern, (match) => {
      kept.push(match);
      return `\uE000P${encodeIndex(kept.length - 1)}\uE000`;
    });
}

export function detect(detectors: readonly Detector[], value: string): string {
  const kept: string[] = [];
  const found = detectors.reduce((text, detector) => detector(text, kept), value.replace(/\uE000/g, ''));
  return found.replace(PLACEHOLDER, (_, letters: string) => kept[decodeIndex(letters)] ?? '');
}

const UUID =
  /(?<![0-9A-Fa-f-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9A-Fa-f-])/g;
const MIDNIGHT_TIMESTAMP = /(?<!\d)(?:19|20)\d{2}-\d{2}-\d{2}T00:00(?::00(?:\.0+)?)?(?:Z|[+-]00:?00)?(?![\d:.])/g;
const TIMESTAMP = /(?<!\d)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g;

export const shieldUuids = shield(UUID);
export const shieldTimestamps = shield(TIMESTAMP);
export const midnightDates: Detector = (text) => text.replace(MIDNIGHT_TIMESTAMP, '<date>');

export const secrets: Detector = (text) => maskTextSecrets(text).text;

function digitCount(value: string): number {
  return value.replace(/\D/g, '').length;
}

function phoneWithin(min: number, max: number): (match: string) => string {
  return (match) => {
    const digits = digitCount(match);
    return digits >= min && digits <= max ? '<phone>' : match;
  };
}

const SSH_REMOTE = /^git@[\p{L}\d.-]+$/u;
const PACKAGE_VERSION = /@\d+\.\d+/;

export const emails: Detector = (text) =>
  replaceEmails(text, (address, next) => {
    const remote = SSH_REMOTE.test(address) && next === ':';
    return remote || PACKAGE_VERSION.test(address) ? address : '<email>';
  });

const IBAN_CANDIDATE = /(?<![A-Za-z\d])[A-Z]{2}\d{2}(?: ?[A-Z\d]){11,30}(?![A-Za-z\d])/g;
const IBAN_MIN = 15;
const IBAN_MAX = 34;

function checkDigitsHold(iban: string): boolean {
  let rest = 0;
  for (const character of iban.slice(4) + iban.slice(0, 4)) {
    const value = Number.parseInt(character, 36);
    rest = (rest * (value > 9 ? 100 : 10) + value) % 97;
  }
  return rest === 1;
}

export const ibans: Detector = (text) =>
  text.replace(IBAN_CANDIDATE, (match) => {
    const groups = match.split(' ');
    for (let end = groups.length; end > 0; end -= 1) {
      const iban = groups.slice(0, end).join('');
      if (iban.length < IBAN_MIN || iban.length > IBAN_MAX || !checkDigitsHold(iban)) continue;
      return ['<iban>', ...groups.slice(end)].join(' ');
    }
    return match;
  });

const CARD_ISSUERS: readonly (readonly [RegExp, number, number])[] = [
  [/^4(?:\d{12}|\d{15}|\d{18})$/, 13, 19],
  [/^5[1-5]/, 16, 16],
  [/^(?:222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)/, 16, 16],
  [/^220[0-4]/, 16, 19],
  [/^3[47]/, 15, 15],
  [/^3(?:0[0-5]|[689])/, 14, 19],
  [/^35(?:2[89]|[3-8]\d)/, 16, 19],
  [/^(?:6011|64[4-9]|65|62)/, 16, 19],
  [/^(?:50(?:18|20|38)|5893|6304|6759|676[1-3])/, 13, 19],
];

function luhnHolds(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const digit = Number(digits[digits.length - 1 - index]);
    const doubled = index % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

function isCardNumber(digits: string): boolean {
  return (
    CARD_ISSUERS.some(([prefix, min, max]) => prefix.test(digits) && digits.length >= min && digits.length <= max) &&
    luhnHolds(digits)
  );
}

const GROUPED_CARD =
  /(?<![\p{L}\d_]|\d[.,-])(?:[2-6]\d{3}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{1,3})?|3\d{3}([ -])\d{6}\2\d{4,5})(?![\p{L}\d_]|[.,]\d)/gu;
const UNBROKEN_CARD = /(?<![\p{L}\d_]|\d[.,-])[2-6]\d{12,18}(?![\p{L}\d_]|[.,]\d)/gu;

function groupedCard(match: string): string {
  if (isCardNumber(match.replace(/[ -]/g, ''))) return '<card>';
  const parts = match.split(/(?=[ -])/);
  const tail = parts.at(-1) ?? '';
  const head = parts.slice(0, -1).join('');
  return parts.length > 4 && isCardNumber(head.replace(/[ -]/g, '')) ? `<card>${tail}` : match;
}

export const cardNumbers: Detector = (text) =>
  text.replace(GROUPED_CARD, groupedCard).replace(UNBROKEN_CARD, (match) => (isCardNumber(match) ? '<card>' : match));

const KEYED_PHONE =
  /(?<![A-Za-z0-9_$-])((?:phone|phone_?number|telephone|telefon|tel|mobile|handy)["']?\s*[:=]\s*["']?)(\+?\(?\d[\d ()./-]{7,20}\d)/giu;
const PLUS_PHONE = /(?<![\w+])\+[1-9][\d \t./()-]{5,22}\d/g;
const DIALLED_PHONE = /(?<![\w+.,:/-])00[1-9]\d{0,3}[ \t./-][\d \t./()-]{4,22}\d/g;
const SPLIT_NATIONAL_PHONE =
  /(?<![\w.,:/+-])(?:\(0[1-9]\d{1,4}\)[ \t/-]?|0[1-9]\d{1,4}[ \t]?[ /-][ \t]?)\d{3,}(?:[ \t-]\d{2,})*(?!\w)/g;
const GERMAN_MOBILE = /(?<![\w.,:/+-])01[5-7]\d{8,9}(?!\w|[.,:-]\d)/g;
const NORTH_AMERICAN_PHONE = /(?<![\w.,:/+-])(?:\([2-9]\d{2}\) ?|[2-9]\d{2}-)[2-9]\d{2}-\d{4}(?![\w-])/g;

export const phoneNumbers: Detector = (text) =>
  text
    .replace(KEYED_PHONE, (match, key: string, number: string) =>
      digitCount(number) >= 9 && digitCount(number) <= 15 ? `${key}<phone>` : match,
    )
    .replace(PLUS_PHONE, phoneWithin(8, 15))
    .replace(DIALLED_PHONE, phoneWithin(10, 17))
    .replace(SPLIT_NATIONAL_PHONE, phoneWithin(8, 14))
    .replace(GERMAN_MOBILE, '<phone>')
    .replace(NORTH_AMERICAN_PHONE, '<phone>');

type SensitiveKind = 'name' | 'dob' | 'address' | 'email' | 'phone' | 'insurance-id' | 'iban';

const SENSITIVE_KEYS: readonly (readonly [SensitiveKind, readonly string[]])[] = [
  [
    'name',
    [
      'name',
      'patient',
      'patientname',
      'vorname',
      'nachname',
      'firstname',
      'lastname',
      'fullname',
      'givenname',
      'familyname',
      'surname',
      'displayname',
    ],
  ],
  ['dob', ['birthdate', 'dateofbirth', 'dob', 'birthday', 'geburtsdatum', 'geburtstag', 'geburt', 'geboren']],
  ['address', ['address', 'adresse', 'street', 'strasse', 'straße', 'city', 'ort', 'plz', 'zip', 'postalcode']],
  ['email', ['email', 'mail', 'emailaddress']],
  ['phone', ['phone', 'phonenumber', 'telefon', 'telephone', 'tel', 'mobile', 'handy']],
  ['insurance-id', ['kvnr', 'insurancenumber', 'insuranceid', 'versichertennummer', 'versichertennr', 'insurednumber']],
  ['iban', ['iban']],
];

const KIND_BY_KEY = new Map<string, SensitiveKind>(
  SENSITIVE_KEYS.flatMap(([kind, keys]) => keys.map((key) => [key, kind] as const)),
);

const PERSON_PREFIXES = new Set([
  'patient',
  'person',
  'user',
  'contact',
  'kontakt',
  'insured',
  'versicherter',
  'versicherte',
  'holder',
  'guardian',
  'kunde',
  'customer',
  'profile',
]);

const KEY_NAMES = [...KIND_BY_KEY.keys()].sort((a, b) => b.length - a.length).join('|');

const JSON_KEY_VALUE = new RegExp(
  `"((?:[A-Za-z_$][\\w$-]*\\.)*)(${KEY_NAMES})"(\\s*:\\s*)"((?:[^"\\\\]|\\\\.)*)"`,
  'giu',
);

const PLAIN_KEY_VALUE = new RegExp(
  `(?<![\\w$.-])((?:[A-Za-z_$][\\w$-]*\\.)*)(${KEY_NAMES})(?![\\w$-])(['"]?)(\\s*[=:]\\s*)(?:"((?:[^"\\\\]|\\\\.)*)"|'([^'\\n]*)'|([^,;&|}\\]\\n\\r{\\[\\s][^,;&|}\\]\\n\\r]*))`,
  'giu',
);

function keyIsSensitive(prefix: string, key: string): SensitiveKind | null {
  const kind = KIND_BY_KEY.get(key.toLowerCase()) ?? null;
  if (kind === null || prefix === '') return kind;
  const segments = prefix.split('.').filter((segment) => segment !== '');
  const last = segments.at(-1)?.toLowerCase() ?? '';
  return PERSON_PREFIXES.has(last) ? kind : null;
}

export const personFields: Detector = (text) => {
  const json = text.replace(JSON_KEY_VALUE, (match, prefix: string, key: string, separator: string, value: string) => {
    const kind = keyIsSensitive(prefix, key);
    if (kind === null || value === '') return match;
    return `"${prefix}${key}"${separator}"<${kind}>"`;
  });
  return json.replace(
    PLAIN_KEY_VALUE,
    (
      match,
      prefix: string,
      key: string,
      quote: string,
      separator: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bare: string | undefined,
    ) => {
      const kind = keyIsSensitive(prefix, key);
      if (kind === null) return match;
      const token = `<${kind}>`;
      if (doubleQuoted !== undefined) return `${prefix}${key}${quote}${separator}"${token}"`;
      if (singleQuoted !== undefined) return `${prefix}${key}${quote}${separator}'${token}'`;
      const value = (bare ?? '').trimEnd();
      if (value === '') return match;
      const trailing = (bare ?? '').slice(value.length);
      return `${prefix}${key}${quote}${separator}${token}${trailing}`;
    },
  );
};

const UPPER = 'A-ZÄÖÜ';
const WORD = `[${UPPER}][\\p{L}'-]+`;

const ANY_IBAN = /(?<![A-Za-z\d])[A-Z]{2}\d{2}(?: ?[A-Z\d]{4}){3,7}(?: ?[A-Z\d]{1,3})?(?![A-Za-z\d])/g;
const PENSION_NUMBER = /(?<![A-Za-z\d])\d{8}[A-Z]\d{3}(?![A-Za-z\d])/g;
const KVNR = /(?<![A-Za-z\d])[A-Z]\d{9}(?![A-Za-z\d])/g;
const DOB_DOTTED = /(?<![\d.])(?:0?[1-9]|[12]\d|3[01])[./](?:0?[1-9]|1[0-2])[./](?:19|20)\d{2}(?![\d.])/g;
const ISO_DATE = /(?<![\d-])(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d-])/g;
const ANY_PLUS_PHONE = /(?<![\w+])(?:\+|00)[1-9][\d \t./()-]{5,22}\d/g;
const ANY_NATIONAL_PHONE = /(?<![\w.:/-])\(?0\d{2,5}\)?[ \t/-]?\d{3,}(?:[ \t-]\d{2,})*(?![\w])/g;
const STREET_SUFFIX = '(?:(?<=straße|strasse|weg|allee|platz|gasse|ring|damm|ufer|chaussee)|(?<=str)\\.)';
const WORD_RUN_START = '(?:(?<![\\p{L}-])|(?<=\\d\\s?[a-zA-Z])(?=-))';
const STREET = new RegExp(
  `${WORD_RUN_START}(?=((?:[\\p{L}-]*?-)??)(?<![\\p{L}\\d])[${UPPER}])\\1[${UPPER}][\\p{L}-]*${STREET_SUFFIX}\\s+\\d{1,4}\\s?[a-zA-Z]?(?![\\p{L}\\d])`,
  'gu',
);
const STREET_PREFIXED = new RegExp(
  `(?<![\\p{L}\\d])(?:Am|An der|An den|Auf dem|Auf der|Im|In der|Zum|Zur|Unter den)\\s+${WORD}\\s+\\d{1,4}\\s?[a-zA-Z]?(?![\\p{L}\\d])`,
  'gu',
);
const POSTCODE_CITY = new RegExp(`(?<![\\p{L}\\d])\\d{5}\\s+${WORD}(?:[\\s-]${WORD})?`, 'gu');
const SALUTATION = new RegExp(
  `(?<![\\p{L}])(?:Herrn?|Frau|Hr\\.|Fr\\.|Mrs?\\.?|Ms\\.?)\\s+(?:(?:Dr|Prof)\\.\\s*)*${WORD}(?:\\s+${WORD})?|(?<![\\p{L}])(?:Dr|Prof)\\.\\s*${WORD}(?:\\s+${WORD})?`,
  'gu',
);
const PERSON_NOUN = new RegExp(
  `(?<![\\p{L}])((?:[Pp]atient(?:in)?|[Vv]ersicherte[rn]?|[Kk]unde|[Kk]undin))\\s+(${WORD}(?:\\s+${WORD}){0,2})`,
  'gu',
);
const CUSTOMER_NAME = /(?<![\p{L}])([Cc]ustomer)\s+\p{Lu}\p{Ll}+(?:[\s-]\p{Lu}\p{Ll}+){0,2}(?![\p{L}])/gu;
const LONG_NUMBER = /(?<![\p{L}\d])\d{10,}(?!\d)/gu;

export const anyEmails: Detector = (text) => replaceEmails(text, () => '<email>');
export const anyIbans: Detector = (text) => text.replace(ANY_IBAN, '<iban>');
export const pensionNumbers: Detector = (text) => text.replace(PENSION_NUMBER, '<insurance-id>');
export const healthInsuranceNumbers: Detector = (text) => text.replace(KVNR, '<kvnr>');
export const birthDates: Detector = (text) => text.replace(DOB_DOTTED, '<dob>');
export const isoDates: Detector = (text) => text.replace(ISO_DATE, '<date>');
export const anyPhoneNumbers: Detector = (text) =>
  text.replace(ANY_PLUS_PHONE, phoneWithin(8, 15)).replace(ANY_NATIONAL_PHONE, phoneWithin(7, 14));
export const streets: Detector = (text) => text.replace(STREET, '$1<address>').replace(STREET_PREFIXED, '<address>');
export const postcodes: Detector = (text) => text.replace(POSTCODE_CITY, '<address>');
export const salutations: Detector = (text) => text.replace(SALUTATION, '<name>');
export const personNouns: Detector = (text) =>
  text.replace(PERSON_NOUN, (_, noun: string) => `${noun} <name>`).replace(CUSTOMER_NAME, '$1 <name>');
export const longNumbers: Detector = (text) => text.replace(LONG_NUMBER, '<number>');

const DOUBLE_QUOTED = /"([^"\\\n]*(?:\\.[^"\\\n]*)*)(?:(")(\s*:)?)?/g;
const SINGLE_QUOTED = /(?<![\p{L}\d])'([^'\n]{1,200})'(?![\p{L}\d])/gu;
const GERMAN_QUOTED = /„([^“”\n]{1,200})[“”]/g;

const TOKEN_VALUE = /^<[a-z-]+>$/;
const UPPER_CODE = /^[A-Z][A-Z0-9]*(?:[_.:-][A-Z0-9]+)*$/;
const SNAKE_OR_KEBAB = /^[a-z]+(?:[_-][a-z0-9]+)+$/;
const DOTTED_TOPIC = /^[a-z0-9]+(?:[._/:-][a-z0-9]+){2,}$/;
const CAMEL_IDENTIFIER = /^[a-z]+(?:[A-Z][a-z0-9]*)+$/;
const NUMERIC = /^-?\d{1,9}(?:\.\d+)?$/;
const IDENTIFIER_KEY = /^[A-Za-z_$][\w$.-]{0,63}$/;

function quotedValueIsSafe(value: string): boolean {
  return (
    value === '' ||
    PLACEHOLDER_ONLY.test(value) ||
    TOKEN_VALUE.test(value) ||
    UPPER_CODE.test(value) ||
    SNAKE_OR_KEBAB.test(value) ||
    DOTTED_TOPIC.test(value) ||
    CAMEL_IDENTIFIER.test(value) ||
    NUMERIC.test(value)
  );
}

export const quotedValues: Detector = (text) =>
  text
    .replace(DOUBLE_QUOTED, (match, value: string, closing: string | undefined, colon: string | undefined) => {
      if (closing === undefined) return match;
      if (colon !== undefined) return IDENTIFIER_KEY.test(value) ? match : `"<key>"${colon}`;
      return quotedValueIsSafe(value) ? match : '"<str>"';
    })
    .replace(SINGLE_QUOTED, (match, value: string) => (quotedValueIsSafe(value) ? match : "'<str>'"))
    .replace(GERMAN_QUOTED, (match, value: string) => (quotedValueIsSafe(value) ? match : '„<str>“'));
