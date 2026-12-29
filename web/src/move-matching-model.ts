import type { ApiError, ClosingTickets, Moved, MoveRow } from '@web/api.ts';
import { count, firstName, list, number } from '@web/say.ts';

export const CHANGED_SINCE = 'Something changed since, so nothing moved. This is the new list.';

export const LIST_CHANGED = 'Something changed since. This is the new list.';

export const ANOTHER_MOVE = 'Another move is running, so nothing moved.';

const VIA: Record<NonNullable<MoveRow['chosenBy']>['via'], string> = {
  ui: '',
  mcp: ' through an AI client',
  api: ' over the API',
  job: ' by the desk',
  github: ' on GitHub',
};

export function namedTickets({ count: total, tickets }: ClosingTickets): string {
  const more = total - tickets.length;
  return list(more > 0 ? [...tickets, `${number(more)} more`] : tickets);
}

export function belongsTitle(moving: number, finished: number, from: readonly string[], included = false): string {
  const counted = moving === 0 ? finished : moving + (included ? finished : 0);
  const many = count(counted, moving === 0 ? 'finished ticket' : 'ticket');
  const of = from.length === 0 ? '' : ` of ${list(from)}`;
  return `${many}${of} ${counted === 1 ? 'belongs' : 'belong'} here`;
}

export function keysSentence(total: number): string {
  return total === 1 ? 'It keeps its key.' : 'All keep their keys.';
}

export function moverName(
  handle: string,
  me: { handle: string },
  people: readonly { handle: string; name: string }[],
): string {
  if (handle === me.handle) return 'You';
  const name = people.find((person) => person.handle === handle)?.name ?? '';
  return name.trim() === '' ? handle : firstName(name);
}

export function moveLabel(total: number): string {
  return `Move ${count(total, 'ticket')}`;
}

export function finishedWords(included: boolean, finished: number): string {
  return `${included ? 'With' : 'Without'} ${count(finished, 'finished ticket')}`;
}

export function stricterHint(project: string): string {
  return `${project} hides more. Text from GitHub is cleaned again. What people wrote stays.`;
}

export function isGoing(row: MoveRow): boolean {
  return row.outcome === 'moves' || row.outcome === 'closes';
}

export function arrivalNote(row: MoveRow): { tone: 'warning' | 'calm'; text: string } | null {
  if (row.outcome === 'closes') return { tone: 'warning', text: 'It closes here. No environment waits for its fix.' };
  return row.to === null ? null : { tone: 'calm', text: `It arrives in ${row.to.name}.` };
}

export function staysTitle(total: number): string {
  return `${count(total, 'ticket')} ${total === 1 ? 'stays' : 'stay'}`;
}

export function choiceWords(chosen: MoveRow['chosenBy'], project: string): string {
  const how = chosen === null ? '' : VIA[chosen.via];
  return `${chosen?.by ?? 'Somebody'} chose ${project}${how}.`;
}

export function closingQuestion(closing: ClosingTickets): string {
  const one = closing.count === 1;
  const closes = one ? 'closes' : 'close';
  return `${namedTickets(closing)} ${closes} on arrival. No environment here waits for ${one ? 'its' : 'their'} fix.`;
}

export function movedSentence({ moved, closed, left }: Moved, project: string): string {
  const said = [`${count(moved, 'ticket')} moved to ${project}.`];
  if (closed > 0) said.push(`${number(closed)} closed.`);
  if (left.count > 0) {
    said.push(`${namedTickets(left)} stayed.`, `${left.count === 1 ? 'It' : 'They'} changed meanwhile.`);
  }
  return said.join(' ');
}

export function moveProblem(error: ApiError): string {
  return error.kind === 'network'
    ? 'The desk does not answer. The move may be unfinished.'
    : 'The move did not finish.';
}
