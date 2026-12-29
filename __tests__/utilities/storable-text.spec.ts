import { createHash } from 'node:crypto';
import { PRIVACY_PROFILES, redactUtility } from '@desk/utilities/redact.ts';
import { sliceText, storableText, textDigest } from '@desk/utilities/storable-text.ts';
import { createScope } from '@pumped-fn/lite';
import { expect, test } from 'vitest';

const NUL = String.fromCharCode(0);
const HIGH = String.fromCharCode(0xd800);
const LOW = String.fromCharCode(0xdc00);
const MARK = String.fromCharCode(0xfffd);

test('NUL and half a surrogate pair become a replacement character, whole pairs stay', () => {
  const clean = () => true;
  expect(storableText(`a${NUL}b${HIGH}c ${LOW} d`, clean)).toBe(`a${MARK}b${MARK}c ${MARK} d`);
  expect(storableText(`${LOW}${HIGH}`, clean)).toBe(`${MARK}${MARK}`);
  expect(storableText('plain \u{1F600} text', clean)).toBe('plain \u{1F600} text');
});

test('every profile joins a secret or an e-mail address that such a character splits', async () => {
  const scope = createScope();
  const redact = await scope.resolve(redactUtility);
  const key = `ghp_${'q1W2e3R4t5'.repeat(4)}`;
  const split = (value: string, at: number) => `${value.slice(0, at)}${NUL}${value.slice(at)}`;

  for (const profile of PRIVACY_PROFILES) {
    const rules = redact.forProfile(profile);
    expect(rules.storableText(split(key, 2))).toBe(key);
    expect(rules.storableText(split(key, 30))).toBe(key);
    expect(rules.storableText(split('to erika@web.de now', 11))).toBe('to erika@web.de now');
    expect(rules.storableText(split('to erika@web.de now', 6))).toBe('to erika@web.de now');
    expect(rules.storableText(`plain${NUL}words`)).toBe(`plain${MARK}words`);
  }
  await scope.dispose();
});

test('a cut never keeps the first half of a pair', () => {
  expect(sliceText('ab\u{1F600}cd', 3)).toBe('ab');
  expect(sliceText('ab\u{1F600}cd', 4)).toBe('ab\u{1F600}');
  expect(sliceText('abc', 5)).toBe('abc');
});

test('texts that differ only in half a pair have different digests', () => {
  const texts = [`a${HIGH}`, `a${String.fromCharCode(0xd801)}`, `a${LOW}`, `a${MARK}`, `a${NUL}`, 'a'];

  expect(new Set(texts.map(textDigest)).size).toBe(texts.length);
  expect(textDigest('plain \u{1F600}')).toBe(createHash('sha256').update('plain \u{1F600}', 'utf8').digest('hex'));
});
