import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { getCollectorStatus } from '@desk/domain/collector.ts';
import { listCollectorTokens } from '@desk/domain/collector-tokens.ts';
import {
  createErrorSource,
  deleteErrorSource,
  type ErrorSourceDeps,
  type ErrorSourceHealth,
  ErrorSourceInputSchema,
  ErrorSourcePatchSchema,
  ErrorSourceRevisionQuery,
  type ErrorSourceStale,
  type ErrorSourceVerdict,
  type ErrorSourceView,
  findScanTarget,
  getErrorSource,
  getErrorSourceCursors,
  ignoredReports,
  lastErrorTimes,
  listErrorSources,
  retiredSourceKeys,
  type ScanControl,
  type ScanTarget,
  updateErrorSource,
} from '@desk/domain/error-sources.ts';
import { sourceTickets } from '@desk/domain/first-errors.ts';
import { curlExample } from '@desk/domain/http-push.ts';
import type { IgnoreTally } from '@desk/domain/ignore-tally.ts';
import { otlpEnvExample } from '@desk/domain/otlp-events.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import { getProject } from '@desk/domain/projects.ts';
import type { SenderProtocol, SettingsIssue } from '@desk/domain/source-kinds.ts';
import { readSourceProblem, readSourceState } from '@desk/domain/source-state.ts';
import {
  type IssuedSourceToken,
  issueSourceToken,
  listSourceTokens,
  revokeSourceToken,
  SourceTokenInputSchema,
  type TokenHolder,
  tokenHolderOf,
} from '@desk/domain/source-tokens.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import type { RandomUtility } from '@desk/utilities/random.ts';
import type { Context } from 'hono';
import { Hono } from 'hono';

export type ErrorSourceRouteDeps = Omit<ErrorSourceDeps, 'access'> & {
  ignoreTally?: IgnoreTally | undefined;
  random: RandomUtility;
  publicUrl: string;
  scan: ScanControl | null;
  observedSinceMs?: number;
  newTicketsPerHour?: number;
  verdict?: (target: ScanTarget) => Promise<ErrorSourceVerdict>;
};

export type ErrorSourceRequestDeps = ErrorSourceRouteDeps & { access: ProjectAccess };
type RequestDeps = ErrorSourceRequestDeps;

async function scanVerdict(deps: RequestDeps, key: string): Promise<ErrorSourceVerdict | null> {
  if (deps.verdict === undefined) return null;
  const found = await findScanTarget(deps.db, key, deps.access, deps.sourceKinds);
  return found.status === 'ok' ? deps.verdict(found.target) : null;
}

function healthFor(deps: RequestDeps, errorSource: ErrorSourceView): Promise<ErrorSourceHealth> {
  return readSourceState(deps, errorSource, async () => (await scanVerdict(deps, errorSource.key))?.healthy ?? null);
}

function kindOf(deps: RequestDeps, errorSource: ErrorSourceView) {
  return deps.sourceKinds.find((candidate) => candidate.kind === errorSource.kind);
}

function shownOnce(c: Context, deps: RequestDeps, issued: IssuedSourceToken, protocol: SenderProtocol | null) {
  c.header('Cache-Control', 'no-store');
  if (protocol === null) return issued;
  return protocol === 'otlp'
    ? { ...issued, otlpEnv: otlpEnvExample(deps.publicUrl, issued.token) }
    : { ...issued, curl: curlExample(deps.publicUrl, issued.token) };
}

async function tokensOf(deps: RequestDeps, listed: readonly ErrorSourceView[], collectorsToo: boolean) {
  const holders = new Map(
    listed.map((errorSource) => [errorSource.id, tokenHolderOf(kindOf(deps, errorSource))] as const),
  );
  const held = (holder: TokenHolder) => [...holders].flatMap(([id, found]) => (found === holder ? [id] : []));
  const pushed = await listSourceTokens(deps, held('source'));
  const collectors = collectorsToo ? await listCollectorTokens(deps, held('collector')) : new Map();
  return (errorSourceId: string) => {
    const holder = holders.get(errorSourceId);
    if (holder === 'source') return { tokens: pushed.get(errorSourceId) ?? [] };
    return holder === 'collector' && collectorsToo ? { tokens: collectors.get(errorSourceId) ?? [] } : {};
  };
}

export async function observedSources(deps: RequestDeps, filter: { project?: string | undefined } = {}) {
  const listed = await listErrorSources(deps, filter);
  const ids = listed.map((errorSource) => errorSource.id);
  const lastErrors = await lastErrorTimes(deps, ids);
  const ignored = await ignoredReports(deps, ids);
  return Promise.all(
    listed.map(async (errorSource) => {
      const health = await healthFor(deps, errorSource);
      return {
        ...errorSource,
        lastErrorAt: lastErrors.get(errorSource.id) ?? null,
        ignored: ignored.get(errorSource.id) ?? null,
        health,
        problem: await readSourceProblem(deps, errorSource, health),
      };
    }),
  );
}

const sourceNotFound = (c: Context): Response => c.json({ error: 'error_source_not_found' }, 404);
const changedSource = (c: Context, stale: ErrorSourceStale): Response => {
  const { status, ...details } = stale;
  return c.json({ error: status, ...details }, 409);
};
const refusedExpiry = (c: Context, code: string): Response =>
  c.json({ error: 'invalid_request', issues: [{ path: ['expiresAt'], code }] }, 400);
const projectNotFound = (c: Context): Response => c.json({ error: 'project_not_found' }, 404);
const invalidSettings = (c: Context, issues: readonly SettingsIssue[]): Response =>
  c.json({ error: 'invalid_request', issues }, 400);

export function errorSourceRoutes(ports: ErrorSourceRouteDeps): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  const held = async (deps: RequestDeps, project: string, key: string): Promise<ErrorSourceView | null> => {
    const errorSource = await getErrorSource(deps, key);
    return errorSource?.project === project ? errorSource : null;
  };

  routes.get('/:key/error-sources', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const project = c.req.param('key');
    if ((await getProject(deps, project)) === null) return projectNotFound(c);
    const observed = await observedSources(deps, { project });
    const withTokens = await tokensOf(deps, observed, c.var.principal.role === 'admin');
    const errorSources = observed.map((errorSource) => ({ ...errorSource, ...withTokens(errorSource.id) }));
    const kinds = deps.sourceKinds.map((candidate) => ({
      kind: candidate.kind,
      label: candidate.label,
      offer: candidate.offer ?? candidate.label,
      offerHint: candidate.offerHint ?? null,
      pulls: candidate.pulls,
      heartbeat: candidate.heartbeat,
      sourceTokens: candidate.sourceTokens,
      protocol: candidate.protocol,
      fields: candidate.fields,
    }));
    const retiredKeys = await retiredSourceKeys(
      deps,
      errorSources.map((errorSource) => errorSource.key),
    );
    return c.json({ errorSources, kinds, retiredKeys });
  });

  routes.post('/:key/error-sources', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, ErrorSourceInputSchema);
    if (!body.ok) return body.response;
    const project = c.req.param('key');
    const actor = c.var.principal.userId;
    const result = await createErrorSource(deps, { project, input: body.data, actor });
    switch (result.status) {
      case 'created': {
        const { errorSource } = result;
        const token = await issueSourceToken(deps, { project, key: errorSource.key, expiresAt: null, actor });
        if (token.status !== 'issued') return c.json({ errorSource }, 201);
        return c.json({ errorSource, issued: shownOnce(c, deps, token.issued, token.protocol) }, 201);
      }
      case 'invalid_settings':
        return invalidSettings(c, result.issues);
      case 'project_not_found':
        return projectNotFound(c);
      case 'key_taken':
        return c.json({ error: 'error_source_key_taken' }, 409);
      case 'key_retired':
        return c.json({ error: 'error_source_key_taken', reason: 'retired' }, 409);
      default:
        return result satisfies never;
    }
  });

  routes.patch('/:key/error-sources/:source', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, ErrorSourcePatchSchema);
    if (!body.ok) return body.response;
    const { revision, ...patch } = body.data;
    const result = await updateErrorSource(deps, {
      project: c.req.param('key'),
      key: c.req.param('source'),
      revision,
      patch,
      actor: c.var.principal.userId,
    });
    switch (result.status) {
      case 'updated':
        return c.json({ errorSource: result.errorSource });
      case 'not_found':
        return sourceNotFound(c);
      case 'invalid_settings':
        return invalidSettings(c, result.issues);
      case 'error_source_changed':
        return changedSource(c, result);
      default:
        return result satisfies never;
    }
  });

  routes.delete('/:key/error-sources/:source', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const query = ErrorSourceRevisionQuery.safeParse({ revision: c.req.query('revision') });
    if (!query.success) return c.json({ error: 'invalid_request' }, 400);
    const result = await deleteErrorSource(deps, {
      project: c.req.param('key'),
      key: c.req.param('source'),
      revision: query.data.revision,
      actor: c.var.principal.userId,
    });
    switch (result.status) {
      case 'deleted':
        return c.json({ deleted: true });
      case 'not_found':
        return sourceNotFound(c);
      case 'error_source_changed':
        return changedSource(c, result);
      default:
        return result satisfies never;
    }
  });

  routes.post('/:key/error-sources/:source/tokens', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, SourceTokenInputSchema);
    if (!body.ok) return body.response;
    const result = await issueSourceToken(deps, {
      project: c.req.param('key'),
      key: c.req.param('source'),
      expiresAt: body.data.expiresAt ?? null,
      replaceUnused: body.data.replaceUnused === true,
      actor: c.var.principal.userId,
    });
    switch (result.status) {
      case 'issued':
        return c.json({ issued: shownOnce(c, deps, result.issued, result.protocol) }, 201);
      case 'not_found':
        return sourceNotFound(c);
      case 'not_supported':
        return c.json({ error: 'not_supported' }, 409);
      case 'too_many':
        return c.json({ error: 'too_many_source_tokens' }, 409);
      case 'collector_unavailable':
        return c.json({ error: 'collector_unavailable' }, 409);
      case 'invalid_expiry':
        return refusedExpiry(c, 'not_in_the_future');
      case 'expiry_too_far':
        return refusedExpiry(c, 'too_far_ahead');
      default:
        return result satisfies never;
    }
  });

  routes.delete('/:key/error-sources/:source/tokens/:token', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const result = await revokeSourceToken(deps, {
      project: c.req.param('key'),
      key: c.req.param('source'),
      tokenId: c.req.param('token'),
      actor: c.var.principal.userId,
    });
    switch (result.status) {
      case 'revoked':
        return c.json({ revoked: true });
      case 'not_found':
        return sourceNotFound(c);
      case 'token_not_found':
        return c.json({ error: 'token_not_found' }, 404);
      default:
        return result satisfies never;
    }
  });

  routes.post('/:key/error-sources/:source/scan-now', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    if (deps.scan === null) return c.json({ error: 'scan_not_configured' }, 409);
    const errorSource = await held(deps, c.req.param('key'), c.req.param('source'));
    if (errorSource === null) return sourceNotFound(c);
    const result = await deps.scan.scanNow(errorSource.key);
    switch (result.status) {
      case 'ok':
        return c.json({ report: result.report });
      case 'not_found':
        return sourceNotFound(c);
      case 'disabled':
        return c.json({ error: 'error_source_disabled' }, 409);
      case 'not_supported':
        return c.json({ error: 'not_supported', kind: result.kind }, 409);
      case 'broken':
        return c.json({ error: 'error_source_broken' }, 409);
      case 'busy':
        return c.json({ error: 'scan_in_progress' }, 409);
      default:
        return result satisfies never;
    }
  });

  routes.get('/:key/error-sources/:source/status', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const errorSource = await held(deps, c.req.param('key'), c.req.param('source'));
    if (errorSource === null) return sourceNotFound(c);
    const cursors = await getErrorSourceCursors(deps, errorSource.id);
    const found = await sourceTickets(deps, errorSource.id);
    const loop = deps.scan?.state(errorSource.key) ?? null;
    if (kindOf(deps, errorSource)?.heartbeat === true) {
      const { collector, health } = await getCollectorStatus(deps, errorSource);
      return c.json({
        errorSource,
        cursors,
        loop,
        ...found,
        collector,
        health: errorSource.issues === null ? health : null,
        state: await healthFor(deps, errorSource),
      });
    }
    const health = deps.scan === null ? null : await scanVerdict(deps, errorSource.key);
    const state = await readSourceState(deps, errorSource, async () => health?.healthy ?? null);
    return c.json({ errorSource, cursors, loop, health, state, ...found });
  });

  return routes;
}
