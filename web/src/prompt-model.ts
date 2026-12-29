import type { Ticket, Workflow } from '@web/api.ts';
import { firstName } from '@web/say.ts';

const MCP_SERVER_NAME = 'desk';

export type PromptContext = {
  meId: string;
  seesGithub: boolean;
  statuses: Workflow['statuses'];
  url: string;
};

type PromptTicket = Pick<Ticket, 'key' | 'source' | 'status' | 'pullRequest'>;

type Pull = NonNullable<Ticket['pullRequest']>;

export const NO_CLIENT_YET = 'Copied. No AI client is connected yet.';

export function copiedSentence(repo: string | null): string {
  return repo === null ? 'Copied. Paste it into your AI client.' : `Copied. Paste it into your AI client, in ${repo}.`;
}

function taskOf(key: string, pull: Pull | null): string {
  const read = pull?.staleSince == null ? pull : null;
  if (read?.checks.verdict === 'failure') return `Fix the failed checks of pull request #${read.number} for ${key}.`;
  if (read?.reviews.decision === 'changes_requested') {
    return `Answer the review of pull request #${read.number} for ${key}.`;
  }
  return `Work on ${key}.`;
}

function startOf(statuses: Workflow['statuses']): string | null {
  const working = [...statuses]
    .sort((left, right) => left.position - right.position)
    .find((status) => status.category === 'active' && status.lifecycleRole == null);
  return working === undefined ? null : `Move it to ${working.name}.`;
}

function openPullOf(pull: Pull, meId: string): string | null {
  const author = pull.author;
  if (author?.person?.id === meId) return null;
  const rest = 'read it before you change anything.';
  if (author == null) return `#${pull.number} is open: ${rest}`;
  const who = author.person === null ? author.login : firstName(author.person.name);
  return `${who} has #${pull.number} open: ${rest}`;
}

function beforeStarting(ticket: PromptTicket, pull: Pull | null, context: PromptContext): string | null {
  if (ticket.status.category === 'open') return startOf(context.statuses);
  return pull === null ? null : openPullOf(pull, context.meId);
}

export function promptFor(ticket: PromptTicket, context: PromptContext): string {
  const pull = context.seesGithub ? (ticket.pullRequest ?? null) : null;
  const evidence = ticket.source === 'error' ? ', then get_evidence' : '';
  const before = beforeStarting(ticket, pull, context);
  return [
    taskOf(ticket.key, pull),
    `Read it on the desk first (MCP server ${MCP_SERVER_NAME}, get_implementation_brief${evidence}).`,
    ...(before === null ? [] : [before]),
    `Name ${ticket.key} in the title of the pull request.`,
    'End with a comment on the ticket: what you changed and how you checked it.',
    'Ask what a person must decide with ask_person.',
    `The ticket: ${context.url}`,
  ].join(' ');
}
