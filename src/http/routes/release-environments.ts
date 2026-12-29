import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import type { EnvironmentReader } from '@desk/domain/environment-polling.ts';
import {
  listReleaseEnvironments,
  projectEnvironments,
  replaceReleaseEnvironments,
} from '@desk/domain/release-environments.ts';
import {
  environmentKeyInput,
  environmentNameInput,
  environmentRepoInput,
  MAX_ENVIRONMENTS_PER_PROJECT,
  versionFieldInput,
  versionUrlInput,
} from '@desk/domain/release-environments-input.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { Hono } from 'hono';
import { z } from 'zod';

const EnvironmentsRequest = z
  .object({
    revision: z.number().int().min(1),
    environments: z
      .array(
        z
          .object({
            key: environmentKeyInput,
            name: environmentNameInput,
            versionUrl: versionUrlInput.nullish(),
            versionField: versionFieldInput,
            repo: environmentRepoInput,
            isClosing: z.boolean(),
            statusKey: z.string().nonempty().max(64).nullish(),
            graceMs: z.number().int(),
            pollIntervalMs: z.number().int(),
            enabled: z.boolean(),
            id: z.string().nullish(),
            project: z.string().nullish(),
            position: z.number().nullish(),
            lastPolledAt: z.string().nullish(),
            lastPollError: z.string().nullish(),
            lastPollMissing: z
              .object({ field: z.string(), present: z.boolean(), found: z.array(z.string()), more: z.boolean() })
              .nullish(),
            lastVersion: z.string().nullish(),
            lastGoodAt: z.string().nullish(),
            runningSince: z.string().nullish(),
          })
          .strict(),
      )
      .max(MAX_ENVIRONMENTS_PER_PROJECT),
    closeTickets: z.boolean().nullish(),
  })
  .strict();

type EnvironmentRoutePorts = Pick<TicketPorts, 'db' | 'clock' | 'ids' | 'events'> & {
  reader: EnvironmentReader | null;
};

export function releaseEnvironmentRoutes(ports: EnvironmentRoutePorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    return c.json({ environments: await listReleaseEnvironments(deps) });
  });

  return routes;
}

export function projectEnvironmentRoutes(ports: EnvironmentRoutePorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/:key/environments', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const listed = await projectEnvironments(deps, c.req.param('key'));
    return listed === null ? c.json({ error: 'project_not_found' }, 404) : c.json(listed);
  });

  routes.post('/:key/environments/:environment/read-now', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const found = async () => {
      const listed = await projectEnvironments(deps, c.req.param('key'));
      return listed === null
        ? null
        : { environment: listed.environments.find((entry) => entry.key === c.req.param('environment')) };
    };
    const before = await found();
    if (before === null) return c.json({ error: 'project_not_found' }, 404);
    const { environment } = before;
    if (environment === undefined) return c.json({ error: 'environment_not_found' }, 404);
    if (deps.reader === null) return c.json({ error: 'read_not_configured' }, 409);
    if (!environment.enabled) return c.json({ error: 'environment_paused' }, 409);
    const { id, versionUrl, versionField } = environment;
    if (versionUrl === null) return c.json({ error: 'version_url_missing' }, 409);
    const result = await deps.reader.readNow(deps.access, { id, versionUrl, versionField });
    switch (result.status) {
      case 'read':
        return c.json({ environment: (await found())?.environment });
      case 'busy':
        return c.json({ error: 'read_in_progress' }, 409);
      case 'changed':
        return c.json({ error: 'environment_changed' }, 409);
      default:
        return result.status satisfies never;
    }
  });

  routes.put('/:key/environments', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, EnvironmentsRequest);
    if (!body.ok) return body.response;
    const environments = body.data.environments.map(
      ({ key, name, versionUrl, versionField, repo, isClosing, statusKey, graceMs, pollIntervalMs, enabled }) => ({
        key,
        name,
        versionUrl: versionUrl ?? null,
        versionField,
        repo,
        isClosing,
        statusKey: statusKey ?? null,
        graceMs,
        pollIntervalMs,
        enabled,
      }),
    );
    const result = await replaceReleaseEnvironments(deps, {
      project: c.req.param('key'),
      revision: body.data.revision,
      environments,
      actor: c.var.principal.userId,
      closeTickets: body.data.closeTickets === true,
    });
    switch (result.status) {
      case 'ok':
        return c.json({ revision: result.revision, environments: result.environments });
      case 'invalid':
        return c.json({ error: 'invalid_release_environments', reason: result.reason }, 400);
      case 'repo_not_in_project':
        return c.json({ error: 'repo_not_in_project', repos: result.repos }, 400);
      case 'environment_in_use': {
        const { status, ...details } = result;
        return c.json({ error: status, ...details }, 409);
      }
      case 'closes_tickets':
        return c.json({ error: 'closes_tickets', count: result.count, tickets: result.tickets }, 409);
      case 'project_not_found':
        return c.json({ error: 'project_not_found' }, 404);
      case 'project_changed': {
        const { status, ...details } = result;
        return c.json({ error: status, ...details }, 409);
      }
      default:
        return result satisfies never;
    }
  });

  return routes;
}
