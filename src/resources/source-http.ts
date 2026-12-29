import { tellingNames } from '@desk/resources/named-fetch.ts';
import { atom } from '@pumped-fn/lite';

const REQUEST_TIMEOUT_MS = 20_000;

export const sourceHttp = atom({
  factory: () =>
    tellingNames((url, init) => {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      return fetch(url, { ...init, signal: init.signal == null ? timeout : AbortSignal.any([init.signal, timeout]) });
    }),
});
