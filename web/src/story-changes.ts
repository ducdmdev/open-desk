import type { ActivityChange, HistoryEntry } from '@web/api.ts';
import { type ChangeContext, type ChangedTicket, joinedPhrases, type Phrase, phrasesOf } from '@web/change-model.ts';
import { epochMs, fileTypeLabel, formatBytes } from '@web/format.ts';
import { plainLines } from '@web/markdown-model.ts';
import { list } from '@web/say.ts';
import {
  apart,
  type Beat,
  beat,
  HOUR_MS,
  icon,
  MINUTE_MS,
  statusName,
  type Telling,
  type Words,
  writerOf,
} from '@web/story-beat.ts';
import { environmentNamer } from '@web/story-filing.ts';
import { numberIn, textIn } from '@web/story-pulls.ts';
import { commentBeat, saysWhyClosed, toldByDesk } from '@web/story-work.ts';

const JOIN_MS = 3 * HOUR_MS;
const MOVE_MS = 10 * MINUTE_MS;
const NOTE_MS = 2 * MINUTE_MS;
const KEPT_FOR_ITSELF: ReadonlySet<string> = new Set([
  'closedAt',
  'evidence',
  'triageModel',
  'fix_coverage',
  'mirror_link',
  'release_close',
  'release_tracking_close',
]);

const SAID_ELSEWHERE: ReadonlySet<string> = new Set([
  'comment',
  'question',
  'comment_edited',
  'created',
  'regressed_at',
  'release_regression',
]);

const SIGHTINGS: ReadonlySet<string> = new Set(['environment_state', 'release_completed']);

const DESK_SAYS: ReadonlySet<string> = new Set([
  'status',
  'canonical_ticket',
  'assignees',
  'assigneeUserId',
  'project',
  'releaseTracking',
  'relation',
]);

const GITHUB_SAYS: ReadonlySet<string> = new Set(['status', 'title', 'summary', 'labels', 'assignees']);

function isChange(input: Telling, entry: HistoryEntry): boolean {
  const { field, actor } = entry;
  if (input.used.has(entry.id) || KEPT_FOR_ITSELF.has(field) || SAID_ELSEWHERE.has(field)) return false;
  if (SIGHTINGS.has(field)) return input.lifecycle === null && entry.place == null;
  if (field === 'attachment_added' || field === 'attachment_removed') return input.filesOff !== true;
  if (field === 'link_state') return false;
  if (actor.kind === 'system') return DESK_SAYS.has(field);
  if (actor.kind === 'github') return GITHUB_SAYS.has(field);
  return actor.kind === 'agent' || field !== 'link' || textIn(entry.to, 'kind') !== null;
}

type Change = {
  entry: HistoryEntry;
  phrase: Phrase;
  actor: string;
  notes: string[];
  noted: string[];
};

function typeWords(contentType: string): string {
  const label = fileTypeLabel(contentType);
  if (label === 'file') return 'a file';
  return `${/^(HTML|A2UI)/.test(label) ? 'an' : 'a'} ${label}`;
}

function fileNameOf(files: Telling['files'], entry: HistoryEntry): string | null {
  if (entry.field !== 'attachment_added' && entry.field !== 'attachment_removed') return null;
  const value = entry.field === 'attachment_added' ? entry.to : entry.from;
  const id = textIn(value, 'id');
  return files?.find((file) => file.id === id)?.fileName ?? typeWords(textIn(value, 'contentType') ?? '');
}

function toChange(entry: HistoryEntry, words: Words, files: Telling['files']): ActivityChange {
  const fileName = fileNameOf(files, entry);
  return {
    ...(fileName === null ? {} : { fileName }),
    id: entry.id,
    at: entry.createdAt,
    field: entry.field,
    from: entry.from ?? null,
    to: entry.to ?? null,
    via: entry.via,
    forced: entry.forced,
    actor: { kind: entry.actor.kind, userId: entry.actor.userId ?? null, name: words.full(entry.actor) },
    ...(entry.pull == null ? {} : { pull: entry.pull }),
  };
}

const CLOSE_REASONS: Readonly<Record<string, string>> = {
  not_planned: ', as not planned',
  duplicate: ', as a duplicate',
};

function closedUntracked({ history }: Telling, entry: HistoryEntry): boolean {
  return (
    entry.field === 'status' &&
    history.some(
      (other) =>
        other.field === 'release_tracking_close' &&
        other.from === entry.from &&
        textIn(other.to, 'status') === entry.to &&
        apart(other.createdAt, entry.createdAt) <= MINUTE_MS,
    )
  );
}

function reasonedCloses(input: Telling): ReadonlySet<string> {
  const reasons = input.ticket.comments.filter((comment) => toldByDesk(input, comment));
  const near = (left: string, right: string) => apart(left, right) <= MINUTE_MS;
  const marks = input.history.filter(
    (entry) =>
      entry.field === 'release_tracking_close' && reasons.some((reason) => near(reason.createdAt, entry.createdAt)),
  );
  const told = input.history.filter((entry) =>
    marks.some(
      (mark) =>
        near(mark.createdAt, entry.createdAt) &&
        ((entry.field === 'status' && entry.from === mark.from && entry.to === textIn(mark.to, 'status')) ||
          (entry.field === 'releaseTracking' && entry.to === 'untracked' && textIn(mark.to, 'by') === 'override')),
    ),
  );
  return new Set(told.map((entry) => entry.id));
}

function closeReason(input: Telling, entry: HistoryEntry): string | null {
  if (closedUntracked(input, entry)) return ', release not followed';
  if (entry.field !== 'status' || entry.actor.kind !== 'system') return null;
  const why = input.history.find(
    (other) => other.field === 'release_close' && apart(other.createdAt, entry.createdAt) <= MINUTE_MS,
  );
  return why === undefined ? null : (CLOSE_REASONS[textIn(why.to, 'reason') ?? ''] ?? null);
}

function takenBack(history: readonly HistoryEntry[]): ReadonlySet<string> {
  const marks = history.filter((entry) => entry.field === 'status_taken_back');
  const marked = (entry: HistoryEntry) =>
    marks.some((mark) => mark.createdAt === entry.createdAt && mark.actor.userId === entry.actor.userId);
  const moves = history.filter((entry) => entry.field === 'status' && marked(entry)).map((entry) => entry.id);
  const fixes = history
    .filter((entry) => entry.field === 'fixes' && textIn(entry.to, 'reason') === 'move_taken_back')
    .flatMap((entry) => [entry.id, textIn(entry.to, 'undoes') ?? entry.id]);
  return new Set([...moves, ...fixes]);
}

export function changesOf(input: Telling): Change[] {
  const { ticket, history, workflow, me, deskName, words } = input;
  const context: ChangeContext = {
    meId: me.id,
    statuses: workflow.statuses,
    projectName: input.projectName,
    environmentName: (_project, key) => environmentNamer(input)(key),
    personName: words.nameOfId,
    deskName,
    ownRepos: () => input.repos ?? null,
  };
  const about: ChangedTicket = {
    project: ticket.project.key,
    source: ticket.source,
    omitted: history.length < (ticket.historyTotal ?? history.length) ? 1 : 0,
    since: ticket.createdAt,
  };
  const phrases = new Map(
    phrasesOf(
      history.map((entry) => toChange(entry, words, input.files)),
      about,
      context,
    ).map((phrase) => [phrase.change.id, phrase]),
  );
  const reasoned = reasonedCloses(input);
  const undone = takenBack(history);
  return history
    .filter((entry) => !reasoned.has(entry.id) && !undone.has(entry.id) && isChange(input, entry))
    .flatMap((entry) => {
      const phrase = phrases.get(entry.id);
      if (phrase === undefined) return [];
      const reason = closeReason(input, entry);
      const said =
        reason === null
          ? phrase.said
          : { ...phrase.said, text: `${phrase.said.text}${reason}`, status: `${phrase.said.status}${reason}` };
      const actor = `${entry.actor.kind}:${entry.actor.userId ?? ''}:${entry.via === 'mcp'}`;
      return [{ entry, phrase: { ...phrase, said }, actor, notes: [], noted: [] }];
    });
}

function nearest<T>(found: readonly T[], at: string, atOf: (item: T) => string, within: number): T | undefined {
  return found
    .filter((item) => apart(atOf(item), at) <= within)
    .sort((left, right) => apart(atOf(left), at) - apart(atOf(right), at))[0];
}

export function movedBeside(input: Telling, beats: readonly Beat[], changes: readonly Change[]): Change[] {
  const moves = changes.filter((change) => change.entry.field === 'status' && change.entry.actor.kind === 'system');
  const taken = new Set<string>();
  for (const move of moves) {
    const free = beats.filter((found) => found.movable && found.moved === null);
    const beside = nearest(free, move.entry.createdAt, (found) => found.at, MOVE_MS);
    if (beside === undefined) continue;
    const status = input.workflow.statuses.find((found) => found.key === move.entry.to);
    beside.moved = {
      name: status?.name ?? String(move.entry.to),
      color: status?.color ?? null,
    };
    beside.sources = [...beside.sources, move.entry.id];
    taken.add(move.entry.id);
  }
  return changes.filter((change) => !taken.has(change.entry.id));
}

export function closeReasons(input: Telling): Beat[] {
  return input.ticket.comments
    .filter((comment) => comment.author.kind === 'system' && saysWhyClosed(input, comment))
    .map((comment) => commentBeat(input, comment));
}

export function deskNotes(input: Telling, beats: readonly Beat[], changes: readonly Change[]): Beat[] {
  const notes = input.ticket.comments.filter(
    (comment) => comment.author.kind === 'system' && !saysWhyClosed(input, comment),
  );
  const moves = changes.filter((change) => change.entry.actor.kind === 'system');
  const facts = beats.filter((found) => found.movable);
  return notes.flatMap((comment) => {
    const move = nearest(moves, comment.createdAt, (change) => change.entry.createdAt, NOTE_MS);
    if (move !== undefined) {
      move.notes.push(plainLines(comment.body));
      move.noted.push(comment.id);
      return [];
    }
    const fact = nearest(facts, comment.createdAt, (found) => found.at, NOTE_MS);
    if (fact !== undefined) {
      fact.details = [plainLines(comment.body), ...fact.details];
      fact.sources = [...fact.sources, comment.id];
      return [];
    }
    return [commentBeat(input, comment)];
  });
}

const FIELD_WORDS: Readonly<Record<string, string>> = {
  status: 'Status',
  severity: 'Severity',
  priority: 'Priority',
  assignees: 'People',
  assigneeUserId: 'People',
  labels: 'Labels',
  environments: 'Environments',
  project: 'Project',
  releaseTracking: 'Release',
  title: 'Title',
  summary: 'Summary',
  component: 'Component',
  suspectedRootCause: 'Cause',
  reproduction: 'Steps',
  suggestedFix: 'Fix',
  expectedResult: 'Expected',
  acceptanceCriteria: 'Criteria',
  confidence: 'Confidence',
};

const TEXT_FIELDS: ReadonlySet<string> = new Set([
  'title',
  'summary',
  'component',
  'suspectedRootCause',
  'reproduction',
  'suggestedFix',
  'expectedResult',
  'acceptanceCriteria',
  'confidence',
]);

const TRACKING_WORDS: Readonly<Record<string, string>> = {
  tracked: 'Always',
  untracked: 'Never',
  auto: 'As the rules say',
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

function valueWords(input: Telling, field: string, value: unknown): string | null {
  const name = (id: string) => (id === input.me.id ? 'You' : (input.words.nameOfId(id) ?? 'Somebody'));
  if (field === 'status') return statusName(input.workflow, value);
  if (field === 'severity' || field === 'priority') return typeof value === 'string' ? value : 'None';
  if (field === 'assignees') return list(strings(value).map(name)) || 'Nobody';
  if (field === 'assigneeUserId') return typeof value === 'string' ? name(value) : 'Nobody';
  if (field === 'labels') return list(strings(value)) || 'None';
  if (field === 'environments') return list([...new Set(strings(value).map(environmentNamer(input)))]) || 'None';
  if (field === 'project') return input.projectName(String(value));
  if (field === 'releaseTracking') return TRACKING_WORDS[String(value)] ?? null;
  if (TEXT_FIELDS.has(field)) {
    if (typeof value !== 'string' || value === '') return 'Nothing';
    return field === 'title' ? value : plainLines(value);
  }
  return null;
}

function changedValues(input: Telling, group: readonly Change[]): string[] {
  const first = new Map<string, Change>();
  const last = new Map<string, Change>();
  for (const change of group) {
    const { field } = change.entry;
    if (FIELD_WORDS[field] === undefined) continue;
    if (!first.has(field)) first.set(field, change);
    last.set(field, change);
  }
  const several = first.size > 1;
  const said = (field: string, when: 'before' | 'after', value: unknown): string[] => {
    const words = valueWords(input, field, value);
    if (words === null) return [];
    const lone = when === 'before' ? 'Before' : 'After';
    return [`${several ? `${FIELD_WORDS[field]} ${when}` : lone}: ${words}`];
  };
  return [
    ...[...first].flatMap(([field, change]) => said(field, 'before', change.entry.from)),
    ...[...last].flatMap(([field, change]) => (TEXT_FIELDS.has(field) ? said(field, 'after', change.entry.to) : [])),
  ];
}

function removedFiles(group: readonly Change[]): string[] {
  return group.flatMap(({ entry }) => {
    if (entry.field !== 'attachment_removed') return [];
    const type = fileTypeLabel(textIn(entry.from, 'contentType') ?? '');
    const size = numberIn(entry.from, 'sizeBytes');
    return [size === null ? `Removed: ${type}` : `Removed: ${type}, ${formatBytes(size)}`];
  });
}

function ways(group: readonly Change[]): string[] {
  if (group.some(({ entry }) => entry.via === 'api')) return ['Through the API.'];
  return group.some(({ entry }) => entry.via === 'job' && entry.actor.kind === 'user')
    ? ['Moved with other tickets.']
    : [];
}

function changeBeat(input: Telling, group: readonly Change[]): Beat | null {
  const [head] = group;
  if (head === undefined) throw new Error('a change line without a change');
  const { entry, phrase } = head;
  const text = joinedPhrases(group.map((change) => change.phrase));
  if (text === '') return null;
  const { who } = phrase.subject;
  const client = entry.via === 'mcp' && entry.actor.kind === 'user';
  const title = who === null ? text : `${who} ${text}`;
  return beat({
    id: `change-${entry.id}`,
    at: entry.createdAt,
    kind: 'did',
    look: 'small',
    writer: writerOf(entry.actor, client),
    mark: icon('dot'),
    title,
    details: [
      ...group.flatMap((change) => change.notes),
      ...changedValues(input, group),
      ...removedFiles(group),
      ...ways(group),
    ],
    sources: group.flatMap((change) => [change.entry.id, ...change.noted]),
    by: { userId: entry.actor.userId ?? null, client },
  });
}

type Item = { at: number } & ({ beat: Beat } | { change: Change });

export function inOrder(
  input: Telling,
  beats: readonly Beat[],
  changes: readonly Change[],
  after: readonly Beat[],
): Beat[] {
  const items: Item[] = [
    ...beats.map((found) => ({ at: epochMs(found.at), beat: found })),
    ...changes.map((change) => ({ at: epochMs(change.entry.createdAt), change })),
    ...after.map((found) => ({ at: epochMs(found.at), beat: found })),
  ].sort((left, right) => left.at - right.at);
  const told: Beat[] = [];
  let group: Change[] = [];
  const flush = () => {
    const found = group.length > 0 ? changeBeat(input, group) : null;
    if (found !== null) told.push(found);
    group = [];
  };
  for (const item of items) {
    if ('beat' in item) {
      flush();
      told.push(item.beat);
      continue;
    }
    const [head] = group;
    const { actor, entry } = item.change;
    const apartFromHead = head === undefined ? 0 : apart(entry.createdAt, head.entry.createdAt);
    if (head !== undefined && (head.actor !== actor || apartFromHead >= JOIN_MS)) flush();
    group.push(item.change);
  }
  flush();
  return told;
}
