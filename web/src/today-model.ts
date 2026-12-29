import type { OverviewProject, Ticket, TicketAssignee, Workflow } from '@web/api.ts';
import { environmentName } from '@web/environment-names.ts';
import { neverRead } from '@web/error-sources-model.ts';
import { type NextStep, nextStep, type StepReader, urgency } from '@web/next-step-model.ts';
import { questionFor, type RowQuestion } from '@web/question-model.ts';
import { firstName, lasts, list, moment } from '@web/say.ts';
import * as words from '@web/today-words.ts';
import { Temporal } from 'temporal-polyfill';

export const PILES = ['you', 'review', 'nobody', 'others', 'way'] as const;

export type Pile = (typeof PILES)[number];

export const PILE_NAMES: Readonly<Record<Pile, { heading: string; empty: string }>> = {
  you: { heading: 'Your tickets', empty: 'No ticket is yours.' },
  review: { heading: 'Needs a review', empty: 'Nothing needs a review.' },
  nobody: { heading: 'Unassigned', empty: 'Every ticket has somebody.' },
  others: { heading: 'With others', empty: 'Nothing is with others.' },
  way: { heading: 'On the way to production', empty: 'No fix is on the way.' },
};

export type Standing = { ticket: Ticket; step: NextStep; urgency: number; asks: RowQuestion | null };

export type Piles = Readonly<Record<Pile, readonly Standing[]>>;

export function standingsOf(
  tickets: readonly Ticket[],
  reader: StepReader,
  workflow: Workflow,
  now: string,
): Standing[] {
  return tickets.map((ticket) => {
    const step = nextStep(ticket, reader, workflow, now);
    const asks = isOpen({ step }) ? questionFor(ticket, reader.id) : null;
    return { ticket, step, urgency: urgency(ticket, now), asks };
  });
}

function isOpen({ step }: Pick<Standing, 'step'>): boolean {
  return step.turn !== 'done' && step.turn !== 'quiet';
}

function isMine({ ticket }: Standing, meId: string): boolean {
  return ticket.assignees.some((person) => person.id === meId);
}

function pileOf(standing: Standing, meId: string): Pile | null {
  const { turn } = standing.step;
  if (!isOpen(standing)) return null;
  if (turn === 'release') return 'way';
  if (turn === 'review') return 'review';
  if (turn === 'you' || isMine(standing, meId)) return 'you';
  return turn === 'nobody' ? 'nobody' : 'others';
}

export function pilesOf(standings: readonly Standing[], meId: string): Piles {
  const found: Record<Pile, Standing[]> = { you: [], review: [], nobody: [], others: [], way: [] };
  for (const standing of [...standings].sort((left, right) => right.urgency - left.urgency)) {
    const pile = pileOf(standing, meId);
    if (pile === null) continue;
    if (pile !== 'you') found[pile].push(standing);
    if (pile === 'you' || isMine(standing, meId)) found.you.push(standing);
  }
  const onTheWay = (standing: Standing) => Number(standing.step.turn === 'release');
  found.you.sort((left, right) => onTheWay(left) - onTheWay(right));
  return found;
}

export function needsPerson(piles: Piles): Standing[] {
  return [
    ...piles.you.filter((standing) => standing.asks !== null),
    ...piles.nobody.filter((standing) => standing.ticket.severity === 'S1'),
    ...piles.review,
  ];
}

export type Waiting = { openOnEach: number[]; only: { key: string; question: string } | null };

export function waitingOf(needs: readonly Standing[]): Waiting | null {
  const asking = needs.flatMap(({ ticket, asks }) => (asks === null ? [] : [{ ticket, asks }]));
  const [first, ...others] = asking;
  if (first === undefined) return null;
  return {
    openOnEach: asking.map(({ ticket }) => ticket.openQuestions ?? 1),
    only: others.length === 0 ? { key: first.ticket.key, question: first.asks.id } : null,
  };
}

export function yoursBelow(piles: Piles, needs: readonly Standing[]): Standing[] {
  const shown = new Set(needs.map((standing) => standing.ticket.key));
  return piles.you.filter((standing) => !shown.has(standing.ticket.key));
}

export function openS1Of(standings: readonly Standing[]): Standing[] {
  return standings.filter((standing) => standing.ticket.severity === 'S1' && isOpen(standing));
}

const errorsToday = (ticket: Pick<Ticket, 'errorsDay'>): number => ticket.errorsDay?.now ?? 0;

export function worstOf(openS1: readonly Standing[]): Standing | null {
  const failing = openS1.filter((standing) => errorsToday(standing.ticket) > 0);
  return [...failing].sort((left, right) => errorsToday(right.ticket) - errorsToday(left.ticket))[0] ?? null;
}

export function headlineText(ticket: Pick<Ticket, 'headline' | 'title'>): string {
  return ticket.headline ?? ticket.title;
}

export type Headline = { what: string; rest: string | null };

export function headlineOf(ticket: Pick<Ticket, 'source' | 'titleBy' | 'title' | 'headline' | 'errorsDay'>): Headline {
  if (ticket.source !== 'error' || ticket.titleBy !== 'desk') return { what: headlineText(ticket), rest: null };
  const at = ticket.title.indexOf(': ');
  const operation = at > 0 ? ticket.title.slice(0, at) : headlineText(ticket);
  return { what: operation, rest: words.failedTimes(errorsToday(ticket)) };
}

export type Scoped = string | null;

type OverviewSource = OverviewProject['sources'][number];

export type SickSource = OverviewSource & { project: string; name: string };

export function inScope(projects: readonly OverviewProject[], scope: Scoped): readonly OverviewProject[] {
  return scope === null ? projects : projects.filter((project) => project.key === scope);
}

function reported(source: OverviewSource): boolean {
  return source.lastErrorAt != null || source.ignored != null;
}

function sick(source: OverviewSource): boolean {
  if (!source.enabled || source.health === 'off') return false;
  if (source.problem != null) return true;
  if (source.health === 'failing' || source.health === 'broken' || source.health === 'limited') return true;
  return source.health === 'no_token' && reported(source);
}

export function sickSources(projects: readonly OverviewProject[], scope: Scoped): SickSource[] {
  return inScope(projects, scope).flatMap((project) =>
    project.sources.filter(sick).map((source) => ({ ...source, project: project.key, name: source.displayName })),
  );
}

export function reportsSomething(projects: readonly OverviewProject[], scope: Scoped): boolean {
  const reports = (source: OverviewSource) =>
    source.enabled && (source.health === 'healthy' || source.health === 'limited' || reported(source));
  return inScope(projects, scope).some((project) => project.sources.some(reports));
}

export function quietHeadline(
  projects: readonly OverviewProject[] | null,
  scope: Scoped,
  standings: readonly Standing[],
): string {
  if (projects === null) return words.SOURCES_UNKNOWN;
  if (inScope(projects, scope).every((project) => project.sources.length === 0)) return words.NO_SOURCE;
  if (!reportsSomething(projects, scope)) return words.NOTHING_ARRIVED;
  const erring = standings.filter((standing) => errorsToday(standing.ticket) > 0);
  const unrated = erring.filter((standing) => standing.ticket.severity == null && isOpen(standing)).length;
  if (unrated > 0) return words.unrated(unrated);
  return erring.some((standing) => standing.ticket.severity === 'S1') ? words.NO_OPEN_S1 : words.openS1(0);
}

export type SourceName = { key: string; project: string; name: string };

export type TroublePart = string | SourceName;

function named(sources: readonly SickSource[]): TroublePart[] {
  return sources.flatMap((source, index): TroublePart[] => {
    const one = { key: source.key, project: source.project, name: source.name };
    if (index === 0) return [one];
    return [index === sources.length - 1 ? ' and ' : ', ', one];
  });
}

function stoppedSentence(sources: readonly SickSource[], now: string): TroublePart[] {
  const [one] = sources;
  if (one === undefined) return [];
  if (sources.length > 1) return [...named(sources), ' take in no errors.'];
  if (one.problem == null || !one.pulls) return [...named(sources), ' takes in no errors.'];
  if (neverRead(one)) return [...named(sources), ' was never read.'];
  return [...named(sources), ` could not be read for ${lasts(one.problem.since, now)}.`];
}

export function troubleOf(sources: readonly SickSource[], now: string): TroublePart[] {
  const full = sources.filter((source) => source.health === 'limited' && source.problem == null);
  const stopped = stoppedSentence(
    sources.filter((source) => !full.includes(source)),
    now,
  );
  if (full.length === 0) return stopped;
  const limit = full.length === 1 ? ' reached its hourly ticket limit.' : ' reached the hourly ticket limit.';
  return [...stopped, ...(stopped.length === 0 ? [] : [' ']), ...named(full), limit];
}

export function troubleText(parts: readonly TroublePart[]): string {
  return parts.map((part) => (typeof part === 'string' ? part : part.name)).join('');
}

type Environment = NonNullable<OverviewProject['environments']>[number];

function closingEnvironment(environments: readonly Environment[]): Environment | undefined {
  return environments.find((environment) => environment.closing && environment.enabled);
}

export type ProjectStand = {
  key: string;
  name: string;
  open: number;
  s1: number;
  now: number;
  before: number;
  connected: boolean;
  trouble: TroublePart[];
  last: { name: string; version: string | null; since: string | null } | null;
};

function standOf(project: OverviewProject, standings: readonly Standing[], now: string): ProjectStand {
  const own = standings.filter((standing) => standing.ticket.project.key === project.key);
  const sum = (of: (ticket: Ticket) => number) => own.reduce((total, standing) => total + of(standing.ticket), 0);
  const environments = project.environments ?? [];
  const last = closingEnvironment(environments) ?? environments.filter((environment) => environment.enabled).at(-1);
  return {
    key: project.key,
    name: project.name,
    open: project.openTickets,
    s1: openS1Of(own).length,
    now: sum(errorsToday),
    before: sum((ticket) => ticket.errorsDay?.before ?? 0),
    connected: project.sources.length > 0,
    trouble: troubleOf(sickSources([project], null), now),
    last:
      last === undefined ? null : { name: last.name, version: last.version ?? null, since: last.runningSince ?? null },
  };
}

export function projectStands(
  projects: readonly OverviewProject[],
  standings: readonly Standing[],
  now: string,
): ProjectStand[] {
  return projects
    .map((project) => standOf(project, standings, now))
    .sort((left, right) => right.s1 - left.s1 || right.now - left.now || left.name.localeCompare(right.name));
}

export function onlyOn(
  ticket: Pick<Ticket, 'environments' | 'occurrences'>,
  environments: readonly Environment[] | undefined,
): string | null {
  const closing = closingEnvironment(environments ?? []);
  const [only, ...others] = ticket.environments;
  if (closing === undefined || only === undefined || others.length > 0) return null;
  if (ticket.occurrences == null || ticket.occurrences.count === 0) return null;
  const place = environmentName(environments, only);
  if (place === closing.name) return null;
  return `Only on ${place}`;
}

export function peopleLine(
  assignees: readonly TicketAssignee[],
  meId: string,
  names: ReadonlyMap<string, string>,
): string {
  const others = assignees
    .filter((person) => person.id !== meId)
    .map((person) => firstName(names.get(person.id) ?? person.handle));
  const you = assignees.some((person) => person.id === meId) ? ['You'] : [];
  return list([...you, ...others]);
}

export type TodayView = Pile | 'news' | null;

export const SPANS = ['visit', 'today', 'week', 'month'] as const;

export type Span = (typeof SPANS)[number];

export type TodayAddress = { show: TodayView; by: string | null; since: Span };

const DAYS_BACK: Readonly<Record<Exclude<Span, 'visit'>, number>> = { today: 0, week: 6, month: 29 };

const EVENING_FROM = 17;

function isPile(value: string | null): value is Pile {
  return PILES.some((pile) => pile === value);
}

function isSpan(value: string | null): value is Span {
  return SPANS.some((span) => span === value);
}

export function readTodayAddress(search: string): TodayAddress {
  const asked = new URLSearchParams(search);
  const show = asked.get('show');
  const since = asked.get('since');
  return {
    show: show === 'news' || isPile(show) ? show : null,
    by: asked.get('by'),
    since: isSpan(since) ? since : 'visit',
  };
}

export function todaySearch(search: string, next: Partial<TodayAddress>): string {
  const merged = { ...readTodayAddress(search), ...next };
  const written = new URLSearchParams();
  const project = new URLSearchParams(search).get('project');
  if (project !== null) written.set('project', project);
  if (merged.show !== null) written.set('show', merged.show);
  if (merged.show === 'news') {
    if (merged.by !== null) written.set('by', merged.by);
    if (merged.since !== 'visit') written.set('since', merged.since);
  }
  const text = written.toString();
  return text === '' ? '' : `?${text}`;
}

export function spanSince(span: Span, now: string, zone: string): string | null {
  if (span === 'visit') return null;
  const midnight = Temporal.Instant.from(now).toZonedDateTimeISO(zone).startOfDay();
  return midnight.subtract({ days: DAYS_BACK[span] }).toInstant().toString();
}

function inTheEvening(at: string): boolean {
  return Temporal.Instant.from(at).toZonedDateTimeISO(Temporal.Now.timeZoneId()).hour >= EVENING_FROM;
}

export function spanName(span: Span, visit: string, now: string): string {
  if (span === 'today') return 'midnight';
  if (span === 'week') return 'a week ago';
  if (span === 'month') return 'a month ago';
  const said = moment(visit, now);
  return said === 'yesterday' && inTheEvening(visit) ? 'yesterday evening' : said;
}
