import type { PrivacyProfile } from '@web/api.ts';
import { list } from '@web/say.ts';

type Profile = {
  value: PrivacyProfile;
  label: string;
  strictness: number;
  hidden: string;
  line: string;
  stays: string;
  typed: string;
  agent: string;
  files: string | null;
};

const PROFILES: Record<PrivacyProfile, Profile> = {
  standard: {
    value: 'standard',
    label: 'Standard',
    strictness: 1,
    hidden: 'e-\u2060mail addresses, phone and card numbers',
    line: 'E-mail addresses, phone and card numbers, IBANs, passwords, keys.',
    stays: 'Names, addresses, dates and insurance numbers stay readable.',
    typed: 'Refused with an IBAN, card number, password or key.',
    agent: 'Reads the error as stored.',
    files: null,
  },
  'healthcare-de': {
    value: 'healthcare-de',
    label: 'Healthcare (Germany)',
    strictness: 2,
    hidden: 'what looks like patient data',
    line: 'Also names, addresses, dates and insurance numbers.',
    stays: 'Some names can still appear.',
    typed: 'Refused with anything that looks like patient data.',
    agent: 'Never reads the message of an error.',
    files: 'Every file asks for a confirmation.',
  },
  off: {
    value: 'off',
    label: 'Off',
    strictness: 0,
    hidden: 'only passwords and keys',
    line: 'Only passwords and keys.',
    stays: 'Personal data stays readable.',
    typed: 'Refused with a password or key.',
    agent: 'Reads the error as stored.',
    files: null,
  },
};

export const PRIVACY_PROFILES: readonly Profile[] = [PROFILES.standard, PROFILES['healthcare-de'], PROFILES.off];

export function privacyProfile(value: PrivacyProfile): Profile {
  return PROFILES[value];
}

export function isWeaker(from: PrivacyProfile, to: PrivacyProfile): boolean {
  return PROFILES[to].strictness < PROFILES[from].strictness;
}

const KINDS = [
  { said: 'names', from: 2 },
  { said: 'addresses', from: 2 },
  { said: 'dates', from: 2 },
  { said: 'insurance numbers', from: 2 },
  { said: 'long numbers', from: 2 },
  { said: 'quoted text', from: 2 },
  { said: 'e-\u2060mail addresses', from: 1 },
  { said: 'phone numbers', from: 1 },
  { said: 'card numbers', from: 1 },
  { said: 'IBANs', from: 1 },
] as const;

export function keptSentence(from: PrivacyProfile, to: PrivacyProfile): string | null {
  if (!isWeaker(from, to)) return null;
  const kept = KINDS.filter((kind) => kind.from <= PROFILES[from].strictness && kind.from > PROFILES[to].strictness);
  return `New errors keep ${list(kept.map((kind) => kind.said))}.`;
}

type Part = string | { is: string; stored: string; from: number };

const PARTS: readonly Part[] = [
  'Payment failed for ',
  { is: 'jane.doe@acme.example', stored: '<email>', from: 1 },
  ' (Patient: ',
  { is: 'Anna Kunde', stored: '<name>', from: 2 },
  ', born ',
  { is: '12.03.1984', stored: '<dob>', from: 2 },
  ', ',
  { is: 'Hauptstraße 12', stored: '<address>', from: 2 },
  ', insured as ',
  { is: 'A123456789', stored: '<kvnr>', from: 2 },
  ', IBAN ',
  { is: 'DE89370400440532013000', stored: '<iban>', from: 1 },
  ', phone ',
  { is: '+49 170 1234567', stored: '<phone>', from: 1 },
  '), password=',
  { is: 'hunter2-example', stored: '<secret>', from: 0 },
];

type ExamplePiece = { text: string; mark: 'hidden' | 'readable' | null };

export function privacyExample(profile: PrivacyProfile): ExamplePiece[] {
  const { strictness } = PROFILES[profile];
  return PARTS.map((part): ExamplePiece => {
    if (typeof part === 'string') return { text: part, mark: null };
    return strictness >= part.from ? { text: part.stored, mark: 'hidden' } : { text: part.is, mark: 'readable' };
  });
}
