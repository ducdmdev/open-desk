import { createHash } from 'node:crypto';
import { replaceEmails } from '@desk/utilities/email-addresses.ts';
import { sliceText } from '@desk/utilities/storable-text.ts';
import { atom } from '@pumped-fn/lite';

export type FingerprintKind = 'log' | 'span';

export type FingerprintInput = {
  service: string;
  kind: FingerprintKind;
  errorCode: string | null;
  exceptionType: string | null;
  operation: string | null;
  failureKind: string | null;
  message: string;
};

export type FingerprintParts = {
  service: string;
  kind: FingerprintKind;
  codeOrType: string | null;
  operation: string | null;
  failureKind: string | null;
  messageTemplate: string;
};

export type FingerprintUtility = {
  normalizeMessage(message: string): string;
  keyParts(input: FingerprintInput): FingerprintParts;
  hash(parts: FingerprintParts): string;
};

const MAX_TEMPLATE = 500;

const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const URL_ORIGIN = /(?<![a-z0-9+.-])([0-9+.-]*)[a-z][a-z0-9+.-]*:\/\/[^\s/"'<>]+/gi;
const HOST_PORT =
  /(?<![\p{L}\d._@/<-])(?:(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}(?![\p{L}\d])/giu;
const REDACTED_DATE = /<(?:date|dob)>/g;
const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const QUOTED = /"[^"\\\n]*(?:\\.[^"\\\n]*)*("?)|(?<![\p{L}\d])'[^'\n]*'(?![\p{L}\d])/gu;
const SINGLE_QUOTED = /(?<![\p{L}\d])'[^'\n]*'(?![\p{L}\d])/gu;
const ABSOLUTE_PATH = /(?<![\w.<>])\/(?:[\w.@-]+\/)+[\w.@-]+/g;
const WORD = /(?:[\p{L}\d]|<n>|(?<=\d)[.,](?=\d))+/gu;
const WORD_PARTS = /([.,])/;
const AMOUNT = String.raw`\d+(?:[.,]\d+)*`;
const TIME_UNIT = String.raw`(?:ns|us|\u00b5s|\u03bcs|ms|msecs?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)`;
const SIZE_UNIT = '(?:B|bytes?|kB|KB|MB|GB|TB|KiB|MiB|GiB|TiB|kb|mb|gb|tb)';
const QUANTITY = new RegExp(`^(?:(?:${AMOUNT}${TIME_UNIT})+|${AMOUNT}${SIZE_UNIT})$`, 'u');
const HEX_LITERAL = /^0[xX][0-9a-fA-F]+$/;
const HEX_CODE_DIGITS = 8;
const HEX_ID = /^(?=[0-9a-fA-F]*\d)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{8,}$/;
const DIGIT = /\d/;
const DIGITS = /\d+/g;
const NAME_DIGITS = 4;
const WHITESPACE = /\s+/g;

type Replacement = (text: string) => string;

function replacing(pattern: RegExp, token: string): Replacement {
  return (text) => text.replace(pattern, token);
}

const emails: Replacement = (text) => replaceEmails(text, () => '<email>');

const quoted: Replacement = (text) =>
  text.replace(QUOTED, (found, closing: string | undefined) =>
    closing === '' ? found.replace(SINGLE_QUOTED, '<str>') : '<str>',
  );

function partWithoutNumbers(part: string): string {
  if (QUANTITY.test(part)) return '<n>';
  if (HEX_LITERAL.test(part)) return part.length - '0x'.length > HEX_CODE_DIGITS ? '<hex>' : part;
  if (HEX_ID.test(part)) return '<hex>';
  return part.replace(DIGITS, (digits) => (digits === part || digits.length > NAME_DIGITS ? '<n>' : digits));
}

function wordWithoutNumbers(word: string): string {
  if (!DIGIT.test(word)) return word;
  return QUANTITY.test(word) ? '<n>' : word.split(WORD_PARTS).map(partWithoutNumbers).join('');
}

const numbers: Replacement = (text) => text.replace(WORD, wordWithoutNumbers);

const DATES = [replacing(TIMESTAMP, '<ts>'), replacing(REDACTED_DATE, '<ts>')];
const ORIGINS = [replacing(URL_ORIGIN, '$1<origin>'), replacing(HOST_PORT, '<origin>')];
const IDENTITIES = [replacing(UUID, '<id>'), emails, quoted];
const PATHS = [replacing(ABSOLUTE_PATH, '<path>')];

const MESSAGE_REPLACEMENTS: readonly Replacement[] = [...DATES, ...ORIGINS, ...IDENTITIES, ...PATHS, numbers];
const ROUTE_REPLACEMENTS: readonly Replacement[] = [...DATES, ...IDENTITIES, numbers];

function normalizeWith(replacements: readonly Replacement[], text: string): string {
  const replaced = replacements.reduce((current, replacement) => replacement(current), text);
  return sliceText(replaced.replace(WHITESPACE, ' ').trim(), MAX_TEMPLATE);
}

function normalizeMessage(message: string): string {
  return normalizeWith(MESSAGE_REPLACEMENTS, message);
}

function normalizeOperation(operation: string): string {
  return normalizeWith(operation.startsWith('/') ? ROUTE_REPLACEMENTS : MESSAGE_REPLACEMENTS, operation);
}

function keyParts(input: FingerprintInput): FingerprintParts {
  return {
    service: input.service,
    kind: input.kind,
    codeOrType: input.errorCode ?? input.exceptionType,
    operation: input.operation === null ? null : normalizeOperation(input.operation),
    failureKind: input.failureKind,
    messageTemplate: normalizeMessage(input.message),
  };
}

function hash(parts: FingerprintParts): string {
  const key = [parts.service, parts.kind, parts.codeOrType, parts.operation, parts.messageTemplate];
  const canonical = JSON.stringify(parts.failureKind === null ? key : [...key, parts.failureKind]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export const fingerprintUtility = atom({
  factory: (): FingerprintUtility => ({ normalizeMessage, keyParts, hash }),
});
