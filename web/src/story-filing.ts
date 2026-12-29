import type { HistoryEntry, TicketDetail, TicketTemplate } from '@web/api.ts';
import { environmentName } from '@web/environment-names.ts';
import { epochMs } from '@web/format.ts';
import { count, lasts, list, versionSaid } from '@web/say.ts';
import {
  type Actor,
  apart,
  type Beat,
  type BeatPart,
  beat,
  doneKeys,
  faceMark,
  HOUR_MS,
  icon,
  isText,
  MINUTE_MS,
  type Quote,
  type StoryInput,
  type Telling,
  type Told,
  writerOf,
  written,
} from '@web/story-beat.ts';
import { textIn } from '@web/story-pulls.ts';
import { causeOf, chartOf, errorsBetween, rateChanges, rateTitle } from '@web/story-rate.ts';
import { stackView } from '@web/ticket-model.ts';

const MOVE_MS = 10 * MINUTE_MS;

export function firstErrorAt(ticket: TicketDetail): string {
  return ticket.occurrences?.firstSeenAt ?? ticket.createdAt;
}

function messageOf(message: string | null, exception: string | null): string | null {
  if (message === null || exception === null || !message.startsWith(`${exception}:`)) return message;
  return written(message.slice(exception.length + 1));
}

function quoteOf(ticket: TicketDetail): Quote {
  const { evidence, errorPlace } = ticket;
  const stack = stackView(evidence?.excerpt ?? '');
  const code = evidence?.errorCode ?? null;
  return {
    exception: evidence?.exceptionType ?? null,
    message: messageOf(written(stack.message), evidence?.exceptionType ?? null),
    where: [errorPlace?.operation, errorPlace?.service, code === null ? null : `code ${code}`].filter(isText),
    frames: stack.frames,
    traceId: evidence?.traceIds[0] ?? null,
  };
}

export function firstError({ ticket }: Telling): Beat {
  const first = firstErrorAt(ticket);
  const cause = causeOf(ticket.activity?.releases ?? [], first);
  return beat({
    id: 'first',
    at: first,
    kind: 'fact',
    look: 'loud',
    mark: icon('error'),
    title:
      cause === null ? 'First error' : `First error, ${lasts(cause.at, first)} after ${versionSaid(cause.version)}`,
    parts: [{ kind: 'quote', quote: quoteOf(ticket) }],
  });
}

export const TOLD_FIELDS = ['summary', 'reproduction', 'expectedResult', 'acceptanceCriteria'] as const;

type ToldField = (typeof TOLD_FIELDS)[number];

const UNTYPED_LABELS: Readonly<Record<ToldField, string>> = {
  summary: 'What it is about',
  reproduction: 'Steps to reproduce',
  expectedResult: 'Expected result',
  acceptanceCriteria: 'Acceptance criteria',
};

function shapeOf(field: ToldField, text: string): Told['shape'] {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  if (lines.every((line) => /^\d+[.)]\s/.test(line))) return 'steps';
  if (field === 'acceptanceCriteria' && lines.length > 1) return 'bullets';
  return lines.every((line) => /^[-*]\s/.test(line)) ? 'bullets' : 'text';
}

function sectionsOf(
  ticket: TicketDetail,
  template: TicketTemplate | null,
): { id: string; label: string; field: ToldField }[] {
  if (ticket.type == null) return TOLD_FIELDS.map((field) => ({ id: field, field, label: UNTYPED_LABELS[field] }));
  return (template?.sections ?? []).flatMap((section) => {
    const field = TOLD_FIELDS.find((told) => told === section.field);
    return field === undefined ? [] : [{ id: section.id, label: section.label, field }];
  });
}

function toldSections(ticket: TicketDetail, template: TicketTemplate | null): Told[] {
  return sectionsOf(ticket, template).flatMap(({ id, label, field }) => {
    const text = written(ticket[field]);
    return text === null ? [] : [{ id, label, text, shape: shapeOf(field, text) }];
  });
}

export function environmentNamer({ lifecycle, places }: Pick<StoryInput, 'lifecycle' | 'places'>) {
  return (value: string): string => environmentName(places ?? lifecycle?.environments, value);
}

function seenWords(ticket: TicketDetail, namer: (value: string) => string): string | null {
  const places = [...new Set(ticket.environments.map(namer))];
  const component = written(ticket.component);
  const where = places.length === 0 ? null : `Seen on ${list(places)}`;
  const word = where === null ? 'Component' : 'component';
  const said = [where, component === null ? null : `${word} ${component}`].filter(isText).join(', ');
  return said === '' ? null : `${said}.`;
}

function toldPart(telling: Telling, knownAs: string | null = null): BeatPart {
  const { ticket, template } = telling;
  return {
    kind: 'told',
    sections: toldSections(ticket, template),
    seen: seenWords(ticket, environmentNamer(telling)),
    pending: ticket.type != null && template === null,
    knownAs,
  };
}

function issueAuthorId({ ticket, people }: Telling): string | null {
  const { userId, handle } = ticket.author ?? {};
  return userId ?? people.find((person) => person.handle === handle)?.id ?? null;
}

function otherName(input: Telling): string | null {
  const { handle, githubLogin } = input.ticket.author ?? {};
  if (!input.me.seesGithub || issueAuthorId(input) === null || githubLogin == null) return null;
  return handle?.toLowerCase() === githubLogin.toLowerCase() ? null : `Opened on GitHub as ${githubLogin}.`;
}

function issueFiled(input: Telling): Beat {
  const { ticket, me, words } = input;
  const login = ticket.author?.githubLogin ?? null;
  const userId = issueAuthorId(input);
  const opener: Actor = { kind: 'user', userId, handle: ticket.author?.handle ?? null };
  const stranger = me.seesGithub && login !== null ? login : 'Somebody';
  const who = userId === null ? stranger : words.inSentence(opener, false);
  const number = me.seesGithub ? (ticket.githubIssueNumber ?? null) : null;
  const url = ticket.githubIssueUrl ?? null;
  return beat({
    id: 'filed',
    at: ticket.githubCreatedAt ?? ticket.createdAt,
    kind: 'said',
    writer: 'person',
    movable: true,
    mark: userId === null ? faceMark({ name: stranger, kind: 'desk', mark: 'GH' }) : faceMark(words.face(opener)),
    title: number === null ? `${who} opened an issue` : `${who} opened issue #${number}`,
    link: number === null || url === null ? null : { label: `#${number}`, url },
    parts: [toldPart(input, otherName(input))],
    by: { userId, client: false },
  });
}

function withEvidence({ ticket }: Telling, filing: Beat): Beat {
  if (ticket.evidence == null) return filing;
  return { ...filing, parts: [...filing.parts, { kind: 'quote', quote: quoteOf(ticket) }] };
}

export function filed(input: Telling): Beat {
  return withEvidence(input, filing(input));
}

function filing(input: Telling): Beat {
  const { ticket, words } = input;
  if (ticket.source === 'github') return issueFiled(input);
  const author = ticket.author;
  const actor: Actor = {
    kind: author?.kind ?? 'system',
    userId: author?.userId ?? null,
    handle: author?.handle ?? null,
  };
  const client = author?.via === 'mcp';
  return beat({
    id: 'filed',
    at: ticket.createdAt,
    kind: 'said',
    writer: writerOf(actor, client),
    movable: true,
    mark: faceMark(words.face(actor)),
    title: `${words.inSentence(actor, client)} filed this ${ticket.type ?? 'ticket'}`,
    parts: [toldPart(input)],
    by: { userId: actor.userId ?? null, client },
  });
}

export function rates({ ticket, now }: Telling): Beat[] {
  const hours = ticket.activity?.hours;
  if (ticket.source !== 'error' || ticket.regressedAt != null || hours == null) return [];
  const releases = ticket.activity?.releases ?? [];
  return rateChanges(hours, releases, firstErrorAt(ticket), now).map((change) =>
    beat({
      id: `rate-${change.version}-${change.at}`,
      at: change.at,
      kind: 'fact',
      look: change.after > change.before ? 'loud' : 'calm',
      mark: icon('rate'),
      title: rateTitle(change),
    }),
  );
}

function regressionNear(history: readonly HistoryEntry[], at: string): HistoryEntry | undefined {
  return history.find((entry) => entry.field === 'release_regression' && apart(entry.createdAt, at) <= MOVE_MS);
}

function versionBack({ ticket, history, workflow }: Telling, at: string): string | null {
  const seen = textIn(regressionNear(history, at)?.to, 'serviceVersion');
  if (seen !== null) return seen;
  const done = doneKeys(workflow);
  const closed = history
    .filter((entry) => entry.field === 'status' && done.has(String(entry.to)) && epochMs(entry.createdAt) < epochMs(at))
    .map((entry) => epochMs(entry.createdAt));
  if (closed.length === 0) return null;
  const since = Math.max(...closed);
  const arrived = (ticket.activity?.releases ?? []).filter(
    (release) => epochMs(release.at) > since && epochMs(release.at) <= epochMs(at),
  );
  return arrived.at(-1)?.version ?? null;
}

function errorsSince({ ticket, now }: Telling, at: string): number {
  const hours = ticket.activity?.hours;
  if (hours == null || epochMs(at) < epochMs(hours.from)) return 0;
  const from = epochMs(at) - ((epochMs(at) - epochMs(hours.from)) % HOUR_MS);
  return errorsBetween(hours, from, epochMs(now), epochMs(now));
}

function backTitle(version: string | null, errors: number): string {
  const after = version === null ? '' : ` after ${version}`;
  return errors === 0 ? `Came back${after}` : `Came back${after}, ${count(errors, 'error')} since`;
}

export function cameBack(input: Telling): Beat[] {
  const { ticket, history } = input;
  const latest = ticket.regressedAt ?? null;
  const older = history
    .filter((entry) => entry.field === 'regressed_at')
    .filter((entry) => latest === null || apart(entry.createdAt, latest) > MOVE_MS)
    .map((entry) => ({ at: entry.createdAt, sources: [entry.id], errors: 0 }));
  const now =
    latest === null
      ? []
      : [
          {
            at: latest,
            sources: history
              .filter((entry) => entry.field === 'regressed_at' && apart(entry.createdAt, latest) <= MOVE_MS)
              .map((entry) => entry.id),
            errors: errorsSince(input, latest),
          },
        ];
  return [...older, ...now].map(({ at, sources, errors }) =>
    beat({
      id: `back-${at}`,
      at,
      kind: 'fact',
      look: 'loud',
      movable: true,
      mark: icon('error'),
      title: backTitle(versionBack(input, at), errors),
      sources,
    }),
  );
}

export function withChart({ ticket, now, timeZone }: Telling, beats: Beat[]): Beat[] {
  const hours = ticket.activity?.hours;
  const chart = hours == null ? null : chartOf(hours, ticket.activity?.releases ?? [], now, timeZone);
  if (chart === null) return beats;
  const carrier =
    beats.find((found) => found.id.startsWith('back-') && found.at === ticket.regressedAt) ??
    beats.find((found) => found.id.startsWith('rate-')) ??
    beats.find((found) => found.id === 'first');
  return beats.map((found) =>
    found === carrier ? { ...found, parts: [...found.parts, { kind: 'chart' as const, chart }] } : found,
  );
}
