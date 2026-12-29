import { PHI_CORPUS } from '@tests/fixtures/phi-corpus.ts';

export const PERSON_NAMES: readonly string[] = [
  'Erika Mustermann',
  'Mustermann',
  'Hans-Jürgen Weißgerber',
  'Weißgerber',
  'Özlem Yıldırım',
  'Yıldırım',
];

export const UNRECOGNISED_CORPUS: readonly string[] = [
  ...PERSON_NAMES,
  '12.04.80',
  '03.07.56',
  'E11.9',
  'F32.1',
  'I10',
  'Diabetes mellitus Typ 2',
  'mittelgradige depressive Episode',
  'essentielle Hypertonie',
  'Versichertennummer',
  'Geburtsdatum',
];

export const RECOGNISED_CORPUS: readonly string[] = PHI_CORPUS.filter((entry) => !UNRECOGNISED_CORPUS.includes(entry));

export const CORPUS_TEXTS: readonly string[] = [
  ...RECOGNISED_CORPUS,
  RECOGNISED_CORPUS.join(', '),
  RECOGNISED_CORPUS.join(' '),
];

export type CorpusPullRequest = { title: string; body: string };

export function corpusPullRequest(entries: readonly string[]): CorpusPullRequest {
  return {
    title: `Fix billing for ${entries.join(', ')}`,
    body: ['## Fix billing', '', ...entries.map((entry) => `- seen with ${entry}`), '', 'Closes #123'].join('\n'),
  };
}
