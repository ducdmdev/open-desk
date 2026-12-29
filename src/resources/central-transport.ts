import { atom, tag, tags } from '@pumped-fn/lite';
import type { z } from 'zod';

export const CENTRAL_REQUEST_TIMEOUT_MS = 30_000;
const USER_AGENT_PREFIX = 'desk-collector';

export type CentralSettings = { baseUrl: string; token: string; version: string };

export type CentralFetch = (url: string, init: RequestInit) => Promise<Response>;

export type CentralResult<T> =
  | { status: 'response'; httpStatus: number; data: T | null }
  | { status: 'failed'; reason: 'timeout' | 'network_error' };

export type CentralTransport = {
  post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<CentralResult<T>>;
};

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

type CheckedBody<T> = { status: 'read'; data: T | null } | { status: 'timeout' };

async function checkedBody<T>(response: Response, schema: z.ZodType<T>): Promise<CheckedBody<T>> {
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return isTimeout(error) ? { status: 'timeout' } : { status: 'read', data: null };
  }
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return { status: 'read', data: parsed.success ? parsed.data : null };
  } catch {
    return { status: 'read', data: null };
  }
}

export function createCentralTransport(settings: CentralSettings, fetchImpl: CentralFetch): CentralTransport {
  const base = settings.baseUrl.endsWith('/') ? settings.baseUrl : `${settings.baseUrl}/`;
  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${settings.token}`,
    'content-type': 'application/json',
    'user-agent': `${USER_AGENT_PREFIX}/${settings.version}`,
  };
  return {
    post: async (path, body, schema) => {
      let response: Response;
      try {
        response = await fetchImpl(new URL(path.replace(/^\//, ''), base).toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'manual',
        });
      } catch (error) {
        return { status: 'failed', reason: isTimeout(error) ? 'timeout' : 'network_error' };
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 'response', httpStatus: response.status, data: null };
      }
      const read = await checkedBody(response, schema);
      if (read.status === 'timeout') return { status: 'failed', reason: 'timeout' };
      return { status: 'response', httpStatus: response.status, data: read.data };
    },
  };
}

export const centralSettings = tag<CentralSettings>({ label: 'desk.central' });

export const centralTransport = atom({
  deps: { settings: tags.required(centralSettings) },
  factory: (_ctx, { settings }): CentralTransport =>
    createCentralTransport(settings, (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(CENTRAL_REQUEST_TIMEOUT_MS) }),
    ),
});
