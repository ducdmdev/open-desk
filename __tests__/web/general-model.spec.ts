import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ProjectView } from '@web/api.ts';
import {
  checkGeneral,
  generalChanged,
  generalPatch,
  generalRefusal,
  generalValues,
  named,
  removalSentence,
  ticketsSentence,
} from '@web/general-model.ts';
import { describe, expect, test } from 'vitest';

const SHOP: ProjectView = {
  key: 'SHOP',
  name: 'Online shop',
  description: 'The web shop.',
  isDefault: false,
  repos: [],
  areaLabels: ['basket', 'checkout'],
  issueLabels: [],
  workRules: null,
  privacy: 'standard',
  agentEnabled: true,
  agentDailyUsdCap: null,
  revision: 3,
};

describe('the form of General', () => {
  test('holds the project as text, and nothing for what is not set', () => {
    expect(generalValues(SHOP)).toEqual({
      name: 'Online shop',
      description: 'The web shop.',
      workRules: '',
      areaLabels: 'basket, checkout',
    });
  });

  test('counts only what would be stored differently as changed', () => {
    const base = generalValues(SHOP);

    expect(generalChanged(base, { ...base, name: ' Online shop ', areaLabels: 'checkout,  basket, basket' })).toEqual(
      [],
    );
    expect(generalChanged(base, { ...base, description: '', workRules: 'Test first.' })).toEqual([
      'description',
      'workRules',
    ]);
  });

  test('sends only what changed, as the server stores it, with the revision it was read at', () => {
    const values = { name: ' Shop ', description: ' ', workRules: 'Test first.\n', areaLabels: 'a, b, a' };

    expect(generalPatch(values, ['name', 'description', 'areaLabels'], 3)).toEqual({
      revision: 3,
      name: 'Shop',
      description: null,
      areaLabels: ['a', 'b'],
    });
    expect(generalPatch(values, ['workRules'], 4)).toEqual({ revision: 4, workRules: 'Test first.' });
  });

  test('refuses at its field what the server would refuse, in the words of the desk', () => {
    const values = { ...generalValues(SHOP), name: ' ', areaLabels: 'Payment' };

    expect(checkGeneral(values)).toEqual({
      errors: {
        name: 'A name has 1 to 64 characters.',
        areaLabels: 'Write “Payment” in lower case, without spaces.',
      },
      problem: null,
    });
    expect(checkGeneral(generalValues(SHOP))).toBeNull();
  });

  test.each([
    ['basket, big cart', 'Write “big cart” in lower case, without spaces.'],
    ['basket, CART', 'Write “CART” in lower case, without spaces.'],
    ['pay$', 'Write “pay$” with letters, digits and dashes.'],
    ['-pay', 'Start “-pay” with a letter or digit.'],
    ['ticket-1234567', '“ticket-1234567” has 6 digits in a row.'],
    ['x'.repeat(51), 'A label has at most 50 characters.'],
  ])('says of the labels %s: %s', (areaLabels, said) => {
    expect(checkGeneral({ ...generalValues(SHOP), areaLabels })).toEqual({
      errors: { areaLabels: said },
      problem: null,
    });
    expect(brokenVoice(said)).toEqual([]);
  });

  test('says the rule of labels where the desk does not name the one it refuses', () => {
    const refused = generalRefusal({
      kind: 'request_failed',
      status: 400,
      code: 'invalid_project',
      detail: { projectProblems: [{ field: 'areaLabels', code: 'invalid' }] },
    });

    expect(refused).toEqual({ errors: { areaLabels: 'A label is lower case, without spaces.' }, problem: null });
  });

  test('places a refusal of the server at its field, or says it where no field fits', () => {
    const taken = generalRefusal({
      kind: 'request_failed',
      status: 409,
      code: 'name_taken',
      detail: { projectConflicts: [{ value: 'Kiosk', key: 'KIOSK' }] },
    });
    const gone = generalRefusal({ kind: 'request_failed', status: 404, code: 'project_not_found' });

    expect(taken).toEqual({
      errors: { name: 'Project KIOSK is already named “Kiosk”. Choose another name.' },
      problem: null,
    });
    expect(gone).toEqual({ errors: {}, problem: 'This project is gone. Nothing was saved.' });
  });
});

describe('the sentences of General', () => {
  test('say how many tickets it has and how their keys look', () => {
    expect(ticketsSentence('SHOP', 1)).toBe('1 ticket, with keys such as SHOP-1.');
    expect(ticketsSentence('SHOP', 1204)).toBe('1,204 tickets, with keys such as SHOP-1.');
  });

  test('say what is still in a project that somebody wants to remove', () => {
    expect(removalSentence(12, 1)).toBe('It still holds 12 tickets and 1 error source.');
    expect(removalSentence(1, 0)).toBe('It still holds 1 ticket.');
    expect(removalSentence(0, 2)).toBe('It still holds 2 error sources.');
    expect(removalSentence(0, 0)).toBeNull();
  });

  test('end a name with a full stop, unless it has its own end', () => {
    expect(named('Online shop')).toBe('Online shop.');
    expect(named('Acme Inc.')).toBe('Acme Inc.');
    expect(named('Why?')).toBe('Why?');
  });

  test('keep the voice of the desk', () => {
    const said = [ticketsSentence('SHOP', 12), removalSentence(12, 1) ?? '', named('Online shop')];

    expect(said.flatMap(brokenVoice)).toEqual([]);
  });
});
