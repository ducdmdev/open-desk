import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { openTicketCounts } from '@desk/domain/open-tickets.ts';
import { listProjects } from '@desk/domain/projects.ts';
import { listReleaseEnvironments, type ReleaseEnvironmentView } from '@desk/domain/release-environments.ts';
import { openSource, type SourceKind } from '@desk/domain/source-kinds.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { type ErrorSourceRouteDeps, observedSources } from '@desk/http/routes/error-sources.ts';
import { type GithubAppTransports, repoReports } from '@desk/resources/github-app-transport.ts';
import { Hono } from 'hono';

type TaggedSource = { project: string; environment: string; kind: string; settings: unknown };

function tagsOf(kinds: readonly SourceKind[], sources: readonly TaggedSource[], environment: ReleaseEnvironmentView) {
  const tags = sources
    .filter((source) => source.project === environment.project && source.environment === environment.key)
    .flatMap((source) => {
      const opened = openSource(kinds, source);
      const tag = opened.status === 'ok' ? opened.source.environmentTag : null;
      return tag === null ? [] : [tag];
    });
  return [...new Set(tags)];
}

function overviewEnvironment(environment: ReleaseEnvironmentView, tags: readonly string[]) {
  return {
    key: environment.key,
    name: environment.name,
    tags,
    closing: environment.isClosing,
    enabled: environment.enabled,
    version: environment.lastVersion,
    runningSince: environment.runningSince,
    pollError: environment.lastPollError,
    ...(environment.lastPollMissing === null ? {} : { pollMissing: environment.lastPollMissing }),
  };
}

export function projectOverviewRoutes(
  ports: ErrorSourceRouteDeps,
  github: Pick<GithubAppTransports, 'statusOf'> | null,
): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const projects = await listProjects(deps);
    const open = await openTicketCounts(deps);
    const sources = await observedSources(deps);
    const environments = await listReleaseEnvironments(deps);
    return c.json({
      githubApp: github !== null,
      projects: projects.map((project) => ({
        key: project.key,
        name: project.name,
        isDefault: project.isDefault,
        agentEnabled: project.agentEnabled,
        openTickets: open.get(project.key) ?? 0,
        sources: sources
          .filter((source) => source.project === project.key)
          .map(({ key, displayName, kind, enabled, health, createdAt, lastErrorAt, ignored, problem }) => ({
            key,
            displayName,
            kind,
            enabled,
            health,
            createdAt,
            lastErrorAt,
            ignored,
            problem,
            pulls: ports.sourceKinds.some((known) => known.kind === kind && known.pulls),
            heartbeat: ports.sourceKinds.some((known) => known.kind === kind && known.heartbeat),
          })),
        environments: environments
          .filter((environment) => environment.project === project.key)
          .map((environment) => overviewEnvironment(environment, tagsOf(ports.sourceKinds, sources, environment))),
        repositories: project.repos.length,
        repoStates:
          github === null
            ? []
            : repoReports(
                github,
                project.repos.map((setting) => setting.repo),
              ),
      })),
    });
  });

  return routes;
}
