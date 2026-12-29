import { done } from '@web/bar.ts';
import { NewProjectForm, useNewProject } from '@web/components/new-project-form.tsx';
import { SettingsPage } from '@web/components/settings-page.tsx';
import { named } from '@web/general-model.ts';
import { firstTicket } from '@web/new-project-model.ts';
import { PROJECT_LIMITS } from '@web/projects-model.ts';
import { PROJECTS_PATH, projectSettingsPath } from '@web/settings-pages-model.ts';
import { useShell } from '@web/shell.ts';
import { Hint } from '@web/ui/hint.tsx';
import { Link, useNavigate } from 'react-router';

const CANCEL =
  'font-semibold text-accent-ink underline decoration-accent-line underline-offset-4 pointer-coarse:flex pointer-coarse:min-h-target pointer-coarse:items-center';

export function NewProjectPage() {
  const navigate = useNavigate();
  const projects = useShell().projects ?? [];
  const form = useNewProject({
    onCreated: (project, stayed) => {
      if (stayed) void navigate(projectSettingsPath(project.key, 'sources'));
      done(`${project.name} is ready. Connect its first error source.`);
    },
  });
  const name = form.draft.name.trim();
  return (
    <SettingsPage
      name="New project"
      say={name === '' ? 'A new project.' : named(name)}
      sub={firstTicket(form.draft.key, projects)}
      testId="settings-new-project"
    >
      {projects.length >= PROJECT_LIMITS.projects ? (
        <Hint tone="warning" className="mt-4.5">
          A desk has at most {PROJECT_LIMITS.projects} projects. Remove 1 first.
        </Hint>
      ) : (
        <NewProjectForm
          className="mt-4.5"
          form={form}
          focused
          cancel={
            <Link to={PROJECTS_PATH} className={CANCEL}>
              Cancel
            </Link>
          }
        />
      )}
    </SettingsPage>
  );
}
