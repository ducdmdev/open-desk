import { openDesk, RECORDED } from './recorded-desk.tsx';

const REQUEST = `oar_${'a'.repeat(43)}`;
export const REDIRECT = 'https://client.example.test/oauth/a-rather-long-callback-address/return';

export async function openAuthorize(
  answer: { status: number; body: unknown } = {
    status: 200,
    body: {
      client: { id: 'client-1', name: 'Somebody Code' },
      redirectUri: REDIRECT,
      redirect: { kind: 'web', host: 'client.example.test' },
      project: 'SHOP',
      expiresAt: '2026-11-13T09:00:00.000Z',
      resource: 'https://desk.example.test/mcp?project=SHOP',
      user: { handle: 'alice', role: 'admin' },
    },
  },
  path = `/connect/authorize?request=${REQUEST}`,
): Promise<void> {
  await openDesk(path, { ...RECORDED.signedIn, [`/api/oauth/authorizations/${REQUEST}`]: answer });
}
