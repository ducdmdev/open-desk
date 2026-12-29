import type { ApiError, ProjectDetail } from '@web/api.ts';
import { DeadEnd } from '@web/components/dead-end.tsx';
import { SettingsFailed, SettingsWait } from '@web/components/settings-page.tsx';
import { useSession } from '@web/session.tsx';
import { PROJECTS_PATH, pageNameOf, projectSettingsPath, settingsProjectOf } from '@web/settings-pages-model.ts';
import { useShell } from '@web/shell.ts';
import { canonicalProjectKeyOf } from '@web/ticket-key.ts';
import { Alert } from '@web/ui/alert.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useSettingsData } from '@web/use-settings-data.ts';
import { type ReactNode, useEffect, useRef } from 'react';
import { Link, Navigate, useLocation, useParams } from 'react-router';

export type LoadedProject = {
  project: ProjectDetail;
  stale: string | null;
  reload: () => Promise<void>;
  adopt: (saved: Omit<ProjectDetail, 'repoStates'>) => void;
};

type Children = (loaded: LoadedProject) => ReactNode;

const gone = (error: ApiError | null) => error?.kind === 'request_failed' && error.status === 404;

function useNewerElsewhere(projectKey: string, revision: number | null, reload: () => Promise<void>) {
  const { projects } = useShell();
  const listed = projects?.find((project) => project.key === projectKey);
  const missing = projects !== null && listed === undefined;
  const latest = listed?.revision ?? 0;
  const again = useRef(reload);
  again.current = reload;
  useEffect(() => {
    if (revision !== null && (missing || latest > revision)) void again.current();
  }, [revision, missing, latest]);
}

function Loaded({
  projectKey,
  panelShowsStale,
  children,
}: {
  projectKey: string;
  panelShowsStale: boolean;
  children: Children;
}) {
  const { api } = useSession();
  const { pathname } = useLocation();
  const { resource, reload, update, stale } = useSettingsData(() => api.project(projectKey), `project:${projectKey}`);
  useNewerElsewhere(projectKey, resource.state === 'ready' ? resource.data.revision : null, reload);
  const failure = resource.state === 'error' ? resource.error : null;
  const refreshFailure = resource.state === 'ready' ? resource.refreshError : null;

  if (gone(failure) || gone(refreshFailure)) {
    return (
      <DeadEnd
        title={`Project ${projectKey} not found`}
        say={`You can see no project ${projectKey}.`}
        testId="project-unknown"
      >
        Go{' '}
        <Link to={PROJECTS_PATH} className={SAID}>
          to the projects
        </Link>
        .
      </DeadEnd>
    );
  }
  if (resource.state === 'loading') return <SettingsWait testId="project-loading" />;
  if (resource.state === 'error') {
    return (
      <SettingsFailed
        name={pageNameOf(pathname)}
        error={resource.error}
        onRetry={() => void reload()}
        testId="project-error"
      />
    );
  }
  return (
    <>
      {panelShowsStale || stale === null ? null : (
        <Alert tone="warning" data-testid="project-refresh-error">
          <p>{stale}</p>
        </Alert>
      )}
      {children({
        project: resource.data,
        stale,
        reload,
        adopt: (saved) => {
          update((current) => ({ ...current, ...saved }));
          void reload();
        },
      })}
    </>
  );
}

export function ProjectPage({ panelShowsStale = false, children }: { panelShowsStale?: boolean; children: Children }) {
  const { project } = useParams();
  const { pathname, search } = useLocation();
  if (project === undefined) return null;
  const canonical = canonicalProjectKeyOf(project);
  if (canonical !== null) {
    const rest = settingsProjectOf(pathname)?.rest ?? '';
    return <Navigate to={{ pathname: `${projectSettingsPath(canonical)}${rest}`, search }} replace />;
  }
  return (
    <Loaded key={project} projectKey={project} panelShowsStale={panelShowsStale}>
      {children}
    </Loaded>
  );
}
