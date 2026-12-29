import type { LoginRefusalReason } from '@desk/domain/login.ts';
import { keepGoal, keptGoal, safeReturnTo, signInSentence, wantedPage, whoMaySignIn } from '@web/login-model.ts';
import { describe, expect, test } from 'vitest';

const ADDRESS_CODES: Record<LoginRefusalReason, string> = {
  state: 'state',
  provider: 'provider',
  not_allowed: 'not-allowed',
  account_conflict: 'account-conflict',
};

const NAME = 'Acme Desk';
const said = (error: string | null, signedOut = false, goal: string | null = null) => {
  const { before, button, after } = signInSentence({ error, signedOut, goal, name: NAME });
  return `${before === '' ? '' : `${before} `}[${button}]${after}`;
};

describe('the one sentence of the sign-in page', () => {
  test.concurrent.each([
    { goal: null, says: '[Sign in with GitHub] to see what broke.' },
    { goal: '/', says: '[Sign in with GitHub] to see what broke.' },
    { goal: '/archive?text=voucher', says: '[Sign in with GitHub] to see what broke.' },
    { goal: '/tickets/SHOP-1', says: '[Sign in with GitHub] to open SHOP-1.' },
    { goal: '/tickets/shop-12?at=new', says: '[Sign in with GitHub] to open SHOP-12.' },
    { goal: '/board?project=SHOP', says: '[Sign in with GitHub] to see the board.' },
    { goal: '/connect', says: '[Sign in with GitHub] to connect your AI client.' },
    { goal: '/connect/authorize?request=oar_1', says: '[Sign in with GitHub] to connect your AI client.' },
    { goal: '/settings/projects', says: '[Sign in with GitHub] to open the settings.' },
    { goal: '/boardroom', says: '[Sign in with GitHub] to see what broke.' },
  ])('names the goal of $goal', ({ goal, says }) => {
    expect(said(null, false, goal)).toBe(says);
  });

  test.concurrent('says that signing out worked', ({ expect }) => {
    expect(said(null, true)).toBe('You are signed out. [Sign in with GitHub] again.');
  });

  test.concurrent.each([
    ['not-allowed', 'This GitHub account may not use Acme Desk. Ask an admin, then [sign in again].'],
    ['not_invited', 'This GitHub account may not use Acme Desk. Ask an admin, then [sign in again].'],
    ['state', 'This sign-in is no longer valid. [Sign in with GitHub] again.'],
    ['provider', 'GitHub did not finish the sign-in. [Try again] in a moment.'],
    ['account-conflict', 'Another account here has this GitHub login. Ask an admin, then [sign in again].'],
    ['something-new', 'The sign-in failed. [Try again], or tell an admin.'],
    ['__proto__', 'The sign-in failed. [Try again], or tell an admin.'],
    ['constructor', 'The sign-in failed. [Try again], or tell an admin.'],
    ['<script>', 'The sign-in failed. [Try again], or tell an admin.'],
  ])('gives %s its reason and what to do', (error, says) => {
    expect(said(error, true, '/tickets/SHOP-1')).toBe(says);
  });

  test.concurrent('covers every reason the desk refuses a sign-in for', ({ expect }) => {
    const sentences = Object.values(ADDRESS_CODES).map((code) => said(code));

    expect(new Set([...sentences, said('something-new')]).size).toBe(sentences.length + 1);
  });

  test.concurrent('takes an empty error for none', ({ expect }) => {
    expect(said('')).toBe('[Sign in with GitHub] to see what broke.');
  });
});

describe('who the sign-in page says may enter', () => {
  test.concurrent('speaks of no organisation where only invitations count', ({ expect }) => {
    expect(whoMaySignIn('invitation')).toBe('Only people an admin has invited can sign in.');
  });

  test.concurrent('names both ways in, and not the organisation', ({ expect }) => {
    expect(whoMaySignIn('organization-or-invitation')).toBe('For GitHub organisation members and invited people.');
  });

  test.concurrent('promises neither before the desk has said', ({ expect }) => {
    for (const unknown of [null, undefined]) {
      expect(whoMaySignIn(unknown)).toBe('This desk’s admins decide who can sign in.');
    }
  });
});

describe('where the sign-in returns to', () => {
  test.concurrent.each([
    { raw: '/tickets/SHOP-12?at=new', to: '/tickets/SHOP-12?at=new' },
    { raw: '/board?project=SHOP#top', to: '/board?project=SHOP#top' },
    { raw: null, to: '/today' },
    { raw: '', to: '/today' },
    { raw: 'https://elsewhere.example', to: '/today' },
    { raw: '//elsewhere.example', to: '/today' },
    { raw: '/\\elsewhere.example', to: '/today' },
    { raw: '/\t/elsewhere.example', to: '/today' },
    { raw: 'javascript:alert(1)', to: '/today' },
    { raw: '/login?returnTo=%2Fboard', to: '/today' },
  ])('$raw goes to $to', ({ raw, to }) => {
    expect(safeReturnTo(raw)).toBe(to);
  });

  test.concurrent('keeps the goal of a sign-in that was refused, and no other site', ({ expect }) => {
    const kept = new Map<string, string>();
    const storage = {
      setItem: (name: string, value: string) => kept.set(name, value),
      getItem: (name: string) => kept.get(name) ?? null,
      removeItem: (name: string) => kept.delete(name),
    };

    keepGoal(storage, wantedPage('/tickets/SHOP-1?at=new'));
    expect(keptGoal(storage)).toBe('/tickets/SHOP-1?at=new');
    keepGoal(storage, null);
    expect(keptGoal(storage)).toBeNull();
    kept.set('desk.goal', 'https://elsewhere.example');
    expect(keptGoal(storage)).toBeNull();
  });

  test.concurrent('goes on without a storage that refuses it', ({ expect }) => {
    const refusing = () => {
      throw new Error('blocked');
    };
    const storage = { setItem: refusing, getItem: refusing, removeItem: refusing };

    expect(() => keepGoal(storage, '/board')).not.toThrow();
    expect(keptGoal(storage)).toBeNull();
    expect(keptGoal(null)).toBeNull();
  });
});
