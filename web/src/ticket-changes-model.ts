import type { ApiError, HistoryEntry, ProjectMovePreview, ReleaseTracking, TicketDetail, Workflow } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { firstName, list } from '@web/say.ts';

const AGENT_COST = "A run costs money and uses today's limit.";

export function projectMoveWords({ move, stricter, retitled }: ProjectMovePreview, project: string): string | null {
  const status = (() => {
    if (move === null) return null;
    if (move.reason === 'none_deploys') return `In ${project} it closes. Nothing there runs its fix.`;
    return `Its status changes to ${move.to.name}.`;
  })();
  if (!stricter) return status;
  const hidden = retitled === true ? ' Its title is hidden in part.' : '';
  const cleaned = `Texts from GitHub are cleaned for good.${hidden}`;
  return status === null ? `${project} hides more. ${cleaned}` : `${status} ${cleaned}`;
}

export function trackingQuestion(
  ticket: Pick<TicketDetail, 'key' | 'status' | 'releaseTracked'>,
  workflow: Workflow,
  choice: ReleaseTracking,
): string | null {
  const role = workflow.statuses.find((status) => status.key === ticket.status.key)?.lifecycleRole;
  const waits = role === 'fix_merged' || role === 'deployed';
  if (choice !== 'untracked' || !waits || ticket.releaseTracked?.tracked === false) return null;
  return `The desk then closes ${ticket.key}.`;
}

type AgentAsk =
  | { kind: 'running' }
  | { kind: 'blocked'; say: string; settings: 'project' | 'desk' | null }
  | { kind: 'ask'; say: string };

function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

type Blocked = Extract<AgentAsk, { kind: 'blocked' }>;

function blocked(reason: string, message: string, project: string): Blocked {
  const said = (say: string, settings: Blocked['settings']): Blocked => ({ kind: 'blocked', say, settings });
  switch (reason) {
    case 'agent_off':
      return said(`The AI agent is off for ${project}.`, 'project');
    case 'no_api_key':
      return said('This desk has no key for the AI agent.', 'desk');
    case 'settings_unreadable':
      return said('The settings of the AI agent cannot be read.', 'desk');
    case 'unknown_price':
      return said('The model of the AI agent has no price.', 'desk');
    case 'daily_cap':
      return said("Today's limit is used up.", 'desk');
    case 'project_cap':
      return said("This project's limit is used up.", 'project');
    case 'daily_cap_too_low':
      return said('A run costs more than the limit.', 'desk');
    case 'project_cap_too_low':
      return said('A run costs more than the limit.', 'project');
    default:
      return said(sentence(message), null);
  }
}

export function agentAsk(ticket: Pick<TicketDetail, 'analysisControl' | 'project'>): AgentAsk | null {
  const control = ticket.analysisControl;
  if (control == null) return null;
  if (control.running) return { kind: 'running' };
  const { cannotStart } = control;
  if (cannotStart !== null) return blocked(cannotStart.reason, cannotStart.message, ticket.project.name);
  return { kind: 'ask', say: AGENT_COST };
}

export function groupQuestion(key: string, under: string, along: readonly string[]): string {
  if (along.length === 0) return `${key} goes under ${under}. Each keeps its count.`;
  return `${key} goes under ${under}, and ${list(along)} with it.`;
}

const RELATION_REFUSALS: Readonly<Record<string, string>> = {
  relation_self: 'A ticket cannot be related to itself.',
  relation_cycle: 'That would make a circle. Nothing was added.',
  parent_exists: 'It is a part already. Take it out first.',
  ticket_not_found: 'A ticket is gone. Check the key.',
};

export function relationRefusal(error: ApiError): string {
  const known = error.kind === 'request_failed' ? RELATION_REFUSALS[error.code] : undefined;
  return known ?? describeApiError(error);
}

export function muteRefusal(error: ApiError): string {
  if (error.kind === 'request_failed' && error.code === 'ticket_has_no_fingerprint') {
    return 'There is no error behind it.';
  }
  return describeApiError(error);
}

export function groupRefusal(error: ApiError, key: string, under: string): string {
  if (error.kind !== 'request_failed') return describeApiError(error);
  const root = error.detail?.under ?? 'another ticket';
  switch (error.code) {
    case 'ticket_not_found':
      return `${key} is gone.`;
    case 'under_not_found':
      return `${under} is gone. Choose another ticket.`;
    case 'not_an_error_ticket':
      return `${key} is not an error ticket. Only errors are grouped.`;
    case 'under_not_an_error_ticket':
      return `${under} is not an error ticket. Only errors are grouped.`;
    case 'cannot_group_with_self':
      return 'A ticket cannot be grouped with itself.';
    case 'would_create_cycle':
      return `${under} is grouped under ${key} already.`;
    case 'different_project':
      return `${under} is in another project. Projects never share errors.`;
    case 'under_is_grouped':
      return `${under} is itself grouped under ${root}. Choose ${root} instead.`;
    case 'already_grouped':
      return `Somebody was faster. ${key} is under ${root} already.`;
    case 'not_grouped':
      return `Somebody was faster. ${key} stands alone again.`;
    default:
      return describeApiError(error);
  }
}

type NameOf = (userId: string) => string | null;

export const done = {
  severity: (key: string, value: string | null) => (value === null ? `${key} has no severity.` : `${key} is ${value}.`),
  priority: (key: string, value: string | null) => (value === null ? `${key} has no priority.` : `${key} is ${value}.`),
  people: (key: string, ids: readonly string[], meId: string, nameOf: NameOf) => {
    if (ids.length === 0) return `${key} is unassigned.`;
    if (ids.length === 1 && ids[0] === meId) return `You have ${key}.`;
    const names = ids.map((id) => (id === meId ? 'you' : firstName(nameOf(id) ?? 'somebody')));
    return `${key} is with ${list(names)}.`;
  },
  parent: (key: string, parent: string | null) =>
    parent === null ? `${key} stands alone.` : `${key} is a part of ${parent}.`,
  blocker: (key: string, blocker: string, on: boolean) =>
    on ? `${key} is blocked by ${blocker}.` : `${blocker} does not block it any more.`,
  group: (key: string, under: string | null) =>
    under === null ? `${key} stands alone again.` : `${key} is grouped under ${under}.`,
  tracking: (key: string, { closed, tracked }: { closed: boolean; tracked: boolean }) => {
    if (closed) return `${key} is closed.`;
    return tracked ? 'Its release is followed.' : 'Its release is not followed.';
  },
  project: (key: string, project: string) => `${key} is in ${project} now. The key stays.`,
};

type Written = Pick<HistoryEntry, 'field' | 'actor' | 'createdAt'>;

const newestOf = <T extends Written>(history: readonly T[], fields: readonly string[]): T | undefined =>
  history
    .filter((entry) => fields.includes(entry.field))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .at(-1);

function actorName({ actor }: Written, nameOf: NameOf): string | null {
  if (actor.kind === 'system') return 'The desk';
  if (actor.kind === 'agent') return 'The AI agent';
  if (actor.kind === 'github') return 'GitHub';
  const name = (actor.userId == null ? null : nameOf(actor.userId)) ?? actor.handle;
  return name == null ? null : firstName(name);
}

export function changedBy(
  history: readonly Written[],
  fields: readonly string[],
  meId: string,
  nameOf: NameOf,
): string | null {
  const latest = newestOf(
    history.filter((entry) => entry.actor.userId !== meId),
    fields,
  );
  return latest === undefined ? null : actorName(latest, nameOf);
}

export const SOMEBODY = 'Somebody';

export function whoWasFaster(
  history: readonly (Written & Pick<HistoryEntry, 'via'>)[],
  fields: readonly string[],
  meId: string,
  nameOf: NameOf,
): string | null {
  const last = newestOf(history, fields);
  if (last === undefined) return SOMEBODY;
  if (last.actor.userId === meId) return last.via === 'mcp' ? 'Your AI' : null;
  return actorName(last, nameOf) ?? SOMEBODY;
}

export function wasFaster(name: string | null, rest: string): string {
  return name === null ? rest : `${name} was faster. ${rest}`;
}

type Entry = Pick<HistoryEntry, 'id' | 'field' | 'actor' | 'createdAt' | 'from' | 'via'>;

const written = (value: unknown): string => JSON.stringify(value ?? null);

export function overtakenBy(
  history: readonly Entry[],
  known: ReadonlySet<string>,
  { field, seen }: { field: string; seen: unknown },
  meId: string,
  nameOf: NameOf,
): string | null {
  const added = history.filter((entry) => entry.field === field && !known.has(entry.id));
  const mine = added.filter((entry) => entry.actor.userId === meId).at(-1);
  const overtaken = mine === undefined ? added.length > 0 : written(mine.from) !== written(seen);
  if (!overtaken) return null;
  return whoWasFaster(
    added.filter((entry) => entry !== mine),
    [field],
    meId,
    nameOf,
  );
}
