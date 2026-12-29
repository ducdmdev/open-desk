import type { Installation } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { installationName, loadInstallation } from '@web/installation.ts';
import { signInSentence } from '@web/login-model.ts';
import { describe, expect, test } from 'vitest';

function answering(installation: Installation) {
  return { installation: async () => ({ ok: true as const, data: installation }) };
}

function sentences() {
  return [
    describeApiError({ kind: 'request_failed', status: 403, code: 'origin_mismatch' }),
    signInSentence({ error: 'not-allowed', signedOut: false, goal: null, name: installationName() }).before,
  ];
}

describe('the installation name in the web UI', () => {
  test('is "this desk" until it is loaded, then every sentence carries the name the server gave', async () => {
    const before = sentences();

    await loadInstallation(answering({ name: 'Acme Desk', accent: '#0b7285' }));
    const named = sentences();
    await loadInstallation({ installation: async () => ({ ok: false, error: { kind: 'network' } }) });

    expect(before).toEqual([
      'This address is not the desk’s own. Open this desk at its own address.',
      'This GitHub account may not use this desk. Ask an admin, then',
    ]);
    expect(named).toEqual([
      'This address is not the desk’s own. Open Acme Desk at its own address.',
      'This GitHub account may not use Acme Desk. Ask an admin, then',
    ]);
    expect(installationName()).toBe('Acme Desk');
  });
});
