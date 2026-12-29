import type { HistoryEntry, LifecycleEnvironment, TicketComment } from '@web/api.ts';
import { canEditComment, commentSaid } from '@web/comment-model.ts';
import { epochMs } from '@web/format.ts';
import { firstWords } from '@web/question-model.ts';
import { firstName, versionSaid } from '@web/say.ts';
import {
  type Actor,
  type AskedAbove,
  apart,
  type Beat,
  beat,
  doneKeys,
  faceMark,
  icon,
  MINUTE_MS,
  type Telling,
  writerOf,
} from '@web/story-beat.ts';
import { type PullLine, pullLines, textIn } from '@web/story-pulls.ts';

const OLD_CLOSE = /^Not release-tracked \((?:override(?: by [^()]*)?|rule \d+: .*)\): moved to .+\.$/s;

const DESK: Actor = { kind: 'system', userId: null, handle: null };

const SAID_AS: Readonly<Record<'asked' | 'answered' | 'feedback', string>> = {
  asked: 'asked',
  answered: 'answered',
  feedback: 'gave feedback',
};

const NEWS_OF: Readonly<Record<'asked' | 'answered' | 'feedback' | 'plain', string>> = {
  asked: 'asked a question',
  answered: 'answered',
  feedback: 'gave feedback',
  plain: 'wrote a comment',
};

function askedAbove(comments: readonly TicketComment[], answered: string | null | undefined): AskedAbove | null {
  if (answered == null) return null;
  const question = comments.find((found) => found.id === answered && found.kind === 'question');
  return question === undefined ? null : { beat: `comment-${question.id}`, words: firstWords(question.body) };
}

export function saysWhyClosed({ history }: Telling, comment: TicketComment): boolean {
  return history.some(
    (entry) => entry.field === 'release_tracking_close' && apart(entry.createdAt, comment.createdAt) <= MINUTE_MS,
  );
}

function closedInOldWords(input: Telling, comment: TicketComment): boolean {
  if (comment.author.kind !== 'user' || !OLD_CLOSE.test(comment.body)) return false;
  const { history, ticket } = input;
  return saysWhyClosed(input, comment) || history.length < (ticket.historyTotal ?? history.length);
}

export function toldByDesk(input: Telling, comment: TicketComment): boolean {
  return comment.author.kind === 'system' ? saysWhyClosed(input, comment) : closedInOldWords(input, comment);
}

export function commentBeat(input: Telling, comment: TicketComment): Beat {
  const { words, ticket, me } = input;
  const desk = closedInOldWords(input, comment);
  const author = desk ? DESK : comment.author;
  const client = !desk && comment.via === 'mcp' && author.kind === 'user';
  const name = words.alone(author, client);
  const said = commentSaid(comment);
  return beat({
    id: `comment-${comment.id}`,
    at: comment.createdAt,
    kind: 'said',
    writer: author.kind === 'agent' || author.kind === 'system' ? 'desk' : writerOf(author, client),
    mark: faceMark(words.face(author)),
    title: said === null ? name : `${name} ${SAID_AS[said]}`,
    news: `${words.inSentence(author, client)} ${NEWS_OF[said ?? 'plain']}`,
    edited: comment.editedAt ?? null,
    parts: [
      {
        kind: 'speech',
        comment,
        editable: !desk && canEditComment(ticket.comments, comment.id, me.id),
        question: askedAbove(ticket.comments, comment.answers),
      },
    ],
    sources: [comment.id],
    by: { userId: author.userId ?? null, client },
  });
}

export function fileBeats({ files, history, words }: Telling): Beat[] {
  return (files ?? []).map((file) => {
    const who: Actor = { kind: 'user', userId: file.uploadedBy.userId, handle: file.uploadedBy.handle ?? null };
    const client = file.via === 'mcp';
    const added = history.filter((entry) => entry.field === 'attachment_added' && textIn(entry.to, 'id') === file.id);
    return beat({
      id: `file-${file.id}`,
      at: file.createdAt,
      kind: 'said',
      writer: writerOf(who, client),
      mark: faceMark(words.face(who)),
      title: `${words.inSentence(who, client)} added ${file.fileName}`,
      parts: [{ kind: 'file', file }],
      sources: [file.id, ...added.map((entry) => entry.id)],
      by: { userId: file.uploadedBy.userId, client },
    });
  });
}

type PullSubject = { own: string; of: string; opened: string };

type Arrived = { id: string; at: string; live: boolean; where: string; sources: string[] };

function pullSubject({ words, me }: Telling, line: PullLine): PullSubject | null {
  const author = line.author;
  if (author == null) return null;
  if (author.person === null) return { own: author.login, of: `${author.login}'s`, opened: author.login };
  if (author.person.id === me.id) return { own: 'You', of: 'Your', opened: 'You' };
  const first = firstName(words.full({ kind: 'user', userId: author.person.id, handle: author.person.name }));
  return { own: first, of: `${first}'s`, opened: first };
}

function openTitle(subject: PullSubject | null, line: PullLine, another: boolean): string {
  const verb = line.state === 'draft' ? 'started' : 'opened';
  const what = another ? 'one more pull request' : 'a pull request';
  if (subject === null) return `${another ? 'One more pull request' : 'A pull request'} was ${verb}`;
  return `${subject.opened} ${verb} ${what}`;
}

function mergedTitle(subject: PullSubject | null, another: boolean): string {
  if (subject === null) return another ? 'One more fix was merged' : 'A fix was merged';
  if (!another) return `${subject.of} fix was merged`;
  return subject.own === 'You' ? 'One more fix of yours was merged' : `One more fix of ${subject.own} was merged`;
}

function openedLine(input: Telling, line: PullLine): Beat[] {
  if (line.mergedAt === null || line.linkedBy !== null || epochMs(line.openedAt) >= epochMs(line.mergedAt)) return [];
  const subject = pullSubject(input, line);
  const title = subject === null ? `${line.reference} was opened` : `${subject.opened} opened ${line.reference}`;
  return [
    beat({
      id: `opened-${line.id}`,
      at: line.openedAt,
      kind: 'did',
      look: 'small',
      movable: true,
      mark: icon('dot'),
      title,
    }),
  ];
}

function pullBeat(input: Telling, line: PullLine, another: boolean, aside: readonly PullLine[]): Beat {
  const merged = line.state === 'merged' && line.out === null;
  const shared = {
    id: `pull-${line.id}`,
    kind: 'fact' as const,
    look: merged ? ('calm' as const) : ('plain' as const),
    movable: true,
    mark: icon('pull'),
    parts: [
      { kind: 'pull' as const, pull: line },
      ...(aside.length === 0 ? [] : [{ kind: 'aside' as const, pulls: [...aside] }]),
    ],
  };
  const hand = merged ? null : line.linkedBy;
  if (hand !== null) {
    const client = hand.via === 'mcp';
    return beat({
      ...shared,
      at: hand.createdAt,
      title: `${input.words.inSentence(hand.actor, client)} linked ${line.reference}`,
      by: { userId: hand.actor.userId ?? null, client },
      sources: [...line.sources, hand.id],
    });
  }
  const subject = pullSubject(input, line);
  return beat({
    ...shared,
    at: merged ? (line.mergedAt ?? line.openedAt) : line.openedAt,
    title: merged ? mergedTitle(subject, another) : openTitle(subject, line, another),
    sources: line.sources,
  });
}

export function namedPulls(input: Telling): Beat[] {
  const { ticket, lifecycle, history, repos, now } = input;
  const lines = pullLines({ history, links: ticket.links, fixes: lifecycle?.fixes ?? [], own: repos, now });
  const counting = lines.filter((line) => line.out === null);
  const primary = counting[0] ?? lines.at(-1);
  if (primary === undefined) return [];
  const shown = counting.length === 0 ? [primary] : counting;
  const aside = lines.filter((line) => line.out !== null && line !== primary);
  return shown.flatMap((line) => [
    ...openedLine(input, line),
    pullBeat(input, line, line !== primary, line === primary ? aside : []),
  ]);
}

const HIDDEN_LOOKS: Readonly<Record<string, Beat['look']>> = { merged: 'calm', opened: 'small' };

const HIDDEN_PULLS: Readonly<Record<string, string>> = {
  opened: 'A pull request was opened',
  merged: 'A fix was merged',
  closed: 'A pull request was closed',
};

const LINKED_AS: Readonly<Record<string, string>> = { open: 'opened', draft: 'opened', merged: 'merged' };

function hiddenPullStep(entry: HistoryEntry): string | null {
  if (entry.actor.kind === 'user') return null;
  const state = textIn(entry.to, 'state');
  if (entry.field === 'link' && textIn(entry.to, 'kind') === 'pr') return LINKED_AS[state ?? 'open'] ?? null;
  if (entry.field !== 'link_state') return null;
  return state === 'merged' || state === 'closed' ? state : null;
}

export function hiddenPulls({ history }: Telling): Beat[] {
  return history.flatMap((entry) => {
    const step = hiddenPullStep(entry);
    const title = step === null ? undefined : HIDDEN_PULLS[step];
    if (title === undefined) return [];
    return [
      beat({
        id: `pull-${entry.id}`,
        at: entry.createdAt,
        kind: step === 'opened' ? 'did' : 'fact',
        look: HIDDEN_LOOKS[step ?? ''] ?? 'plain',
        movable: true,
        mark: step === 'opened' ? icon('dot') : icon('pull'),
        title,
        sources: [entry.id],
      }),
    ];
  });
}

const isSighting = (entry: HistoryEntry): boolean =>
  entry.field === 'environment_state' || entry.field === 'release_completed';

function sightings({ history }: Telling, environmentKey: string, version: string): string[] {
  return history
    .filter(
      (entry) =>
        isSighting(entry) &&
        entry.place == null &&
        textIn(entry.to, 'environment') === environmentKey &&
        textIn(entry.to, 'version') === version,
    )
    .map((entry) => entry.id);
}

function arrivalBeat({ id, at, live, where, sources }: Arrived): Beat {
  return beat({
    id,
    at,
    kind: 'fact',
    look: 'calm',
    movable: true,
    mark: icon(live ? 'live' : 'fix'),
    title: `${live ? 'Fix live in' : 'Fix on'} ${where}`,
    sources,
  });
}

function fixArrived(input: Telling, environment: LifecycleEnvironment, at: string, version: string): Beat {
  return arrivalBeat({
    id: `fix-${environment.key}-${at}`,
    at,
    live: environment.isClosing,
    where: `${environment.name}, with ${versionSaid(version)}`,
    sources: sightings(input, environment.key, version),
  });
}

function seenElsewhere({ history }: Telling): Beat[] {
  const found = new Map<string, Arrived>();
  for (const entry of history.filter(isSighting)) {
    const { place } = entry;
    const version = textIn(entry.to, 'version');
    if (place == null || version === null) continue;
    const id = `fix-${place.project ?? ''}-${place.name}-${version}`;
    const known = found.get(id);
    const project = place.project === null ? '' : `, in ${place.project}`;
    found.set(id, {
      id,
      at: known?.at ?? entry.createdAt,
      live: known?.live === true || place.closing,
      where: `${place.name}, with ${versionSaid(version)}${project}`,
      sources: [...(known?.sources ?? []), entry.id],
    });
  }
  return [...found.values()].map(arrivalBeat);
}

export function releaseBeats(input: Telling): Beat[] {
  const here = (input.lifecycle?.environments ?? []).flatMap((environment) => {
    const { fixed, lapsed, runningVersion, runningSince } = environment;
    if (fixed != null) return [fixArrived(input, environment, fixed.deployedAt, fixed.version)];
    if (lapsed == null) return [];
    const gone =
      runningVersion == null
        ? `${environment.name} no longer runs the fix`
        : `${environment.name} runs ${versionSaid(runningVersion)} again, without the fix`;
    return [
      fixArrived(input, environment, lapsed.deployedAt, lapsed.version),
      beat({
        id: `gone-${environment.key}`,
        at: runningSince ?? lapsed.deployedAt,
        timed: runningSince != null,
        kind: 'fact',
        look: 'loud',
        movable: true,
        mark: icon('gone'),
        title: gone,
      }),
    ];
  });
  return [...here, ...seenElsewhere(input)];
}

export function closedLine({ ticket, history, workflow }: Telling): Beat[] {
  const at = ticket.closedAt ?? null;
  if (ticket.status.category !== 'done' || at === null) return [];
  const done = doneKeys(workflow);
  const told = history.some((entry) => entry.field === 'status' && done.has(String(entry.to)));
  return told ? [] : [beat({ id: 'closed', at, kind: 'did', look: 'small', mark: icon('dot'), title: 'Closed' })];
}
