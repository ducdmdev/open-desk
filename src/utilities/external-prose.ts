import type { LogUtility } from '@desk/utilities/log.ts';
import type { ProfileRules } from '@desk/utilities/redact.ts';

export const EXTERNAL_PROSE_LIMITS = {
  issue_title: 200,
  label: 64,
  pull_title: 200,
  check_name: 100,
} as const;

export const MAX_EXTERNAL_PROSE_INPUT = 65_536;

export type ExternalProseKind = keyof typeof EXTERNAL_PROSE_LIMITS;

export type ExternalProse =
  | { status: 'ok'; text: string; truncated: boolean }
  | { status: 'dropped'; code: 'empty' | 'sanitize_failed' };

export type ExternalProseDeps = { redact: Pick<ProfileRules, 'redactText'>; log: LogUtility };

const TRUNCATION_MARK = '...';
const INVISIBLE = /[\p{Cf}\p{Variation_Selector}]/gu;
const WHITESPACE_AND_CONTROLS = /[\p{Cc}\p{Z}]+/gu;

const DROPPED_EMPTY: ExternalProse = { status: 'dropped', code: 'empty' };

function flatten(value: string): string {
  return value
    .slice(0, MAX_EXTERNAL_PROSE_INPUT)
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(WHITESPACE_AND_CONTROLS, ' ')
    .trim();
}

function capped(text: string, limit: number): { text: string; truncated: boolean } {
  const points = Array.from(text);
  if (points.length <= limit) return { text, truncated: false };
  const kept = points
    .slice(0, limit - TRUNCATION_MARK.length)
    .join('')
    .trimEnd();
  return { text: `${kept}${TRUNCATION_MARK}`, truncated: true };
}

export function sanitizeExternalProse(
  deps: ExternalProseDeps,
  kind: ExternalProseKind,
  value: string | null | undefined,
): ExternalProse {
  if (value === null || value === undefined) return DROPPED_EMPTY;
  try {
    const flat = flatten(value);
    if (flat === '') return DROPPED_EMPTY;
    const redacted = deps.redact.redactText(deps.redact.redactText(flat));
    const { text, truncated } = capped(redacted, EXTERNAL_PROSE_LIMITS[kind]);
    return text === '' ? DROPPED_EMPTY : { status: 'ok', text, truncated };
  } catch {
    deps.log.warn('desk external prose dropped because sanitising failed', { kind, code: 'sanitize_failed' });
    return { status: 'dropped', code: 'sanitize_failed' };
  }
}
