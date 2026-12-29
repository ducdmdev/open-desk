import { hidesLess, type PrivacyProfile, redactRules } from '@desk/utilities/redact.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import { isWeaker, keptSentence, PRIVACY_PROFILES, privacyExample, privacyProfile } from '@web/privacy-example.ts';
import { list } from '@web/say.ts';
import { describe, expect, test } from 'vitest';

const VALUES: readonly PrivacyProfile[] = ['standard', 'healthcare-de', 'off'];

const shown = (profile: PrivacyProfile) =>
  privacyExample(profile)
    .map((piece) => piece.text)
    .join('');

const EXAMPLE = privacyExample('off')
  .map((piece) => (piece.mark === 'hidden' ? 'hunter2-example' : piece.text))
  .join('');

const marked = (profile: PrivacyProfile, mark: 'hidden' | 'readable') =>
  privacyExample(profile)
    .filter((piece) => piece.mark === mark)
    .map((piece) => piece.text);

describe('the example of the privacy page', () => {
  test('lists the three profiles of the desk', () => {
    expect(PRIVACY_PROFILES.map((profile) => profile.value)).toEqual(VALUES);
  });

  test.each(VALUES)('shows what the desk really stores under %s', (profile) => {
    expect(shown(profile)).toBe(redactRules.forProfile(profile).redactText(EXAMPLE));
  });

  test('marks what is hidden and what stays readable, and leaves the rest unmarked', () => {
    expect(marked('standard', 'hidden')).toEqual(['<email>', '<iban>', '<phone>', '<secret>']);
    expect(marked('standard', 'readable')).toEqual(['Anna Kunde', '12.03.1984', 'Hauptstraße 12', 'A123456789']);
    expect(marked('healthcare-de', 'hidden')).toEqual([
      '<email>',
      '<name>',
      '<dob>',
      '<address>',
      '<kvnr>',
      '<iban>',
      '<phone>',
      '<secret>',
    ]);
    expect(marked('healthcare-de', 'readable')).toEqual([]);
    expect(marked('off', 'hidden')).toEqual(['<secret>']);
    expect(marked('off', 'readable')).toHaveLength(7);
    for (const profile of VALUES) {
      for (const piece of privacyExample(profile).filter((candidate) => candidate.mark === null)) {
        expect(EXAMPLE).toContain(piece.text);
      }
    }
  });
});

describe('what each profile says', () => {
  test('says what people may type as the desk decides it', () => {
    const typed = {
      email: 'write to jane.doe@acme.example',
      iban: 'IBAN DE89370400440532013000',
      card: 'card 4111 1111 1111 1111',
      secret: 'password=hunter2-example',
    };
    const refused = (profile: PrivacyProfile) =>
      Object.entries(typed)
        .filter(([, text]) => !redactRules.forProfile(profile).gate(text).ok)
        .map(([name]) => name);

    expect(refused('off')).toEqual(['secret']);
    expect(privacyProfile('off').typed).toBe('Refused with a password or key.');
    expect(refused('standard')).toEqual(['iban', 'card', 'secret']);
    expect(privacyProfile('standard').typed).toBe('Refused with an IBAN, card number, password or key.');
    expect(refused('healthcare-de')).toEqual(['email', 'iban', 'card', 'secret']);
    expect(privacyProfile('healthcare-de').typed).toBe('Refused with anything that looks like patient data.');
  });

  test('says of files and of the AI agent what the desk does', () => {
    for (const value of VALUES) {
      const rules = redactRules.forProfile(value);
      const profile = privacyProfile(value);
      expect(profile.files !== null).toBe(rules.confirmsPersonalData);
      expect(profile.agent === 'Never reads the message of an error.').toBe(rules.modelMessage('Lost') === null);
    }
  });

  test('speaks in short sentences', () => {
    const sentences = PRIVACY_PROFILES.flatMap((profile) => [
      `The desk hides ${profile.hidden}.`,
      profile.line,
      profile.stays,
      profile.typed,
      profile.agent,
      profile.files ?? '',
    ]);

    expect(sentences.flatMap(brokenVoice)).toEqual([]);
  });
});

describe('a change of profile', () => {
  test('knows which change hides less, for every pair as the desk does', () => {
    for (const from of VALUES) {
      for (const to of VALUES) {
        expect([from, to, isWeaker(from, to)]).toEqual([from, to, hidesLess(to, from)]);
      }
    }
  });

  const KINDS: readonly [string, string][] = [
    ['names', 'Herr Meier called'],
    ['addresses', 'Musterstraße 4'],
    ['dates', '12.03.1984'],
    ['insurance numbers', 'A123456789'],
    ['long numbers', 'case 4829103756'],
    ['quoted text', 'lookup of "Anna Kunde" failed'],
    ['e-\u2060mail addresses', 'jane@acme.example'],
    ['phone numbers', '+49 170 1234567'],
    ['card numbers', '4111 1111 1111 1111'],
    ['IBANs', 'DE89370400440532013000'],
  ];

  test('names every kind of data that the rules of the desk will keep, and only when a change hides less', () => {
    for (const from of VALUES) {
      for (const to of VALUES) {
        const kept = KINDS.filter(
          ([, text]) =>
            redactRules.forProfile(from).redactText(text) !== text &&
            redactRules.forProfile(to).redactText(text) === text,
        ).map(([kind]) => kind);
        const sentence = keptSentence(from, to);
        expect([from, to, sentence]).toEqual([from, to, hidesLess(to, from) ? `New errors keep ${list(kept)}.` : null]);
        expect(brokenVoice(sentence ?? '').filter((broken) => !broken.startsWith('more than'))).toEqual([]);
      }
    }
    expect(keptSentence('standard', 'off')).toBe(
      'New errors keep e-\u2060mail addresses, phone numbers, card numbers and IBANs.',
    );
  });
});
