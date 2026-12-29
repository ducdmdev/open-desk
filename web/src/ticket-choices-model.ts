import type { DeskPerson, ReleaseTracking, Severity, TicketDetail, TicketProject } from '@web/api.ts';

export const PEOPLE_LIMIT = 10;

export const SEVERITY_HINTS: Readonly<Record<Severity, string>> = {
  S1: 'Outage or data loss',
  S2: 'An important part fails',
  S3: 'There is a way around',
  S4: 'Small',
};

export function showsSeverity(ticket: Pick<TicketDetail, 'severity' | 'source' | 'type'>): boolean {
  return ticket.severity != null || ticket.source === 'error' || ticket.type === 'bug';
}

export type PersonChoice = {
  id: string;
  name: string;
  face: string;
  chosen: boolean;
  off: boolean;
  hint: string | null;
};

type PeopleInput = {
  people: readonly DeskPerson[];
  assignees: readonly { id: string; handle: string }[];
  chosen: readonly string[];
  lockedOut: readonly { id: string; name: string }[];
  meId: string;
};

const nameOf = (person: Pick<DeskPerson, 'handle' | 'displayName'>): string =>
  person.displayName?.trim() || person.handle;

export function peopleChoices({ people, assignees, chosen, lockedOut, meId }: PeopleInput): PersonChoice[] {
  const offered = people.filter((person) => person.lockedOut !== true);
  const listed = new Set(offered.map((person) => person.id));
  const full = chosen.length >= PEOPLE_LIMIT;
  const choice = (id: string, face: string, hint: string | null): PersonChoice => {
    const on = chosen.includes(id);
    return { id, name: id === meId ? 'You' : face, face, chosen: on, off: full && !on, hint };
  };
  const gone = assignees
    .filter((assignee) => !listed.has(assignee.id))
    .map((assignee) => {
      const known = people.find((person) => person.id === assignee.id);
      const locked =
        lockedOut.find((person) => person.id === assignee.id)?.name ?? (known === undefined ? null : nameOf(known));
      return locked === null
        ? choice(assignee.id, assignee.handle, 'Removed from the desk')
        : choice(assignee.id, locked, 'Locked out');
    });
  const live = offered
    .map((person) => ({ id: person.id, name: nameOf(person) }))
    .sort((left, right) => Number(right.id === meId) - Number(left.id === meId) || left.name.localeCompare(right.name))
    .map((person) => choice(person.id, person.name, null));
  return [...gone, ...live];
}

export function peopleChange(before: readonly string[], after: readonly string[]): { add: string[]; remove: string[] } {
  return {
    add: after.filter((id) => !before.includes(id)),
    remove: before.filter((id) => !after.includes(id)),
  };
}

type LabelChoice = { name: string; on: boolean };

export function labelChoices(project: readonly string[] | null | undefined, own: readonly string[]): LabelChoice[] {
  return [...new Set([...(project ?? []), ...own])]
    .sort((left, right) => left.localeCompare(right))
    .map((name) => ({ name, on: own.includes(name) }));
}

export function toggledLabels(labels: readonly string[], name: string, on: boolean): string[] {
  const others = labels.filter((label) => label !== name);
  return on ? [...others, name] : others;
}

export type MenuEntries = {
  take: 'take' | 'stepBack' | null;
  severity: boolean;
  sameFailure: boolean;
  blocker: boolean;
  tracking: ReleaseTracking | null;
  move: TicketProject[];
  agent: 'ask' | 'again' | null;
  mute: 'mute' | 'unmute' | null;
  ignore: boolean;
};

type MenuInput = {
  ticket: TicketDetail;
  meId: string;
  admin: boolean;
  projects: readonly TicketProject[] | null;
};

function takeEntry(ticket: TicketDetail, meId: string): MenuEntries['take'] {
  if (ticket.assignees.some((person) => person.id === meId)) return 'stepBack';
  return ticket.assignees.length < PEOPLE_LIMIT ? 'take' : null;
}

function agentEntry(ticket: TicketDetail): MenuEntries['agent'] {
  const control = ticket.analysisControl;
  const readable = ticket.source === 'error' && ticket.status.category !== 'done' && ticket.canonicalKey == null;
  if (control == null || control.running || !readable) return null;
  return ticket.analysis != null || ticket.triageModel != null ? 'again' : 'ask';
}

export function menuEntries({ ticket, meId, admin, projects }: MenuInput): MenuEntries {
  const error = ticket.source === 'error';
  const mutable = error || ticket.fingerprintId != null;
  return {
    take: takeEntry(ticket, meId),
    severity: !showsSeverity(ticket),
    sameFailure: error && ticket.canonicalKey == null,
    blocker: ticket.status.category !== 'done',
    tracking: ticket.releaseTracked == null ? null : (ticket.releaseTracking ?? 'auto'),
    move: (projects ?? [])
      .filter((project) => project.key !== ticket.project.key)
      .map(({ key, name }) => ({ key, name })),
    agent: agentEntry(ticket),
    mute: mutable ? (ticket.muted === true ? 'unmute' : 'mute') : null,
    ignore: admin && error,
  };
}
