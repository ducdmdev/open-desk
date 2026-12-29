import type { LoginConfig } from '@desk/http/app.ts';

function unused(): never {
  throw new Error('this test does not sign in with GitHub');
}

export const UNUSED_LOGIN: LoginConfig = {
  oauth: {
    authorizeUrl: unused,
    exchangeCode: async () => unused(),
    getUser: async () => unused(),
    getOrgMembership: async () => unused(),
  },
  access: { mode: 'list', org: null, allowedLogins: [] },
  sessionSecret: 'session-secret-for-tests',
};
