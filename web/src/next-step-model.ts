import type { LifecycleSummary, Severity, Ticket, Workflow } from '@web/api.ts';
import { epochMs } from '@web/format.ts';
import { askedOf, askerOf, forAnother } from '@web/question-model.ts';
import { ago, count, firstName, lasts, list, versionSaid } from '@web/say.ts';

export type Turn = 'you' | 'nobody' | 'review' | 'other' | 'release' | 'done' | 'quiet';

export type StepTone = 'bad' | 'warn' | 'good' | 'calm';

export type NextStep = { turn: Turn; text: string; short: string; tone: StepTone; plain: boolean };

export type StepReader = { id: string; seesGithub: boolean };

export type StepTicket = Pick<
  Ticket,
  | 'status'
  | 'severity'
  | 'assignees'
  | 'muted'
  | 'canonicalKey'
  | 'createdAt'
  | 'closedAt'
  | 'statusSince'
  | 'regressedAt'
  | 'regressedIn'
  | 'occurrences'
  | 'lifecycle'
  | 'pullRequest'
  | 'untoldPull'
  | 'blockedBy'
  | 'question'
>;

type Environment = LifecycleSummary['environments'][number];

type Role = Workflow['statuses'][number]['lifecycleRole'];

type Pull = NonNullable<Ticket['pullRequest']>;

type Facts = {
  ticket: StepTicket;
  reader: StepReader;
  role: Role;
  lead: string | null;
  since: string;
  now: string;
};

type Rule = (facts: Facts) => NextStep | null;

function knowsPulls({ ticket, reader }: Facts): boolean {
  return reader.seesGithub && ticket.untoldPull !== true;
}

const DAY_MS = 86_400_000;
const NAMED_BLOCKERS = 3;

function step(turn: Turn, text: string, short: string, tone: StepTone, plain = false): NextStep {
  return { turn, text, short, tone, plain };
}

function turnOf({ reader }: Facts, person: string | null): Turn {
  if (person === null) return 'nobody';
  return person === reader.id ? 'you' : 'other';
}

function environmentsOf(ticket: Pick<Ticket, 'lifecycle'>): readonly Environment[] {
  return ticket.lifecycle?.environments ?? [];
}

function closingOf(environments: readonly Environment[]): Environment | undefined {
  return environments.find((environment) => environment.isClosing === true);
}

function goneFrom(environment: Environment, turn: Turn): NextStep {
  const text =
    environment.runningVersion == null
      ? `${environment.name} no longer runs the fix.`
      : `${environment.name} runs ${versionSaid(environment.runningVersion)} again, without the fix.`;
  return step(turn, text, 'Fix is gone', 'bad');
}

const grouped: Rule = ({ ticket }) => {
  const under = ticket.canonicalKey;
  if (under == null) return null;
  return step('quiet', `Same failure as ${under}.`, `Same as ${under}`, 'calm');
};

export function mutedSentence({ status }: Pick<Ticket, 'status'>): string {
  return status.category === 'done'
    ? 'Muted. It stays closed when the error returns.'
    : 'Muted. Once closed, it stays closed.';
}

const muted: Rule = ({ ticket }) =>
  ticket.muted === true ? step('quiet', mutedSentence(ticket), 'Muted', 'calm') : null;

const finished: Rule = ({ ticket, since, now }) => {
  if (ticket.status.category !== 'done') return null;
  const closing = closingOf(environmentsOf(ticket));
  if (closing?.lapsed === true) return goneFrom(closing, 'done');
  if (closing?.fixed !== true) return step('done', 'Closed without a release.', 'Closed', 'calm');
  const seen = ticket.occurrences;
  const short = seen == null || seen.count === 0 ? 'Live' : `Silent for ${lasts(seen.lastSeenAt, now)}`;
  return step('done', `Fix live for ${lasts(closing.fixedAt ?? ticket.closedAt ?? since, now)}.`, short, 'good');
};

const asked: Rule = (facts) => {
  const { question } = facts.ticket;
  if (question == null) return null;
  const { reader } = facts;
  const asker = askerOf(question, reader.id);
  const another = question.by.userId !== reader.id && forAnother(question, reader.id);
  const text = another ? `${askedOf(question, reader.id)}.` : `${asker} has a question.`;
  const turn = question.for?.userId === reader.id ? 'you' : turnOf(facts, facts.lead);
  return step(turn, text, `${asker} asks`, 'warn');
};

const lapsed: Rule = (facts) => {
  const gone = environmentsOf(facts.ticket)
    .filter((environment) => environment.lapsed === true)
    .at(-1);
  return gone === undefined ? null : goneFrom(gone, turnOf(facts, facts.lead));
};

function isReleasing(role: Role): boolean {
  return role === 'fix_merged' || role === 'deployed';
}

function runsSome(environment: Environment): boolean {
  const covered = environment.covered ?? 0;
  return !environment.fixed && covered > 0 && covered < (environment.total ?? 0);
}

const partly: Rule = ({ ticket, role }) => {
  if (!isReleasing(role)) return null;
  const some = environmentsOf(ticket).filter(runsSome).at(-1);
  if (some === undefined) return null;
  const fixes = `${some.covered} of ${some.total} fixes`;
  return step('release', `${some.name} runs ${fixes}.`, fixes, 'calm');
};

function fixKnown(ticket: Pick<Ticket, 'lifecycle'>): boolean {
  const { lifecycle } = ticket;
  if (lifecycle == null) return false;
  return lifecycle.environments.length === 0 || lifecycle.environments.some((found) => (found.total ?? 0) > 0);
}

function statusEnvironment(ticket: StepTicket): Environment | undefined {
  return environmentsOf(ticket).find((environment) => environment.statusKey === ticket.status.key);
}

const movedByHand: Rule = ({ ticket, role }) => {
  if (!isReleasing(role)) return null;
  if (!fixKnown(ticket)) return step('release', 'Moved by hand. No merged fix yet.', 'Not merged', 'warn');
  const here = role === 'deployed' ? statusEnvironment(ticket) : undefined;
  if (here === undefined || here.fixed) return null;
  return step('release', `Moved by hand. No fix seen on ${here.name}.`, 'No fix seen', 'warn');
};

const onTheWay: Rule = ({ ticket, role, since, now }) => {
  if (!isReleasing(role)) return null;
  const environments = environmentsOf(ticket);
  const merged = ticket.lifecycle?.fixMergedAt ?? since;
  const last = closingOf(environments) ?? environments.at(-1);
  if (last === undefined) return step('release', `Merged ${ago(merged, now)}.`, 'Merged', 'calm');
  const here = role === 'deployed' ? statusEnvironment(ticket) : undefined;
  const after = here === undefined ? environments : environments.slice(environments.indexOf(here) + 1);
  const waits = after.find((environment) => !environment.fixed) ?? (last.fixed ? undefined : last);
  if (waits === undefined) return step('release', `${last.name} runs the fix.`, 'Live', 'calm');
  const stood =
    here === undefined ? `Merged ${ago(merged, now)}.` : `On ${here.name} for ${lasts(here.fixedAt ?? since, now)}.`;
  const next = waits.isClosing === true ? `Closes when ${waits.name} runs it.` : `Waits for ${waits.name}.`;
  return step('release', `${stood} ${next}`, `Waits for ${waits.name}`, 'calm');
};

function ownerOf(pull: Pull, reader: StepReader): string | null {
  const author = pull.author;
  if (author == null) return null;
  if (author.person === null) return `${author.login}'s`;
  return author.person.id === reader.id ? 'your' : `${firstName(author.person.name)}'s`;
}

function failedChecks(failed: number): string {
  return failed > 0 ? `${count(failed, 'check')} ${failed === 1 ? 'fails' : 'fail'}` : 'Checks fail';
}

const pulled: Rule = ({ ticket, reader, now }) => {
  const pull = reader.seesGithub ? ticket.pullRequest : null;
  if (pull == null) return null;
  const owner = ownerOf(pull, reader);
  const reference = `#${pull.number}`;
  const named = owner === null ? reference : `${owner} ${reference}`;
  const Named = owner === 'your' ? `Your ${reference}` : named;
  const mine = owner === 'your';
  const theirs = (text: string, short: string, tone: StepTone) => step(mine ? 'you' : 'other', text, short, tone);
  const { checks, reviews } = pull;
  if (pull.staleSince != null) {
    const read = `${Named} was last read ${ago(pull.staleSince, now)}.`;
    return theirs(read, `Not read for ${lasts(pull.staleSince, now)}`, 'calm');
  }
  if (checks.verdict === 'failure') {
    return theirs(`${failedChecks(checks.failed)} on ${named}.`, failedChecks(checks.failed), 'bad');
  }
  if (reviews.decision === 'changes_requested') {
    return theirs(`Changes requested on ${named}.`, 'Changes requested', 'warn');
  }
  if (pull.state === 'draft') return theirs(`${Named} is a draft.`, 'Draft', 'calm');
  if (reviews.decision !== 'approved') {
    const turn = mine ? 'other' : 'review';
    return step(turn, `${Named} needs a review.`, 'Needs a review', 'calm', !mine);
  }
  if (checks.verdict === 'pending') return theirs(`${Named} is approved. Checks are running.`, 'Approved', 'calm');
  if (checks.verdict === 'unknown') return theirs(`${Named} is approved. Its checks are unknown.`, 'Approved', 'calm');
  return theirs(`${Named} can be merged.`, 'Ready to merge', 'good');
};

const inReview: Rule = (facts) => {
  if (facts.role !== 'in_review' || knowsPulls(facts)) return null;
  return step(turnOf(facts, facts.lead), `In review for ${lasts(facts.since, facts.now)}.`, 'In review', 'calm');
};

const blocked: Rule = ({ ticket, lead }) => {
  const keys = ticket.blockedBy ?? [];
  if (keys.length === 0) return null;
  const named = keys.length > NAMED_BLOCKERS ? `${keys.length} tickets` : list(keys);
  const short = keys.length === 1 ? `Blocked by ${keys[0]}` : `Blocked by ${keys.length}`;
  return step(lead === null ? 'nobody' : 'other', `Blocked by ${named}.`, short, 'warn');
};

const cameBack: Rule = (facts) => {
  const { regressedAt, regressedIn, status } = facts.ticket;
  if (regressedAt == null || status.category !== 'open') return null;
  const after = regressedIn == null ? '' : `, after ${versionSaid(regressedIn)}`;
  return step(turnOf(facts, facts.lead), `It came back ${ago(regressedAt, facts.now)}${after}.`, 'Came back', 'bad');
};

export function isNew(ticket: Pick<Ticket, 'createdAt'>, now: string): boolean {
  return epochMs(now) - epochMs(ticket.createdAt) < DAY_MS;
}

const unassigned: Rule = ({ ticket, lead, now }) => {
  if (lead !== null) return null;
  if (!isNew(ticket, now)) {
    return step('nobody', 'Nobody is on it.', 'Unassigned', ticket.severity === 'S1' ? 'bad' : 'calm', true);
  }
  const seen = ticket.occurrences;
  const text =
    seen != null && seen.count > 0
      ? `New, first seen ${ago(seen.firstSeenAt, now)}.`
      : `New, filed ${ago(ticket.createdAt, now)}.`;
  return step('nobody', text, 'New', 'warn');
};

const notStarted: Rule = (facts) => {
  if (facts.ticket.status.category !== 'open') return null;
  return step(turnOf(facts, facts.lead), 'Not started yet.', 'Not started', 'calm', true);
};

const RULES: readonly Rule[] = [
  grouped,
  muted,
  finished,
  asked,
  lapsed,
  partly,
  movedByHand,
  onTheWay,
  pulled,
  inReview,
  blocked,
  cameBack,
  unassigned,
  notStarted,
];

function started(facts: Facts): NextStep {
  const since = ago(facts.since, facts.now);
  const turn = turnOf(facts, facts.lead);
  return knowsPulls(facts)
    ? step(turn, `Started ${since}, no pull request yet.`, 'No pull request', 'calm')
    : step(turn, `Started ${since}.`, 'In work', 'calm');
}

export function leadOf(ticket: Pick<Ticket, 'assignees'>, meId: string): string | null {
  return ticket.assignees.some((person) => person.id === meId) ? meId : (ticket.assignees[0]?.id ?? null);
}

export function nextStep(ticket: StepTicket, reader: StepReader, workflow: Workflow, now: string): NextStep {
  const facts: Facts = {
    ticket,
    reader,
    role: workflow.statuses.find((status) => status.key === ticket.status.key)?.lifecycleRole,
    lead: leadOf(ticket, reader.id),
    since: ticket.statusSince ?? ticket.createdAt,
    now,
  };
  for (const rule of RULES) {
    const found = rule(facts);
    if (found !== null) return found;
  }
  return started(facts);
}

const WEIGHT: Readonly<Record<Severity, number>> = { S1: 1000, S2: 300, S3: 80, S4: 10 };
const UNSET_WEIGHT = 40;
const WEIGHED_ERRORS = 300;

export type WeighedTicket = Pick<
  Ticket,
  | 'status'
  | 'muted'
  | 'canonicalKey'
  | 'severity'
  | 'errorsDay'
  | 'createdAt'
  | 'regressedAt'
  | 'lifecycle'
  | 'assignees'
>;

export function urgency(ticket: WeighedTicket, now: string): number {
  if (ticket.status.category === 'done' || ticket.muted === true || ticket.canonicalKey != null) return -1;
  const weight = ticket.severity == null ? UNSET_WEIGHT : WEIGHT[ticket.severity];
  const errors = Math.min(ticket.errorsDay?.now ?? 0, WEIGHED_ERRORS) * 1.6;
  const gone = environmentsOf(ticket).some((environment) => environment.lapsed === true);
  return (
    weight +
    errors +
    (isNew(ticket, now) ? 220 : 0) +
    (ticket.regressedAt == null ? 0 : 500) +
    (gone ? 400 : 0) +
    (ticket.assignees.length === 0 ? 60 : 0)
  );
}
