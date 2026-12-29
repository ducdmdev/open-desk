import type { ApiClient, ProjectView } from '@web/api.ts';
import { projectList } from '@web/board-model.ts';
import { PROJECT_CHOICE } from '@web/draft-store.ts';
import {
  ALL_PROJECTS_PARAM,
  addressProject,
  resolveScope,
  scopedPath,
  unknownProjectNotice,
  unvalidatedScope,
  withProjectParam,
} from '@web/project-scope-model.ts';
import { PROJECTS_PATH, projectSettingsPath, settingsProjectOf } from '@web/settings-pages-model.ts';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useResource } from '@web/use-resource.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

function readRemembered(): string | null {
  try {
    return window.localStorage.getItem(PROJECT_CHOICE);
  } catch {
    return null;
  }
}

function writeRemembered(value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(PROJECT_CHOICE);
    else window.localStorage.setItem(PROJECT_CHOICE, value);
  } catch {
    return;
  }
}

type Notice = { key: string; pathname: string };

type ProjectScope = {
  ready: boolean;
  project: string | null;
  projects: readonly ProjectView[] | null;
  todayPath: string;
  boardPath: string;
  archivePath: string;
  notice: string | null;
  choose: (project: string | null) => void;
  reload: () => Promise<void>;
  showTicketProject: (project: string | null) => void;
};

export function useProjectScope(api: ApiClient): ProjectScope {
  const location = useLocation();
  const navigate = useNavigate();
  const { resource, reload } = useResource(() => api.projects(), 'shell-projects');
  const projects = projectList(resource);
  const [remembered, setRemembered] = useState(readRemembered);
  const [viewed, setViewed] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [ticketProject, showTicketProject] = useState<string | null>(null);
  useAutoRefresh({ reload, paused: false });

  const { pathname, search } = location;
  const scoped = pathname === '/today' || pathname === '/board' || pathname === '/archive';
  const param = scoped ? new URLSearchParams(search).get('project') : null;
  const ready = resource.state !== 'loading';
  const scope = projects === null ? null : resolveScope(param, remembered, projects);
  const project = scope === null ? unvalidatedScope(param, remembered) : scope.key;
  const projectCount = projects?.length ?? 0;
  const address = !scoped || scope === null ? param : addressProject(param, scope, projectCount);
  const unknown = scope?.unknown ?? null;
  const seen = scoped && ready && projectCount > 1 ? (project ?? ALL_PROJECTS_PARAM) : null;

  useEffect(() => {
    if (!scoped || unknown === null) return;
    setNotice({ key: unknown, pathname });
    if (param !== null) return;
    writeRemembered(null);
    setRemembered(null);
  }, [scoped, unknown, param, pathname]);

  useEffect(() => {
    if (!scoped || address === param) return;
    void navigate({ pathname, search: withProjectParam(search, address) }, { replace: true });
  }, [scoped, address, param, pathname, search, navigate]);

  useEffect(() => {
    if (seen !== null) setViewed(seen);
  }, [seen]);

  const lastPathname = useRef(pathname);
  useEffect(() => {
    if (lastPathname.current === pathname) return;
    lastPathname.current = pathname;
    void reload();
  }, [pathname, reload]);

  const settingsProject = settingsProjectOf(pathname);
  const settingsKey = settingsProject?.key ?? null;
  const settingsRest = settingsProject?.rest ?? '';
  const inSettings = pathname.startsWith('/settings/');

  const [leaving, setLeaving] = useState<{ value: string; from: string; to: string } | null>(null);
  useEffect(() => {
    if (leaving === null || pathname === leaving.from) return;
    if (pathname === leaving.to) {
      writeRemembered(leaving.value);
      setRemembered(leaving.value);
    }
    setLeaving(null);
  }, [leaving, pathname]);

  const choose = useCallback(
    (next: string | null) => {
      const value = next ?? ALL_PROJECTS_PARAM;
      setNotice(null);
      if (inSettings) {
        const to = next === null ? PROJECTS_PATH : `${projectSettingsPath(next)}${settingsRest}`;
        setLeaving({ value, from: pathname, to });
        void navigate(to);
        return;
      }
      writeRemembered(value);
      setRemembered(value);
      if (!scoped) {
        void navigate(scopedPath('/today', value));
        return;
      }
      const current = new URLSearchParams(search);
      const chosenAgain = current.get('project') === value;
      if (!chosenAgain) current.delete('page');
      const written = withProjectParam(current.toString(), value);
      void navigate({ pathname, search: written }, { replace: chosenAgain });
    },
    [scoped, pathname, search, navigate, inSettings, settingsRest],
  );

  const chosenElsewhere = projects === null ? null : resolveScope(viewed, remembered, projects).key;
  const onTicket = pathname.startsWith('/tickets/');
  const elsewhere = onTicket && ticketProject !== null ? ticketProject : chosenElsewhere;
  const carried = seen ?? viewed;

  return {
    ready,
    project: settingsKey ?? (scoped ? project : elsewhere),
    projects,
    todayPath: scopedPath('/today', carried),
    boardPath: scopedPath('/board', carried),
    archivePath: scopedPath('/archive', carried),
    notice: notice === null || notice.pathname !== pathname ? null : unknownProjectNotice(notice.key),
    choose,
    reload,
    showTicketProject,
  };
}
