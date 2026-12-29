import {
  anyEmails,
  anyIbans,
  anyPhoneNumbers,
  birthDates,
  cardNumbers,
  type Detector,
  detect,
  emails,
  healthInsuranceNumbers,
  ibans,
  isoDates,
  longNumbers,
  midnightDates,
  pensionNumbers,
  personFields,
  personNouns,
  phoneNumbers,
  postcodes,
  quotedValues,
  salutations,
  secrets,
  shieldTimestamps,
  shieldUuids,
  streets,
} from '@desk/utilities/detectors.ts';
import {
  type FreeTextGateOptions,
  type FreeTextRule,
  type FreeTextVerdict,
  freeTextGate,
  normaliseTyped,
  strictFreeTextGate,
} from '@desk/utilities/free-text-gate.ts';
import { maskModelSecrets } from '@desk/utilities/secret-mask.ts';
import { extractFrames, filterFrames, type RedactedFrame } from '@desk/utilities/stack-frames.ts';
import { storableText } from '@desk/utilities/storable-text.ts';
import { atom } from '@pumped-fn/lite';

export type { RedactedFrame };

export const PRIVACY_PROFILES = ['off', 'standard', 'healthcare-de'] as const;

export type PrivacyProfile = (typeof PRIVACY_PROFILES)[number];

export function hidesLess(profile: PrivacyProfile, than: PrivacyProfile): boolean {
  return PRIVACY_PROFILES.indexOf(profile) < PRIVACY_PROFILES.indexOf(than);
}

export type CauseIssue = { path: (string | number)[]; code: string };

export type GateOptions = Pick<FreeTextGateOptions, 'ignoreLeadingListMarker'> & { strict?: boolean };

export type ProfileRules = {
  redactText(value: string): string;
  isClean(value: string): boolean;
  storableText(value: string): string;
  gate(input: string, evidenceTexts?: readonly string[], options?: GateOptions): FreeTextVerdict;
  reduceCause(raw: string): CauseIssue[];
  extractFrames(stacktrace: string): RedactedFrame[];
  filterFrames(frames: readonly RedactedFrame[]): RedactedFrame[];
  keptTitle(title: string): string | null;
  modelMessage(message: string): string | null;
  modelNote(note: string): string | null;
  modelRules: ModelRules;
  confirmsPersonalData: boolean;
  namesAsStored: boolean;
};

export type ModelRules = 'open' | 'personal_data' | 'patient_data';

export type RedactUtility = {
  strictest: ProfileRules;
  forProfile(profile: PrivacyProfile | null | undefined): ProfileRules;
  strictestOf(profiles: readonly PrivacyProfile[]): ProfileRules;
  secretGate: ProfileRules['gate'];
};

const MAX_CAUSE_ISSUES = 10;
const MAX_PATH_SEGMENTS = 12;

const STANDARD_DETECTORS: readonly Detector[] = [secrets, emails, ibans, cardNumbers, phoneNumbers];

const SECRETS_ONLY: readonly Detector[] = [shieldUuids, shieldTimestamps, secrets];

const STANDARD: readonly Detector[] = [shieldUuids, shieldTimestamps, ...STANDARD_DETECTORS];

const HEALTHCARE: readonly Detector[] = [
  shieldUuids,
  midnightDates,
  shieldTimestamps,
  ...STANDARD_DETECTORS,
  personFields,
  anyEmails,
  anyIbans,
  pensionNumbers,
  healthInsuranceNumbers,
  birthDates,
  isoDates,
  anyPhoneNumbers,
  streets,
  postcodes,
  salutations,
  personNouns,
  longNumbers,
  quotedValues,
];

const SECRET_WHEN_TYPED: readonly (readonly [FreeTextRule, Detector])[] = [['secret', secrets]];

const REFUSED_WHEN_TYPED: readonly (readonly [FreeTextRule, Detector])[] = [
  ...SECRET_WHEN_TYPED,
  ['iban', ibans],
  ['card', cardNumbers],
];

const ZOD_ISSUE_CODES = new Set([
  'invalid_type',
  'too_big',
  'too_small',
  'invalid_format',
  'invalid_string',
  'not_multiple_of',
  'unrecognized_keys',
  'invalid_union',
  'invalid_union_discriminator',
  'invalid_key',
  'invalid_element',
  'invalid_value',
  'invalid_literal',
  'invalid_enum_value',
  'invalid_date',
  'invalid_arguments',
  'invalid_return_type',
  'invalid_intersection_types',
  'not_finite',
  'custom',
]);

const ERROR_CODE = /^[A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)+$/;

const SAFE_PATH_SEGMENT = /^[a-z_$][\w$]{0,63}$/;

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function issueList(value: unknown, depth: number): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return null;
  if (Array.isArray(value.issues)) return value.issues;
  if (depth < 2 && typeof value.message === 'string') return issueList(parseJson(value.message), depth + 1);
  return null;
}

function safeSegment(segment: unknown): string | number {
  if (typeof segment === 'number' && Number.isInteger(segment) && segment >= 0) return segment;
  if (typeof segment === 'string' && SAFE_PATH_SEGMENT.test(segment)) return segment;
  return '<key>';
}

function reduceIssue(issue: unknown): CauseIssue | null {
  if (!isRecord(issue) || typeof issue.code !== 'string' || !ZOD_ISSUE_CODES.has(issue.code)) return null;
  const path = Array.isArray(issue.path) ? issue.path.slice(0, MAX_PATH_SEGMENTS).map(safeSegment) : [];
  return { path, code: issue.code };
}

function reduceCause(raw: string): CauseIssue[] {
  const parsed = parseJson(raw);
  const issues = issueList(parsed, 0);
  if (issues !== null) {
    return issues
      .map(reduceIssue)
      .filter((issue): issue is CauseIssue => issue !== null)
      .slice(0, MAX_CAUSE_ISSUES);
  }
  if (isRecord(parsed) && typeof parsed.code === 'string' && ERROR_CODE.test(parsed.code)) {
    return detect(HEALTHCARE, parsed.code) === parsed.code ? [{ path: [], code: parsed.code }] : [];
  }
  return [];
}

type Base = Pick<
  ProfileRules,
  | 'redactText'
  | 'gate'
  | 'keptTitle'
  | 'modelMessage'
  | 'modelNote'
  | 'modelRules'
  | 'confirmsPersonalData'
  | 'namesAsStored'
>;

const healthcareText = (value: string): string => detect(HEALTHCARE, value);

function rulesOf(base: Base): ProfileRules {
  const isClean = (value: string): boolean => base.redactText(value) === value;
  return {
    ...base,
    isClean,
    storableText: (value) => storableText(value, (joined) => healthcareText(joined) === joined),
    reduceCause,
    extractFrames: (stacktrace) => extractFrames(stacktrace, isClean),
    filterFrames: (frames) => filterFrames(frames, isClean),
  };
}

function typedGate(refused: typeof REFUSED_WHEN_TYPED): ProfileRules['gate'] {
  return (input) => {
    const text = normaliseTyped(input);
    if (text.trim() === '') return { ok: false, rule: 'empty' };
    const found = refused.find(([, detector]) => detect([shieldUuids, shieldTimestamps, detector], text) !== text);
    return found === undefined ? { ok: true } : { ok: false, rule: found[0] };
  };
}

const secretsText = (value: string): string => detect(SECRETS_ONLY, value);

const offRules = rulesOf({
  redactText: secretsText,
  gate: typedGate(SECRET_WHEN_TYPED),
  keptTitle: secretsText,
  modelMessage: maskModelSecrets,
  modelNote: maskModelSecrets,
  modelRules: 'open',
  confirmsPersonalData: false,
  namesAsStored: true,
});

const standardText = (value: string): string => detect(STANDARD, value);

const standardRules = rulesOf({
  redactText: standardText,
  gate: typedGate(REFUSED_WHEN_TYPED),
  keptTitle: standardText,
  modelMessage: (message) => maskModelSecrets(standardText(message)),
  modelNote: (note) => maskModelSecrets(standardText(note)),
  modelRules: 'personal_data',
  confirmsPersonalData: false,
  namesAsStored: true,
});

const healthcareClean = { isClean: (value: string): boolean => healthcareText(value) === value };

const refuseTyped = typedGate(REFUSED_WHEN_TYPED);

function keptWhenStrict(value: string): string | null {
  return strictFreeTextGate(healthcareClean, value, []).ok && refuseTyped(value).ok ? value : null;
}

const healthcareRules = rulesOf({
  redactText: healthcareText,
  gate: (input, evidenceTexts = [], options = {}) => {
    const typed = refuseTyped(input);
    if (!typed.ok && typed.rule === 'secret') return typed;
    const verdict =
      options.strict === true
        ? strictFreeTextGate(healthcareClean, input, evidenceTexts)
        : freeTextGate(healthcareClean, input, evidenceTexts, options);
    return verdict.ok ? typed : verdict;
  },
  keptTitle: keptWhenStrict,
  modelMessage: () => null,
  modelNote: keptWhenStrict,
  modelRules: 'patient_data',
  confirmsPersonalData: true,
  namesAsStored: false,
});

const RULES: Record<PrivacyProfile, ProfileRules> = {
  off: offRules,
  standard: standardRules,
  'healthcare-de': healthcareRules,
};

function forProfile(profile: PrivacyProfile | null | undefined): ProfileRules {
  return profile === null || profile === undefined ? healthcareRules : RULES[profile];
}

function strictestOf(profiles: readonly PrivacyProfile[]): ProfileRules {
  const found = [...PRIVACY_PROFILES].reverse().find((profile) => profiles.includes(profile));
  return forProfile(found);
}

export const redactRules: RedactUtility = {
  strictest: healthcareRules,
  forProfile,
  strictestOf,
  secretGate: offRules.gate,
};

export const redactUtility = atom({
  factory: (): RedactUtility => redactRules,
});
