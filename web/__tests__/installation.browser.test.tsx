import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openShell } from './shell-desk.tsx';

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('a desk that cannot be reached', () => {
  test('is still called what it was called at the last visit', async () => {
    window.localStorage.setItem('desk.installation', JSON.stringify({ name: 'Acme Desk', accent: '#0b7285' }));

    await openShell('/board', { reachable: false });

    await expect.element(page.getByTestId('session-error')).toHaveTextContent('Acme Desk');
    await expect.element(page.getByTestId('session-error')).toHaveTextContent('The desk does not answer.');
  });
});
