import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, sideways } from './axe-checks.ts';
import { ALICE, failing, INSTALLATION, ok, openDoor } from './door-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const word = () => testId('sign-in-github');
const headline = () => page.getByRole('heading', { level: 1 });
const start = (goal: string) => `/api/auth/github/start?returnTo=${encodeURIComponent(goal)}`;

function watchClicks(): { prevented: boolean[]; stop: () => void } {
  const prevented: boolean[] = [];
  const listen = (event: MouseEvent) => {
    prevented.push(event.defaultPrevented);
    event.preventDefault();
  };
  window.addEventListener('click', listen);
  return { prevented, stop: () => window.removeEventListener('click', listen) };
}

beforeEach(async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  await page.viewport(1440, 900);
});

describe('the sign-in page', () => {
  test.each([
    { path: '/login', says: 'Sign in with GitHub to see what broke.' },
    { path: '/login?returnTo=%2Ftickets%2FSHOP-1', says: 'Sign in with GitHub to open SHOP-1.' },
    { path: '/login?signedOut=1', says: 'You are signed out. Sign in with GitHub again.' },
    {
      path: '/login?error=not-allowed',
      says: 'This GitHub account may not use open-desk. Ask an admin, then sign in again.',
    },
    { path: '/login?error=state', says: 'This sign-in is no longer valid. Sign in with GitHub again.' },
    { path: '/login?error=provider', says: 'GitHub did not finish the sign-in. Try again in a moment.' },
    {
      path: '/login?error=account-conflict',
      says: 'Another account here has this GitHub login. Ask an admin, then sign in again.',
    },
    { path: '/login?error=brand-new', says: 'The sign-in failed. Try again, or tell an admin.' },
  ])('$path says one sentence whose word starts the sign-in', async ({ path, says }) => {
    await openDoor(path, { 'GET /api/me': failing(401, 'unauthenticated') });

    await expect.element(headline()).toHaveTextContent(says);
    await expect.element(word()).toBeVisible();
    await expect
      .element(testId('login-allow-hint'))
      .toHaveTextContent('For GitHub organisation members and invited people.');
    for (const width of [1440, 390, 320]) {
      await page.viewport(width, 844);
      await expect.poll(sideways, { message: `${width}px` }).toEqual([]);
    }
    await page.viewport(390, 844);
    await inBothModes();
  });

  test('says who can sign in where only invitations count, and nothing is promised before it is known', async () => {
    await openDoor('/login', {
      'GET /api/installation': ok({ ...INSTALLATION, name: 'Acme Desk', signIn: 'invitation' }),
    });

    await expect.element(testId('login-allow-hint')).toHaveTextContent('Only people an admin has invited can sign in.');
    await expect.element(page.getByText('Acme Desk')).toBeVisible();
    await expect.poll(() => document.title).toBe('Sign in · Acme Desk');
  });

  test('takes the goal of an address with a part of its own, and no goal to another site', async () => {
    await openDoor('/login?returnTo=%2Ftickets%2FSHOP-1%3Fat%3Dnew');
    await expect.element(word()).toHaveAttribute('href', start('/tickets/SHOP-1?at=new'));
  });

  test.each(['https://elsewhere.example', '//elsewhere.example', '/\\elsewhere.example', 'javascript:alert(1)'])(
    'goes to Today instead of %s',
    async (goal) => {
      await openDoor(`/login?returnTo=${encodeURIComponent(goal)}`);

      await expect.element(word()).toHaveAttribute('href', start('/today'));
      await expect.element(headline()).toHaveTextContent('to see what broke.');
    },
  );

  test('keeps the goal of a refused sign-in for the next try, in the same tab', async () => {
    const clicks = watchClicks();
    try {
      await openDoor('/login?returnTo=%2Ftickets%2FSHOP-1%3Fat%3Dnew');
      await word().click();
    } finally {
      clicks.stop();
    }

    await openDoor('/login?error=provider');

    await expect.element(word().last()).toHaveAttribute('href', start('/tickets/SHOP-1?at=new'));
  });

  test('says that GitHub is being opened, and opens it once', async () => {
    await openDoor('/login?error=provider');
    const clicks = watchClicks();
    try {
      await word().click();
      await expect.element(word()).toHaveTextContent('Opening GitHub');
      await expect.element(word()).toHaveAttribute('aria-disabled', 'true');
      await word().click({ force: true });

      expect(clicks.prevented).toEqual([false, true]);
    } finally {
      clicks.stop();
    }
    await inBothModes();
  });

  test('is ready again when the browser shows it from its memory', async () => {
    await openDoor('/login');
    const clicks = watchClicks();
    try {
      await word().click();
      await expect.element(word()).toHaveTextContent('Opening GitHub');
    } finally {
      clicks.stop();
    }

    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));

    await expect.element(word()).toHaveTextContent('Sign in with GitHub');
  });

  test('leaves the word alone when it is opened in another tab', async () => {
    await openDoor('/login');
    const clicks = watchClicks();
    try {
      await word().click({ modifiers: ['Meta'] });

      await expect.element(word()).toHaveTextContent('Sign in with GitHub');
    } finally {
      clicks.stop();
    }
  });

  test('is started from the keyboard, by the one word', async () => {
    await openDoor('/login');
    await expect.element(word()).toBeVisible();
    const clicks = watchClicks();
    try {
      await userEvent.tab();
      await expect.element(word()).toHaveFocus();
      await userEvent.keyboard('{Enter}');

      await expect.element(word()).toHaveTextContent('Opening GitHub');
      expect(clicks.prevented).toEqual([false]);
    } finally {
      clicks.stop();
    }
  });

  test('gives its sentence the focus after signing out or a refusal', async () => {
    await openDoor('/login?signedOut=1');

    await expect.element(headline()).toHaveFocus();
  });
});

describe('the new tab of a session that ended', () => {
  test('says that it can be closed', async () => {
    await openDoor('/signed-in');

    await expect.element(headline()).toHaveTextContent('You are signed in again. Close this tab.');
    await expect.element(headline()).toHaveFocus();
    await expect.element(testId('signed-in')).toHaveTextContent('What you typed is still in the other tab.');
    await expect.poll(() => document.title).toBe('Signed in · open-desk');
    await page.viewport(390, 844);
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
  });

  test('asks somebody who is not signed in to sign in first', async () => {
    const desk = await openDoor('/signed-in', { 'GET /api/me': failing(401, 'unauthenticated') });

    await expect.element(word()).toHaveAttribute('href', start('/signed-in'));
    expect(desk.path()).toBe('/login?returnTo=%2Fsigned-in');
  });

  test('says when the desk does not answer, and asks again', async () => {
    const desk = await openDoor('/signed-in', { 'GET /api/me': 'offline' });
    await expect.element(headline()).toHaveTextContent('The desk does not answer.');
    desk.answers.set('GET /api/me', ok(ALICE));

    await page.getByRole('button', { name: 'Try again' }).click();

    await expect.element(headline()).toHaveTextContent('You are signed in again.');
  });

  test('gives the focus to the answer after Try again, also when it fails again', async () => {
    const desk = await openDoor('/signed-in', { 'GET /api/me': 'offline' });
    await expect.element(headline()).toHaveTextContent('The desk does not answer.');

    await page.getByRole('button', { name: 'Try again' }).click();

    await expect.element(headline()).toHaveFocus();
    desk.answers.set('GET /api/me', ok(ALICE));
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.element(headline()).toHaveTextContent('You are signed in again.');
    await expect.element(headline()).toHaveFocus();
  });
});
