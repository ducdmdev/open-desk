import { SettingsLayout } from '@web/components/settings-layout.tsx';
import { SettingsWait } from '@web/components/settings-page.tsx';
import { needsProject, settingsStart } from '@web/settings-pages-model.ts';
import { useSettingsProject } from '@web/settings-project.ts';
import { useShell } from '@web/shell.ts';
import type { ComponentType } from 'react';
import { Navigate, type RouteObject, useLocation } from 'react-router';

function SettingsStart() {
  const shell = useShell();
  const last = useSettingsProject();
  const { hash, key } = useLocation();
  const waiting = <SettingsWait testId="settings-loading" />;
  if ((hash === '' || needsProject(hash)) && !shell.ready) return waiting;
  const chosen = last ?? shell.project;
  const fallback = shell.projects?.find((project) => project.isDefault)?.key ?? shell.projects?.[0]?.key ?? null;
  return (
    <>
      {waiting}
      <Navigate key={key} to={settingsStart(hash, chosen, fallback)} replace />
    </>
  );
}

function onDemand(path: string, load: () => Promise<ComponentType>): RouteObject {
  return {
    path,
    lazy: async () => ({ Component: await load() }),
    hydrateFallbackElement: <SettingsWait testId="settings-page-loading" />,
  };
}

export const SETTINGS_ROUTE: RouteObject = {
  path: '/settings',
  element: <SettingsLayout />,
  children: [
    { index: true, element: <SettingsStart /> },
    onDemand('projects', async () => (await import('@web/routes/settings/projects.tsx')).ProjectsPage),
    onDemand('projects/new', async () => (await import('@web/routes/settings/new-project.tsx')).NewProjectPage),
    onDemand('projects/:project', async () => (await import('@web/routes/settings/general.tsx')).ProjectGeneralPage),
    onDemand(
      'projects/:project/sources',
      async () => (await import('@web/routes/settings/sources.tsx')).ProjectSourcesPage,
    ),
    onDemand(
      'projects/:project/repositories',
      async () => (await import('@web/routes/settings/repositories.tsx')).ProjectRepositoriesPage,
    ),
    onDemand(
      'projects/:project/environments',
      async () => (await import('@web/routes/settings/environments.tsx')).ProjectEnvironmentsPage,
    ),
    onDemand(
      'projects/:project/privacy',
      async () => (await import('@web/routes/settings/privacy.tsx')).ProjectPrivacyPage,
    ),
    onDemand(
      'projects/:project/ignored',
      async () => (await import('@web/routes/settings/ignored.tsx')).ProjectIgnoredPage,
    ),
    onDemand(
      'projects/:project/agent',
      async () => (await import('@web/routes/settings/project-agent.tsx')).ProjectAgentPage,
    ),
    onDemand('desk', async () => (await import('@web/routes/settings/look.tsx')).LookPage),
    onDemand('desk/workflow', async () => (await import('@web/routes/settings/workflow.tsx')).WorkflowPage),
    onDemand('desk/release-tracking', async () => (await import('@web/routes/settings/tracking.tsx')).DeskTrackingPage),
    onDemand('desk/agent', async () => (await import('@web/routes/settings/desk-agent.tsx')).DeskAgentPage),
    onDemand('people', async () => (await import('@web/routes/settings/people.tsx')).PeoplePage),
  ],
};
