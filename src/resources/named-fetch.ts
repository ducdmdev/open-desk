import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { networkFailureOf } from '@desk/utilities/network-failure.ts';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type NameLookup = (host: string) => Promise<unknown>;

export class UnknownHostError extends Error {
  readonly code = 'ENOTFOUND';
}

async function nameIsUnknown(url: string, find: NameLookup): Promise<boolean> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) return false;
  try {
    await find(host);
    return false;
  } catch (error) {
    return networkFailureOf(error) === 'name_not_found';
  }
}

export function tellingNames(fetchImpl: FetchLike, find: NameLookup = lookup): FetchLike {
  return async (url, init) => {
    try {
      return await fetchImpl(url, init);
    } catch (error) {
      if (networkFailureOf(error) !== 'connection_refused' || !(await nameIsUnknown(url, find))) throw error;
      throw new UnknownHostError('the host name was not found', { cause: error });
    }
  };
}
