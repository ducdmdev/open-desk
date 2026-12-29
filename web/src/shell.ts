import type { ProjectView } from '@web/api.ts';
import type { ViewMemory } from '@web/view-memory.ts';
import { createContext, useContext } from 'react';

export type Shell = {
  ready: boolean;
  project: string | null;
  projects: readonly ProjectView[] | null;
  todayPath: string;
  boardPath: string;
  archivePath: string;
  notice: string | null;
  choose: (project: string | null) => void;
  reloadProjects: () => void;
  offerScope: (open: () => void) => () => void;
  showTicketProject: (project: string | null) => void;
  canStartTicket: boolean;
  creating: boolean;
  startTicket: () => void;
  memory: ViewMemory;
};

export const ShellContext = createContext<Shell | null>(null);

export function useShell(): Shell {
  const shell = useContext(ShellContext);
  if (shell === null) throw new Error('useShell outside ShellContext');
  return shell;
}

export function projectName(shell: Pick<Shell, 'projects'>, key: string | null): string | null {
  if (key === null) return null;
  return shell.projects?.find((project) => project.key === key)?.name ?? key;
}
