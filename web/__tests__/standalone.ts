import type { Shell } from '@web/shell.ts';
import { createViewMemory } from '@web/view-memory.ts';

const nothing = () => undefined;

export const PAGE_ALONE: Shell = {
  ready: true,
  project: null,
  projects: null,
  todayPath: '/today',
  boardPath: '/board',
  archivePath: '/archive',
  notice: null,
  choose: nothing,
  reloadProjects: nothing,
  offerScope: () => nothing,
  showTicketProject: nothing,
  canStartTicket: false,
  creating: false,
  startTicket: nothing,
  memory: createViewMemory(),
};
