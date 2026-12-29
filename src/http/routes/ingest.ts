import { HeartbeatSchema, recordHeartbeat } from '@desk/domain/collector.ts';
import {
  findIngestErrorSource,
  type IngestDeps,
  IngestEnvelopeSchema,
  type IngestRejection,
  ingestEvents,
} from '@desk/domain/ingest.ts';
import { TOO_MANY_NEW_ERRORS } from '@desk/domain/new-ticket-limit.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { jobsFromIngest, type TriageQueue } from '@desk/domain/triage-queue.ts';
import { type PrincipalEnv, requireRole } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

export const MAX_INGEST_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_HEARTBEAT_BODY_BYTES = 16 * 1024;

const ARRAY_INDEX = /^\d+$/;

function distinctIssues(rejected: readonly IngestRejection[]): { path: string; code: string }[] {
  const distinct = new Map<string, { path: string; code: string }>();
  for (const rejection of rejected) {
    for (const issue of rejection.issues) {
      const path = issue.path.map((segment) => (ARRAY_INDEX.test(segment) ? '*' : segment)).join('.');
      distinct.set(`${path}|${issue.code}`, { path, code: issue.code });
    }
  }
  return [...distinct.values()];
}

export function ingestRoutes(ports: Omit<IngestDeps, 'access'> & { triage?: TriageQueue }) {
  const deps = { ...ports, access: SYSTEM_ACCESS };
  const routes = new Hono<PrincipalEnv>();
  const mismatching = new Set<string>();

  routes.post(
    '/heartbeat',
    requireRole('collector'),
    bodyLimit({ maxSize: MAX_HEARTBEAT_BODY_BYTES, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }),
    async (c) => {
      const principal = c.var.principal;
      const parsed = await parseJsonBody(c, HeartbeatSchema);
      if (!parsed.ok) return parsed.response;
      const errorSource = await findIngestErrorSource(
        deps.db,
        deps.access,
        parsed.data.errorSourceKey,
        deps.sourceKinds,
      );
      if (principal.via !== 'token' || errorSource === undefined || principal.errorSourceId !== errorSource.id) {
        return c.json({ error: 'error_source_mismatch' }, 403);
      }
      const result = await recordHeartbeat(deps, {
        errorSourceKey: errorSource.key,
        heartbeat: parsed.data,
        actor: principal.userId,
      });
      switch (result.status) {
        case 'ok':
          mismatching.delete(errorSource.key);
          return c.json({ ok: true, privacy: result.privacy });
        case 'error_source_not_found':
          return c.json({ error: 'error_source_mismatch' }, 403);
        case 'error_source_disabled':
          return c.json({ error: 'error_source_disabled' }, 403);
        case 'error_source_broken':
          return c.json({ error: 'error_source_broken' }, 409);
        case 'config_mismatch':
          if (!mismatching.has(errorSource.key)) {
            mismatching.add(errorSource.key);
            deps.log?.error('desk collector heartbeat does not match its error source', {
              'error.source': 'collector.heartbeat',
              code: 'collector_config_mismatch',
              errorSourceKey: errorSource.key,
              fields: result.fields,
            });
          }
          return c.json({ error: 'collector_config_mismatch', fields: result.fields }, 409);
        default:
          return result satisfies never;
      }
    },
  );

  routes.post(
    '/events',
    requireRole('collector'),
    bodyLimit({ maxSize: MAX_INGEST_BODY_BYTES, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }),
    async (c) => {
      const principal = c.var.principal;
      const parsed = await parseJsonBody(c, IngestEnvelopeSchema);
      if (!parsed.ok) return parsed.response;
      const errorSource = await findIngestErrorSource(
        deps.db,
        deps.access,
        parsed.data.errorSourceKey,
        deps.sourceKinds,
      );
      if (principal.via !== 'token' || errorSource === undefined || principal.errorSourceId !== errorSource.id) {
        return c.json({ error: 'error_source_mismatch' }, 403);
      }
      const result = await ingestEvents(deps, {
        errorSourceKey: errorSource.key,
        events: parsed.data.events,
        payload: parsed.data.payload ?? null,
      });
      if (result.status === 'error_source_not_found') return c.json({ error: 'error_source_mismatch' }, 403);
      if (result.status === 'error_source_disabled') return c.json({ error: 'error_source_disabled' }, 403);
      if (result.status === 'error_source_broken') return c.json({ error: 'error_source_broken' }, 409);
      if (result.status === 'payload_mismatch') return c.json({ error: 'payload_mismatch' }, 409);
      deps.triage?.enqueue(jobsFromIngest(result.needsTriage));
      if (errorSource.payload !== null && result.rejected.length > 0) {
        deps.log?.warn('desk ingest rejected events of a collector error source; they are stored nowhere', {
          errorSourceKey: errorSource.key,
          payload: parsed.data.payload ?? 'redacted',
          rejected: result.rejected.length,
          issues: distinctIssues(result.rejected),
        });
      }
      const body = {
        accepted: result.accepted,
        duplicates: result.duplicates,
        ignored: result.ignored,
        failed: result.failed,
        rejected: result.rejected,
        results: result.results,
      };
      if (result.failed > 0) return c.json(body, 503);
      if (result.retryAfterSeconds !== undefined) {
        c.header('Retry-After', String(result.retryAfterSeconds));
        return c.json({ error: TOO_MANY_NEW_ERRORS, ...body }, 429);
      }
      return c.json(body, result.rejected.length === 0 ? 200 : 207);
    },
  );

  return routes;
}
