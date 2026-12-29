import type { ActivityFeed, DeskPerson, ProjectOverview, SetupState } from '@web/api.ts';
import type { Held } from '@web/arrival-model.ts';

export type Place = { main: number; window: number };

export type BoardScroll = { address: string; page: Place; across: number; groups: Record<string, number> };

type BoardMemory = {
  held: { scope: string; data: Held; at: string | null } | null;
  limits: Record<string, number>;
  scroll: BoardScroll | null;
};

type TicketTrail = { back: string; keys: readonly string[] };

type ArchivePlace = { filterKey: string; place: Place; shown: number; closed: number };

export type TodaySides = {
  overview: ProjectOverview | null;
  setup: SetupState | null;
  people: readonly DeskPerson[] | null;
  aiClientUsed: boolean | null;
};

export type OlderPages = { key: string; tickets: ActivityFeed['tickets']; cursor: string | null; failed: boolean };

export type KeptNews = { scope: string; told: Held | null; older: OlderPages | null };

export type TodayMemory = {
  places: Record<string, Place>;
  limits: Record<string, number>;
  held: { scope: string; data: Held; sides: TodaySides; at: string | null } | null;
  news: KeptNews | null;
  allProjects: boolean;
};

export type ViewMemory = {
  board: BoardMemory | null;
  trail: TicketTrail | null;
  archive: ArchivePlace | null;
  today: TodayMemory | null;
};

export function createViewMemory(): ViewMemory {
  return { board: null, trail: null, archive: null, today: null };
}

type Neighbours = { previous: string | null; next: string | null; position: number; total: number };

export function neighbours(keys: readonly string[], key: string): Neighbours | null {
  const at = keys.indexOf(key);
  if (at === -1) return null;
  return {
    previous: keys[at - 1] ?? null,
    next: keys[at + 1] ?? null,
    position: at + 1,
    total: keys.length,
  };
}

export function forgetFor(memory: ViewMemory, pathname: string): void {
  if (pathname.startsWith('/tickets/')) return;
  if (pathname !== '/archive') memory.archive = null;
  if (pathname !== '/today') memory.today = null;
  if (pathname === '/board') return;
  memory.board = null;
  if (pathname !== '/archive' && pathname !== '/today') memory.trail = null;
}
