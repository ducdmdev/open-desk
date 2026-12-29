import type { HistoryEntry } from '@web/api.ts';
import { epochMs } from '@web/format.ts';
import { count } from '@web/say.ts';
import { type Beat, type StoryInput, type Telling, wordsOf } from '@web/story-beat.ts';
import { changesOf, closeReasons, deskNotes, inOrder, movedBeside } from '@web/story-changes.ts';
import { cameBack, filed, firstError, rates, withChart } from '@web/story-filing.ts';
import {
  agentComment,
  guess,
  isAnalysed,
  lastRunLine,
  looseCause,
  personFields,
  writtenBeats,
} from '@web/story-guess.ts';
import { closedLine, commentBeat, fileBeats, hiddenPulls, namedPulls, releaseBeats } from '@web/story-work.ts';

export type Show = 'all' | 'people' | 'clients' | 'did';

export const SHOWS: Readonly<Record<Show, string>> = {
  all: 'Everything',
  people: 'What people wrote',
  clients: 'What AI clients wrote',
  did: 'What changed',
};

export type Folded = { head: Beat[]; hidden: number | null; tail: Beat[] };

export type Fold = 'whole' | { from: string; at: string };

const FEW = 13;
const LAST = 10;
const FILTERED_FROM = 8;
const FOLLOWS_MS = 10_000;
const MOVED_MS = 60_000;

export function mergedHistory(older: readonly HistoryEntry[], recent: readonly HistoryEntry[]): HistoryEntry[] {
  const byId = new Map([...older, ...recent].map((entry) => [entry.id, entry]));
  return [...byId.values()].sort(
    (left, right) => epochMs(left.createdAt) - epochMs(right.createdAt) || left.id.localeCompare(right.id),
  );
}

export function storyOf(input: StoryInput): Beat[] {
  const telling: Telling = { ...input, words: wordsOf(input), used: new Set() };
  const { ticket, me } = telling;
  const start = ticket.source === 'error' ? firstError(telling) : filed(telling);
  const mine = personFields(telling);
  const note = isAnalysed(ticket) ? agentComment(telling) : null;
  const writtenBy = writtenBeats(telling, mine);
  const guessed = guess(telling, mine, note);
  const comments = ticket.comments
    .filter((comment) => comment.author.kind !== 'system' && comment.id !== note?.id)
    .map((comment) => commentBeat(telling, comment));
  const beats = withChart(telling, [
    start,
    ...guessed,
    ...lastRunLine(telling),
    ...looseCause(telling, mine),
    ...rates(telling),
    ...cameBack(telling),
    ...writtenBy,
    ...comments,
    ...fileBeats(telling),
    ...(me.seesGithub ? namedPulls(telling) : hiddenPulls(telling)),
    ...releaseBeats(telling),
  ]);
  for (const found of beats) for (const source of found.sources) telling.used.add(source);
  const changes = movedBeside(telling, beats, changesOf(telling));
  const noted = deskNotes(telling, beats, changes);
  return inOrder(telling, [...beats, ...noted, ...closedLine(telling)], changes, closeReasons(telling));
}

export function filterStory(beats: readonly Beat[], show: Show): Beat[] {
  if (show === 'all') return [...beats];
  if (show === 'did') return beats.filter((found) => found.kind !== 'said');
  const writer = show === 'people' ? 'person' : 'client';
  return beats.filter((found) => found.kind === 'said' && found.writer === writer);
}

export function filterOffered(beats: readonly Beat[]): boolean {
  return beats.length > FILTERED_FROM;
}

export function foldAt(beats: readonly Beat[], complete: boolean): Fold {
  if (complete && beats.length <= FEW) return 'whole';
  const start = beats[Math.max(1, beats.length - LAST)];
  return start === undefined ? 'whole' : { from: start.id, at: start.at };
}

function startOf(beats: readonly Beat[], fold: Fold): number {
  if (fold === 'whole') return 1;
  const kept = beats.findIndex((found) => found.id === fold.from && found.at === fold.at);
  if (kept !== -1) return Math.max(1, kept);
  const later = beats.findIndex((found) => epochMs(found.at) >= epochMs(fold.at) - MOVED_MS);
  return Math.max(1, later === -1 ? beats.length - 1 : later);
}

export function foldStory(
  beats: readonly Beat[],
  { whole, complete, fold = foldAt(beats, complete) }: { whole: boolean; complete: boolean; fold?: Fold | undefined },
): Folded {
  const [first] = beats;
  const start = startOf(beats, fold);
  if (whole || first === undefined || (complete && start <= 1)) return { head: [...beats], hidden: 0, tail: [] };
  return { head: [first], hidden: complete ? start - 1 : null, tail: beats.slice(start) };
}

export function newSinceIn(beats: readonly Beat[], lastVisitAt: string | null | undefined): number {
  if (lastVisitAt == null) return -1;
  const index = beats.findIndex((found) => epochMs(found.at) > epochMs(lastVisitAt));
  return index <= 0 ? -1 : index;
}

export type Recorded = {
  id: string;
  createdAt: string;
  via?: string | null | undefined;
  actor: { kind: string; userId?: string | null | undefined };
};

export function followedFrom(records: readonly Recorded[], meId: string): ReadonlySet<string> {
  const mine = records
    .filter(({ actor, via }) => actor.kind === 'user' && actor.userId === meId && via !== 'mcp')
    .map((record) => epochMs(record.createdAt));
  const near = (at: number) => mine.some((own) => Math.abs(at - own) <= FOLLOWS_MS);
  return new Set(
    records.flatMap((record) => (record.actor.kind === 'system' && near(epochMs(record.createdAt)) ? [record.id] : [])),
  );
}

export function arrivalIn(
  beats: readonly Beat[],
  known: ReadonlySet<string>,
  meId: string,
): { say: string; id: string } | null {
  const fresh = beats.filter(
    (found) =>
      found.sources.some((source) => !known.has(source)) && !(found.by?.userId === meId && found.by.client === false),
  );
  const latest = fresh.sort((left, right) => epochMs(left.at) - epochMs(right.at)).at(-1);
  if (latest === undefined) return null;
  return { say: fresh.length === 1 ? latest.news : count(fresh.length, 'new line'), id: latest.id };
}
