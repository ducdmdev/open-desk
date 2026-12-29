import type { ApiError, Installation, InstallationSettings } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { type Changed, differing } from '@web/settings-save-model.ts';
import { DEFAULT_ACCENT, deriveAccent } from '@web/theme/accent.ts';
import { oklchOf, parseHex } from '@web/theme/color.ts';
import type { Mode } from '@web/theme/neutrals.ts';
import { SWATCHES } from '@web/theme/swatches.ts';

export type LookValues = InstallationSettings;

type LookRefusal = { errors: Partial<Record<keyof LookValues, string>>; problem: string | null };

export const LOOK_NAMES: Record<keyof LookValues, string> = { name: 'Name', accent: 'Accent' };

export const NAME_HINT = 'Also on the sign-in page and in AI clients.';
export const CODE_HINT = 'Paste the code of your company colour.';
export const SAME_FOR_ALL = 'Everybody sees the same name and accent.';

const NAME_LENGTH = 40;
const CONTROL_CHARACTER = /\p{Cc}/u;
export const NOT_A_COLOR = `Write it like ${DEFAULT_ACCENT}.`;

export function hexOf(text: string): string | null {
  const typed = text.trim().toLowerCase().replace(/^#?/, '#');
  return /^#[0-9a-f]{6}$/.test(typed) ? typed : null;
}

export function savedLook({ name, accent }: Installation): { values: LookValues; revision: string } {
  return { values: { name, accent }, revision: JSON.stringify([name, accent]) };
}

function stored({ name, accent }: LookValues): LookValues {
  return { name: name.trim(), accent: hexOf(accent) ?? accent.trim() };
}

export const lookChanged: Changed<LookValues> = (base, draft) => differing(stored(base), stored(draft));

export function lookRequest(
  latest: LookValues,
  values: LookValues,
  changed: readonly (keyof LookValues)[],
): LookValues {
  const next = stored(values);
  return {
    name: changed.includes('name') ? next.name : latest.name,
    accent: changed.includes('accent') ? next.accent : latest.accent,
  };
}

function nameProblem(name: string): string | null {
  const typed = name.trim();
  if (typed === '') return 'The desk needs a name.';
  if (typed.length > NAME_LENGTH) return `At most ${NAME_LENGTH} characters.`;
  return CONTROL_CHARACTER.test(typed) ? 'A name has no tabs or line breaks.' : null;
}

export function checkLook(values: LookValues): LookRefusal | null {
  const name = nameProblem(values.name);
  const accent = hexOf(values.accent) === null ? NOT_A_COLOR : null;
  if (name === null && accent === null) return null;
  return { errors: { ...(name === null ? {} : { name }), ...(accent === null ? {} : { accent }) }, problem: null };
}

export function lookRefusal(error: ApiError): LookRefusal {
  if (error.kind !== 'request_failed') return { errors: {}, problem: describeApiError(error) };
  if (error.status === 403) return { errors: {}, problem: 'Only admins change this.' };
  const fields = error.detail?.fields ?? [];
  const errors = {
    ...(fields.includes('name') ? { name: 'The desk cannot use this name.' } : {}),
    ...(fields.includes('accent') ? { accent: NOT_A_COLOR } : {}),
  };
  return { errors, problem: Object.keys(errors).length === 0 ? describeApiError(error) : null };
}

export function deskSentence(name: string): string {
  return `This desk is called ${name}.`;
}

export function colorName(hex: string | null): string {
  if (hex === null) return '';
  return SWATCHES.find(([known]) => known === hex)?.[1] ?? 'Your own';
}

const MODE_NAMES: Record<Mode, string> = { light: 'Light', dark: 'Dark' };

export function sampleCaption(mode: Mode, accent: string): string {
  const set = deriveAccent(accent)[mode];
  if (!set.corrected) return MODE_NAMES[mode];
  const lighter = oklchOf(parseHex(set.colors.solid)).l > oklchOf(parseHex(accent)).l;
  return `${MODE_NAMES[mode]}, made ${lighter ? 'lighter' : 'darker'} to stay readable`;
}
