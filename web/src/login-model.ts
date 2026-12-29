import type { Installation } from '@web/api.ts';

const DEFAULT_RETURN = '/today';
const GOAL = 'desk.goal';

type GoalStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function unsafe(path: string): boolean {
  return [...path].some((char) => char === '\\' || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
}

export function wantedPage(raw: string | null): string | null {
  if (raw === null || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/login') || unsafe(raw)) {
    return null;
  }
  return raw;
}

export function safeReturnTo(raw: string | null): string {
  return wantedPage(raw) ?? DEFAULT_RETURN;
}

export function keepGoal(storage: GoalStorage | null, goal: string | null): void {
  try {
    if (goal === null) storage?.removeItem(GOAL);
    else storage?.setItem(GOAL, goal);
  } catch {
    return;
  }
}

export function keptGoal(storage: GoalStorage | null): string | null {
  try {
    return wantedPage(storage?.getItem(GOAL) ?? null);
  } catch {
    return null;
  }
}

type Sentence = { before: string; button: string; after: string };

const AGAIN = 'sign in again';
const GITHUB = 'Sign in with GitHub';
const FAILED: Sentence = { before: 'The sign-in failed.', button: 'Try again', after: ', or tell an admin.' };

function towards(goal: string | null): string {
  const path = goal?.split(/[?#]/)[0] ?? '';
  const ticket = /^\/tickets\/([A-Za-z][A-Za-z0-9]*-\d+)\/?$/.exec(path)?.[1];
  if (ticket !== undefined) return ` to open ${ticket.toUpperCase()}.`;
  if (path === '/connect' || path.startsWith('/connect/')) return ' to connect your AI client.';
  if (path === '/board') return ' to see the board.';
  if (path === '/settings' || path.startsWith('/settings/')) return ' to open the settings.';
  return ' to see what broke.';
}

function refusalOf(error: string, name: string): Sentence {
  switch (error) {
    case 'not-allowed':
    case 'not_allowed':
    case 'not_invited':
      return { before: `This GitHub account may not use ${name}. Ask an admin, then`, button: AGAIN, after: '.' };
    case 'state':
      return { before: 'This sign-in is no longer valid.', button: GITHUB, after: ' again.' };
    case 'provider':
      return { before: 'GitHub did not finish the sign-in.', button: 'Try again', after: ' in a moment.' };
    case 'account-conflict':
    case 'account_conflict':
      return { before: 'Another account here has this GitHub login. Ask an admin, then', button: AGAIN, after: '.' };
    default:
      return FAILED;
  }
}

export function signInSentence({
  error,
  signedOut,
  goal,
  name,
}: {
  error: string | null;
  signedOut: boolean;
  goal: string | null;
  name: string;
}): Sentence {
  if (error !== null && error !== '') return refusalOf(error, name);
  if (signedOut) return { before: 'You are signed out.', button: GITHUB, after: ' again.' };
  return { before: '', button: GITHUB, after: towards(goal) };
}

export function whoMaySignIn(rule: Installation['signIn']): string {
  switch (rule) {
    case 'invitation':
      return 'Only people an admin has invited can sign in.';
    case 'organization-or-invitation':
      return 'For GitHub organisation members and invited people.';
    default:
      return 'This desk’s admins decide who can sign in.';
  }
}
