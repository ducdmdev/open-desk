import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { githubDetailsVisible, presentMovePreview } from '@desk/domain/github-visibility.ts';
import { MOVE_LISTED, type MoveResult, moveMatchingTickets, previewMatchingMove } from '@desk/domain/project-move.ts';
import {
  createProject,
  getProject,
  listProjects,
  type PrivacyRefusal,
  type ProjectRefusal,
  type ProjectStale,
  type RemoveProjectResult,
  removeProject,
  suggestProjectKey,
  updateProject,
} from '@desk/domain/projects.ts';
import {
  MoveMatchingBody,
  MoveMatchingQuery,
  ProjectCreateBody,
  ProjectPatchBody,
  ProjectRevisionQuery,
  toCreateInput,
  toUpdateInput,
} from '@desk/domain/projects-input.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import { generalWorkRules } from '@desk/domain/work-context.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { type GithubAppTransports, repoReports } from '@desk/resources/github-app-transport.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';

const SUGGESTED_FROM_LENGTH = 200;

const CreateRequest = ProjectCreateBody.extend({ replaceStart: z.boolean().nullish() });

type Refusal =
  | ProjectRefusal
  | ProjectStale
  | PrivacyRefusal
  | Extract<RemoveProjectResult, { status: 'project_in_use' | 'project_has_error_sources' }>;

const REFUSAL_CODES = {
  invalid_project: 400,
  project_not_found: 404,
  key_taken: 409,
  name_taken: 409,
  repo_issues_taken: 409,
  label_in_other_project: 409,
  repo_in_use: 409,
  project_changed: 409,
  privacy_weaker: 409,
  default_project: 409,
  project_in_use: 409,
  project_has_error_sources: 409,
} as const satisfies Record<Refusal['status'], 400 | 404 | 409>;

function answeredMove(c: Context, result: MoveResult, visible: boolean): Response {
  switch (result.status) {
    case 'moved': {
      const { status: _status, ...moved } = result;
      return c.json({ moved });
    }
    case 'unknown_project':
      return refused(c, { status: 'project_not_found' });
    case 'preview_changed':
      return c.json({ error: result.status, preview: presentMovePreview(result.preview, visible) }, 409);
    case 'closes_tickets':
    case 'move_in_progress': {
      const { status, ...payload } = result;
      return c.json({ error: status, ...payload }, 409);
    }
    default:
      return result satisfies never;
  }
}

function refused(c: Context, result: Refusal): Response {
  const { status, ...payload } = result;
  return c.json({ error: status, ...payload }, REFUSAL_CODES[status]);
}

export function projectsRoutes(
  ports: TicketPorts,
  github: Pick<GithubAppTransports, 'statusOf'> | null,
  log: LogUtility | undefined,
): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    return c.json({ projects: await listProjects(deps) });
  });

  routes.get('/key-suggestion', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const name = (c.req.query('name') ?? '').slice(0, SUGGESTED_FROM_LENGTH);
    return c.json({ key: await suggestProjectKey(deps, name) });
  });

  routes.get('/work-rules', requireRole('admin'), (c) => c.json(generalWorkRules()));

  routes.get('/:key', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const project = await getProject(deps, c.req.param('key'));
    if (project === null) return refused(c, { status: 'project_not_found' });
    const repoStates =
      github === null
        ? null
        : repoReports(
            github,
            project.repos.map((setting) => setting.repo),
          );
    return c.json({ project: { ...project, repoStates } });
  });

  routes.get('/:key/move-matching', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const query = MoveMatchingQuery.safeParse(c.req.query());
    if (!query.success) return c.json({ error: 'invalid_request' }, 400);
    const { includeFinished, offset, limit } = query.data;
    const result = await previewMatchingMove(
      deps,
      { project: c.req.param('key'), includeFinished: includeFinished === 'true' },
      { offset: offset ?? 0, limit: limit ?? MOVE_LISTED },
    );
    if (result.status !== 'ok') return refused(c, { status: 'project_not_found' });
    const visible = await githubDetailsVisible(deps, c.var.principal);
    return c.json({ preview: presentMovePreview(result.preview, visible) });
  });

  routes.post('/:key/move-matching', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, MoveMatchingBody);
    if (!body.ok) return body.response;
    const result = await moveMatchingTickets(deps, {
      project: c.req.param('key'),
      digest: body.data.digest,
      includeFinished: body.data.includeFinished ?? false,
      closeTickets: body.data.closeTickets ?? false,
      actor: actorForPrincipal(c.var.principal),
    });
    return answeredMove(c, result, await githubDetailsVisible(deps, c.var.principal));
  });

  routes.post('/', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, CreateRequest);
    if (!body.ok) return body.response;
    const { replaceStart, ...settings } = body.data;
    const input = { ...toCreateInput(settings), replaceStart: replaceStart === true };
    const result = await createProject(deps, input, actorForPrincipal(c.var.principal));
    return result.status === 'created' ? c.json({ project: result.project }, 201) : refused(c, result);
  });

  routes.patch('/:key', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, ProjectPatchBody);
    if (!body.ok) return body.response;
    const result = await updateProject(
      { ...deps, log },
      toUpdateInput(c.req.param('key'), body.data),
      actorForPrincipal(c.var.principal),
    );
    return result.status === 'updated' ? c.json({ project: result.project }) : refused(c, result);
  });

  routes.delete('/:key', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const query = ProjectRevisionQuery.safeParse({ revision: c.req.query('revision') });
    if (!query.success) return c.json({ error: 'invalid_request' }, 400);
    const result = await removeProject(
      deps,
      { key: c.req.param('key'), revision: query.data.revision },
      actorForPrincipal(c.var.principal),
    );
    return result.status === 'removed' ? c.json({ removed: result.key }) : refused(c, result);
  });

  return routes;
}
