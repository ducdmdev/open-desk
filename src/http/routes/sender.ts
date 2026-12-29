import { canonicalBearer } from '@desk/domain/auth.ts';
import { type ErrorSourceRow, findIngestErrorSource, type IngestDeps, type IngestResult } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { SenderProtocol } from '@desk/domain/source-kinds.ts';
import {
  allowedOriginsOf,
  findSourceToken,
  originsOfTokenSources,
  touchSourceToken,
} from '@desk/domain/source-tokens.ts';
import type { TriageQueue } from '@desk/domain/triage-queue.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { Context, Handler } from 'hono';
import { createMiddleware } from 'hono/factory';

export const PUSH_REQUESTS_PER_MINUTE = 600;
export const PUSH_ERRORS_PER_MINUTE = 6_000;

const PREFLIGHT_MAX_AGE_SECONDS = 600;
const MINUTE_MS = 60_000;

export type SenderPorts = Omit<IngestDeps, 'access'> & { triage?: TriageQueue; ownOrigin?: string };

export type SenderEnv = { Variables: { errorSource: ErrorSourceRow } };

export type SenderRefusal =
  | { status: 401; error: 'unauthenticated' | 'invalid_token' }
  | { status: 403; error: 'origin_not_allowed' | 'error_source_disabled' | 'wrong_source_kind' }
  | { status: 409; error: 'error_source_broken' }
  | { status: 429; error: 'rate_limited' };

export type Refuse = (c: Context, refusal: SenderRefusal) => Response;

function minuteBudget(clock: DateUtility, limit: number) {
  const windows = new Map<string, { startedMs: number; used: number }>();
  return (key: string, amount: number): number | null => {
    const nowMs = clock.nowMs();
    const current = windows.get(key);
    const window =
      current === undefined || nowMs - current.startedMs >= MINUTE_MS ? { startedMs: nowMs, used: 0 } : current;
    windows.set(key, window);
    if (window.used + amount > limit) return Math.max(1, Math.ceil((window.startedMs + MINUTE_MS - nowMs) / 1000));
    window.used += amount;
    return null;
  };
}

function allowOrigin(c: Context, origin: string): void {
  c.header('Access-Control-Allow-Origin', origin);
  c.header('Access-Control-Expose-Headers', 'Retry-After');
  c.header('Vary', 'Origin');
}

function challenged(c: Context, refuse: Refuse, error: 'unauthenticated' | 'invalid_token'): Response {
  c.header('WWW-Authenticate', error === 'invalid_token' ? 'Bearer error="invalid_token"' : 'Bearer');
  return refuse(c, { status: 401, error });
}

export function overBudget(c: Context, refuse: Refuse, retryAfterSeconds: number): Response {
  c.header('Retry-After', String(retryAfterSeconds));
  return refuse(c, { status: 429, error: 'rate_limited' });
}

export function ingestRefusal(c: Context, refuse: Refuse, status: Exclude<IngestResult['status'], 'ok'>): Response {
  switch (status) {
    case 'error_source_not_found':
      return challenged(c, refuse, 'invalid_token');
    case 'error_source_disabled':
      return refuse(c, { status: 403, error: 'error_source_disabled' });
    case 'error_source_broken':
    case 'payload_mismatch':
      return refuse(c, { status: 409, error: 'error_source_broken' });
    default:
      return status satisfies never;
  }
}

export function senderGate(ports: SenderPorts) {
  const deps = { ...ports, access: SYSTEM_ACCESS };
  const requestBudget = minuteBudget(deps.clock, PUSH_REQUESTS_PER_MINUTE);
  const errorBudget = minuteBudget(deps.clock, PUSH_ERRORS_PER_MINUTE);

  const authenticate = (protocol: SenderProtocol, refuse: Refuse) =>
    createMiddleware<SenderEnv>(async (c, next) => {
      const bearer = canonicalBearer(c.req.header('authorization'));
      if (bearer === null) return challenged(c, refuse, 'unauthenticated');
      const token = await findSourceToken(deps, bearer);
      if (token === null) return challenged(c, refuse, 'invalid_token');
      const origin = c.req.header('origin');
      if (origin !== undefined && origin !== deps.ownOrigin) {
        const allowed = await allowedOriginsOf(deps, token.errorSourceKey);
        if (!allowed.includes(origin)) return refuse(c, { status: 403, error: 'origin_not_allowed' });
        allowOrigin(c, origin);
      }
      if (token.protocol !== protocol) return refuse(c, { status: 403, error: 'wrong_source_kind' });
      const errorSource = await findIngestErrorSource(deps.db, deps.access, token.errorSourceKey, deps.sourceKinds);
      if (errorSource === undefined) return challenged(c, refuse, 'invalid_token');
      const retryAfter = requestBudget(errorSource.id, 1);
      if (retryAfter !== null) return overBudget(c, refuse, retryAfter);
      await touchSourceToken(deps, token.tokenId);
      if (!errorSource.enabled) return ingestRefusal(c, refuse, 'error_source_disabled');
      if (errorSource.broken) return ingestRefusal(c, refuse, 'error_source_broken');
      c.set('errorSource', errorSource);
      await next();
    });

  const preflight =
    (requestHeaders: string): Handler =>
    async (c) => {
      const origin = c.req.header('origin');
      if (origin === undefined || !(await originsOfTokenSources(deps)).has(origin)) {
        return c.json({ error: 'origin_not_allowed' }, 403);
      }
      allowOrigin(c, origin);
      c.header('Access-Control-Allow-Methods', 'POST');
      c.header('Access-Control-Allow-Headers', requestHeaders);
      c.header('Access-Control-Max-Age', String(PREFLIGHT_MAX_AGE_SECONDS));
      return c.body(null, 204);
    };

  return { deps, authenticate, preflight, takeErrors: errorBudget };
}

export type SenderGate = ReturnType<typeof senderGate>;
