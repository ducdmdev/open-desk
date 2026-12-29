import type { IgnoredReason } from '@desk/database/schemas/error-sources.ts';
import { MAX_PUSHED_ERRORS, type PushIssue, readPushEnvelope, readPushedError } from '@desk/domain/http-push.ts';
import { countIgnored, type ErrorEvent, type IngestResult, ingestEvents } from '@desk/domain/ingest.ts';
import { TOO_MANY_NEW_ERRORS } from '@desk/domain/new-ticket-limit.ts';
import { jobsFromIngest } from '@desk/domain/triage-queue.ts';
import { ingestRefusal, overBudget, type Refuse, type SenderEnv, type SenderGate } from '@desk/http/routes/sender.ts';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

export const MAX_PUSH_BODY_BYTES = 1024 * 1024;

type Rejection = { index: number; issues: PushIssue[] };

type Sorted = { ignored: number[]; rejected: Rejection[] };

type Positioned = { index: number; event: ErrorEvent };

type Stored = Extract<IngestResult, { status: 'ok' }>;

const NOTHING_STORED: Stored = {
  status: 'ok',
  accepted: 0,
  duplicates: 0,
  ignored: 0,
  failed: 0,
  rejected: [],
  results: [],
  needsTriage: [],
};

const refuse: Refuse = (c, refusal) => c.json({ error: refusal.error }, refusal.status);

function answer(c: Context, list: boolean, sorted: Sorted, sent: readonly Positioned[], stored: Stored): Response {
  const fromStore = stored.rejected.map((rejection) => ({
    index: sent[rejection.index]?.index ?? rejection.index,
    issues: rejection.issues.map((issue) => ({ field: issue.path.join('.'), reason: issue.code })),
  }));
  const [refused] = fromStore;
  if (!list && refused !== undefined) return c.json({ error: 'invalid_request', issues: refused.issues }, 400);
  const positionsOf = (status: 'failed' | 'limited' | 'ignored') =>
    stored.results.flatMap((item) => (item.status === status ? (sent[item.index]?.index ?? []) : []));
  const reasons: { index: number; reason: IgnoredReason }[] = [
    ...sorted.ignored.map((index) => ({ index, reason: 'level' as const })),
    ...positionsOf('ignored').map((index) => ({ index, reason: 'ignore_rule' as const })),
  ].sort((a, b) => a.index - b.index);
  const body = {
    accepted: stored.accepted,
    duplicates: stored.duplicates,
    ignored: reasons.length,
    ...(reasons.length === 0 ? {} : { ignoredReasons: reasons }),
    rejected: [...sorted.rejected, ...fromStore].sort((a, b) => a.index - b.index),
  };
  if (stored.retryAfterSeconds !== undefined) c.header('Retry-After', String(stored.retryAfterSeconds));
  const held = stored.retryAfterSeconds === undefined ? {} : { limited: positionsOf('limited') };
  if (stored.failed > 0) {
    return c.json({ error: 'not_stored', ...body, failed: positionsOf('failed'), ...held }, 503);
  }
  if (stored.retryAfterSeconds === undefined) return c.json(body, 202);
  return c.json({ error: TOO_MANY_NEW_ERRORS, ...body, ...held }, 429);
}

export function pushRoutes(gate: SenderGate) {
  const { deps } = gate;
  const routes = new Hono<SenderEnv>();

  routes.options('/errors', gate.preflight('Authorization, Content-Type'));

  routes.post(
    '/errors',
    gate.authenticate('http', refuse),
    bodyLimit({ maxSize: MAX_PUSH_BODY_BYTES, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }),
    async (c) => {
      const { errorSource } = c.var;
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: 'invalid_json' }, 400);
      }
      const envelope = readPushEnvelope(raw);
      if (envelope.status === 'invalid') return c.json({ error: 'invalid_request', issues: envelope.issues }, 400);
      const retryAfter = gate.takeErrors(errorSource.id, Math.min(envelope.entries.length, MAX_PUSHED_ERRORS));
      if (retryAfter !== null) return overBudget(c, refuse, retryAfter);
      const sorted: Sorted = { ignored: [], rejected: [] };
      const sent: Positioned[] = [];
      for (const [index, entry] of envelope.entries.entries()) {
        const read = readPushedError(deps, errorSource.key, entry);
        if (read.status === 'ok') sent.push({ index, event: read.event });
        else if (read.status === 'ignored') sorted.ignored.push(index);
        else sorted.rejected.push({ index, issues: read.issues });
      }
      const [refused] = sorted.rejected;
      if (!envelope.list && refused !== undefined) {
        return c.json({ error: 'invalid_request', issues: refused.issues }, 400);
      }
      if (sorted.ignored.length > 0) {
        await countIgnored(deps, { source: { id: errorSource.id, count: sorted.ignored.length, reason: 'level' } });
      }
      const result =
        sent.length === 0
          ? NOTHING_STORED
          : await ingestEvents(deps, { errorSourceKey: errorSource.key, events: sent.map((item) => item.event) });
      if (result.status !== 'ok') return ingestRefusal(c, refuse, result.status);
      deps.triage?.enqueue(jobsFromIngest(result.needsTriage));
      return answer(c, envelope.list, sorted, sent, result);
    },
  );

  return routes;
}
