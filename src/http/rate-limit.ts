import type { DateUtility } from '@desk/utilities/date.ts';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';

export type RateLimitPolicy = { limit: number; windowSeconds: number };

export type PeerAddress = (c: Context) => string | null;

type Window = { startedMs: number; count: number };

const SWEEP_EVERY = 256;

export function clientKey(c: Context, peerAddress: PeerAddress, trustForwardedFor: boolean): string {
  const forwarded = trustForwardedFor ? c.req.header('x-forwarded-for') : undefined;
  const lastHop = forwarded
    ?.split(',')
    .map((hop) => hop.trim())
    .filter((hop) => hop !== '')
    .at(-1);
  return lastHop ?? peerAddress(c) ?? 'unknown';
}

export function rateLimit(deps: {
  policy: RateLimitPolicy;
  clock: DateUtility;
  peerAddress: PeerAddress;
  trustForwardedFor: boolean;
  key?: (c: Context, client: string) => string;
}) {
  const windows = new Map<string, Window>();
  const windowMs = deps.policy.windowSeconds * 1000;
  let requests = 0;

  const sweep = (nowMs: number): void => {
    for (const [key, window] of windows) {
      if (nowMs - window.startedMs >= windowMs) windows.delete(key);
    }
  };

  return createMiddleware(async (c, next) => {
    const nowMs = deps.clock.nowMs();
    requests += 1;
    if (requests % SWEEP_EVERY === 0) sweep(nowMs);
    const client = clientKey(c, deps.peerAddress, deps.trustForwardedFor);
    const key = deps.key === undefined ? client : deps.key(c, client);
    const current = windows.get(key);
    const window =
      current === undefined || nowMs - current.startedMs >= windowMs ? { startedMs: nowMs, count: 0 } : current;
    window.count += 1;
    windows.set(key, window);
    if (window.count > deps.policy.limit) {
      const retryAfter = Math.max(1, Math.ceil((window.startedMs + windowMs - nowMs) / 1000));
      c.header('Retry-After', String(retryAfter));
      return c.json({ error: 'rate_limited' }, 429);
    }
    await next();
  });
}
