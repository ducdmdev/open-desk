import type { ProjectView } from '@web/api.ts';
import {
  DESK_LINKS,
  NEW_PROJECT_PATH,
  PROJECTS_PATH,
  projectLinks,
  type SettingsLink,
  settingsProjectOf,
} from '@web/settings-pages-model.ts';
import { useSettingsProject } from '@web/settings-project.ts';
import { useShell } from '@web/shell.ts';
import { PHONE, useMediaQuery } from '@web/use-media-query.ts';
import { type ComponentProps, useCallback, useEffect, useId, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';

const DESK_GROUP = 'This desk';

const LINK =
  '-mx-2.5 block rounded-entry px-2.5 py-1.25 font-medium text-deep-quiet hover:bg-deep-lift hover:text-deep-on aria-[current=page]:bg-deep-paper aria-[current=page]:font-bold aria-[current=page]:text-deep-ink pointer-coarse:flex pointer-coarse:min-h-target pointer-coarse:items-center';

const GROUP_NAME = 'mb-0.75 flex min-h-7 items-center font-semibold text-deep-on';

const PICK =
  'h-11.5 w-full min-w-0 cursor-pointer truncate rounded-full border-0 bg-deep-sunken pr-2.5 pl-4 font-semibold text-deep-on shadow-[inset_0_0_0_1.5px_var(--deep-line)] [&_optgroup]:bg-surface-raised [&_optgroup]:text-ink [&_option]:bg-surface-raised [&_option]:text-ink';

type Place = {
  projects: readonly ProjectView[];
  project: ProjectView | null;
  current: string;
  onProjectPage: boolean;
};

function usePlace(): Place {
  const shell = useShell();
  const { pathname } = useLocation();
  const last = useSettingsProject();
  const projects = shell.projects ?? [];
  const addressed = settingsProjectOf(pathname);
  const preferred = [addressed?.key, last, shell.project, projects.find((entry) => entry.isDefault)?.key];
  const found = preferred
    .map((key) => projects.find((entry) => entry.key === key))
    .find((entry) => entry !== undefined);
  return {
    projects,
    project: found ?? projects[0] ?? null,
    current: pathname === NEW_PROJECT_PATH ? PROJECTS_PATH : pathname,
    onProjectPage: addressed !== null,
  };
}

function ProjectSelect({
  projects,
  value,
  className,
}: Pick<ComponentProps<'select'>, 'className'> & { projects: readonly ProjectView[]; value: string }) {
  const { choose, offerScope } = useShell();
  const select = useRef<HTMLSelectElement>(null);
  const show = useCallback(() => {
    select.current?.focus();
    try {
      select.current?.showPicker();
    } catch {
      return;
    }
  }, []);
  useEffect(() => offerScope(show), [offerScope, show]);
  return (
    <select
      ref={select}
      aria-label="Project"
      value={value}
      onChange={(event) => choose(event.target.value)}
      className={className}
      data-testid="settings-project-select"
    >
      {projects.map((project) => (
        <option key={project.key} value={project.key}>
          {project.name}
        </option>
      ))}
    </select>
  );
}

function Group({ label, links, current }: { label: string; links: readonly SettingsLink[]; current: string }) {
  const id = useId();
  return (
    <div>
      <p id={id} className={GROUP_NAME}>
        {label}
      </p>
      <ul aria-labelledby={id}>
        {links.map((link) => (
          <li key={link.to}>
            <Link to={link.to} aria-current={current === link.to ? 'page' : undefined} className={LINK}>
              {link.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ProjectGroup({ place, project }: { place: Place; project: ProjectView }) {
  const id = useId();
  const several = place.projects.length > 1;
  return (
    <div className="min-w-0">
      {several ? (
        <div className={GROUP_NAME}>
          <ProjectSelect
            projects={place.projects}
            value={project.key}
            className="-ml-1 h-7 w-full min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 font-semibold text-deep-on [&_option]:bg-surface-raised [&_option]:text-ink"
          />
        </div>
      ) : (
        <p id={id} className={GROUP_NAME}>
          {project.name}
        </p>
      )}
      <ul aria-label={several ? `Pages of ${project.name}` : undefined} aria-labelledby={several ? undefined : id}>
        {projectLinks(project.key).map((link) => (
          <li key={link.to}>
            <Link to={link.to} aria-current={place.current === link.to ? 'page' : undefined} className={LINK}>
              {link.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Selects({ place }: { place: Place }) {
  const navigate = useNavigate();
  const { project, projects } = place;
  const pages = [...DESK_LINKS, ...(project === null ? [] : projectLinks(project.key))];
  const listed = pages.some((link) => link.to === place.current);
  return (
    <div className="flex gap-2">
      {place.onProjectPage && project !== null && projects.length > 1 ? (
        <ProjectSelect projects={projects} value={project.key} className={PICK} />
      ) : null}
      <select
        aria-label="Settings page"
        value={listed ? place.current : ''}
        onChange={(event) => void navigate(event.target.value)}
        className={PICK}
        data-testid="settings-page-select"
      >
        {listed ? null : (
          <option value="" disabled>
            Choose a page
          </option>
        )}
        <optgroup label={DESK_GROUP}>
          {DESK_LINKS.map((link) => (
            <option key={link.to} value={link.to}>
              {link.label}
            </option>
          ))}
        </optgroup>
        {project === null ? null : (
          <optgroup label={project.name}>
            {projectLinks(project.key).map((link) => (
              <option key={link.to} value={link.to}>
                {link.label}
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </div>
  );
}

export function SettingsIndex() {
  const place = usePlace();
  const phone = useMediaQuery(PHONE);
  return (
    <nav aria-label="Settings" className="pt-7 max-tablet:pt-4" data-testid="settings-nav">
      {phone ? (
        <Selects place={place} />
      ) : (
        <div className="grid grid-cols-2 gap-x-5">
          <Group label={DESK_GROUP} links={DESK_LINKS} current={place.current} />
          {place.project === null ? null : <ProjectGroup place={place} project={place.project} />}
        </div>
      )}
    </nav>
  );
}
