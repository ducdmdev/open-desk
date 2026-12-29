import type { HistoryEntry, TicketComment, TicketDetail } from '@web/api.ts';
import { epochMs } from '@web/format.ts';
import {
  type Actor,
  apart,
  type Beat,
  beat,
  faceMark,
  type Guess,
  icon,
  MINUTE_MS,
  type Telling,
  type Written,
  writerOf,
  written,
} from '@web/story-beat.ts';
import { firstErrorAt, TOLD_FIELDS } from '@web/story-filing.ts';

const RUN_MS = MINUTE_MS;
const NOTE_MS = 2 * MINUTE_MS;
const LONG_ENOUGH = 20;
const SAID_BY_THE_LINE = /^(?:(?:AI|Triage) agent run \(model .*\)|A guess, not a finding)\.$/;
const LABEL = /^[A-Z][\w ]{0,30}:\s+/;

const WRITTEN_FIELDS = [
  ['suspectedRootCause', null],
  ['suggestedFix', 'Try this'],
  ['summary', 'In short'],
  ['component', 'Component'],
  ['reproduction', 'To reproduce'],
  ['expectedResult', 'Expected'],
  ['acceptanceCriteria', 'Acceptance'],
  ['confidence', 'Confidence'],
] as const;

type WrittenField = (typeof WRITTEN_FIELDS)[number][0];

type PersonField = NonNullable<TicketDetail['personFields']>[number];

export const isAnalysed = (ticket: TicketDetail): boolean => ticket.analysis != null || ticket.triageModel != null;

export function personFields({ ticket }: Telling): Map<string, PersonField> {
  const shownByFiling = ticket.source !== 'error' ? new Set<string>([...TOLD_FIELDS, 'component']) : new Set<string>();
  return new Map(
    (ticket.personFields ?? []).filter((field) => !shownByFiling.has(field.field)).map((field) => [field.field, field]),
  );
}

export function agentComment({ ticket }: Telling): TicketComment | null {
  const finished = ticket.analysis?.finishedAt;
  if (finished === undefined) return null;
  const near = ticket.comments.filter(
    (comment) => comment.author.kind === 'agent' && apart(comment.createdAt, finished) <= NOTE_MS,
  );
  return near.sort((left, right) => apart(left.createdAt, finished) - apart(right.createdAt, finished))[0] ?? null;
}

function agentRun({ ticket, history }: Telling): HistoryEntry[] {
  const finished = ticket.analysis?.finishedAt;
  if (finished === undefined) return [];
  return history.filter(
    (entry) =>
      entry.actor.kind === 'agent' && entry.field !== 'canonical_ticket' && apart(entry.createdAt, finished) <= RUN_MS,
  );
}

function userEdits({ history }: Telling, field: string): HistoryEntry[] {
  return history
    .filter((entry) => entry.field === field && entry.actor.kind === 'user')
    .sort((left, right) => epochMs(left.createdAt) - epochMs(right.createdAt));
}

function agentText(input: Telling, field: WrittenField, mine: ReadonlyMap<string, PersonField>): string | null {
  const person = mine.get(field);
  if (person === undefined) return written(input.ticket[field]);
  const [first] = userEdits(input, field);
  return typeof first?.from === 'string' ? written(first.from) : null;
}

function sinceTheRun({ ticket }: Telling, edit: HistoryEntry): boolean {
  const finished = ticket.analysis?.finishedAt;
  return finished === undefined || epochMs(edit.createdAt) > epochMs(finished);
}

function corrected(input: Telling, mine: ReadonlyMap<string, PersonField>): boolean {
  if (mine.has('suspectedRootCause')) return true;
  if (!mine.has('suggestedFix')) return false;
  const edits = userEdits(input, 'suggestedFix');
  return edits.length === 0 || edits.some((edit) => sinceTheRun(input, edit));
}

function fixInGuess(input: Telling, mine: ReadonlyMap<string, PersonField>): string | null {
  if (!mine.has('suggestedFix')) return written(input.ticket.suggestedFix);
  const since = userEdits(input, 'suggestedFix').find((edit) => sinceTheRun(input, edit));
  return typeof since?.from === 'string' ? written(since.from) : null;
}

function guessTitle(input: Telling, mine: ReadonlyMap<string, PersonField>): string {
  if (corrected(input, mine)) return 'AI guess, corrected since';
  const confidence = mine.has('confidence') ? null : input.ticket.confidence;
  return confidence == null ? 'AI guess' : `AI guess, ${confidence} confidence`;
}

const plain = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

function unsaid(note: string, shown: readonly (string | null)[]): string | null {
  const said = shown.flatMap((text) => (text === null ? [] : [plain(text)]));
  const kept = note.split('\n').filter((line) => {
    if (SAID_BY_THE_LINE.test(line.trim())) return false;
    const rest = plain(line.trim().replace(LABEL, ''));
    return rest === '' || !said.some((text) => text === rest || (rest.length >= LONG_ENOUGH && text.includes(rest)));
  });
  return written(kept.join('\n').replace(/\n{3,}/g, '\n\n'));
}

function guessOf(input: Telling, mine: ReadonlyMap<string, PersonField>, note: TicketComment | null): Guess {
  const { ticket } = input;
  const own = (field: WrittenField) => (mine.has(field) ? null : written(ticket[field]));
  const parts: [string, string | null][] = [
    ['In short', own('summary')],
    ['Component', own('component')],
    ['To reproduce', own('reproduction')],
    ['Expected', own('expectedResult')],
  ];
  const said = parts.filter((part): part is [string, string] => part[1] !== null);
  const cause = agentText(input, 'suspectedRootCause', mine);
  const fix = fixInGuess(input, mine);
  const why = mine.has('confidence') ? null : written(ticket.analysis?.confidenceReason);
  return {
    cause,
    fix,
    parts: said,
    why,
    model: ticket.analysis?.model ?? ticket.triageModel ?? null,
    finishedAt: ticket.analysis?.finishedAt ?? null,
    note: note === null ? null : unsaid(note.body, [cause, fix, why, ...said.map(([, text]) => text)]),
  };
}

function renaming(run: readonly HistoryEntry[]): string[] {
  const before = run.find((entry) => entry.field === 'title')?.from;
  return typeof before === 'string' ? ['The AI agent renamed the ticket.', `Before: ${before}`] : [];
}

export function guess(input: Telling, mine: ReadonlyMap<string, PersonField>, note: TicketComment | null): Beat[] {
  const { ticket } = input;
  if (!isAnalysed(ticket)) return [];
  const finished = ticket.analysis?.finishedAt;
  const run = agentRun(input);
  const title = guessTitle(input, mine);
  return [
    beat({
      id: 'guess',
      at: finished ?? firstErrorAt(ticket),
      timed: finished !== undefined,
      kind: 'fact',
      mark: icon('guess'),
      title,
      news: 'The AI agent wrote a guess',
      details: renaming(run),
      parts: [{ kind: 'guess', guess: guessOf(input, mine, note), folded: corrected(input, mine) }],
      sources: [...run.map((entry) => entry.id), ...(note === null ? [] : [note.id])],
    }),
  ];
}

const RUN_ENDS: Readonly<Record<string, string>> = {
  daily_cap: "The AI agent skipped it. The day's limit was used up.",
  project_cap: "The AI agent skipped it. This project's limit was used up.",
  cap_too_low: 'The AI agent skipped it. A run costs more than the limit.',
  off: 'The AI agent was off.',
  no_price: 'The AI agent skipped it. Its model has no price.',
  unreadable: 'The AI agent skipped it. Its settings cannot be read.',
  stopped: 'The AI agent stopped. The limit was used up.',
  failed: 'The AI agent failed.',
  too_long: 'The AI agent took too long.',
};

export function lastRunLine({ ticket, me }: Telling): Beat[] {
  const control = ticket.analysisControl;
  const run = control?.lastRun;
  if (control == null || control.running || run == null) return [];
  const guessedAt = ticket.analysis?.finishedAt;
  const said = RUN_ENDS[run.end];
  if (said === undefined || (guessedAt !== undefined && epochMs(guessedAt) >= epochMs(run.at))) return [];
  const details = me.admin === true && run.code !== null ? [run.code] : [];
  return [beat({ id: 'run', at: run.at, kind: 'fact', look: 'small', mark: icon('dot'), title: said, details })];
}

export function looseCause({ ticket }: Telling, mine: ReadonlyMap<string, PersonField>): Beat[] {
  if (isAnalysed(ticket) || mine.size > 0) return [];
  const cause = written(ticket.suspectedRootCause);
  const fix = written(ticket.suggestedFix);
  const texts: Written[] = [
    ...(cause === null ? [] : [{ label: null, text: cause, cited: true }]),
    ...(fix === null ? [] : [{ label: 'Try this', text: fix, cited: false }]),
  ];
  if (texts.length === 0) return [];
  return [
    beat({
      id: 'cause',
      at: ticket.createdAt,
      timed: false,
      kind: 'fact',
      mark: icon('dot'),
      title: 'Likely cause',
      parts: [{ kind: 'written', texts }],
    }),
  ];
}

type Writing = { who: Actor; client: boolean; fields: WrittenField[] };

function writings({ words, history, people }: Telling, mine: ReadonlyMap<string, PersonField>): Writing[] {
  const groups = new Map<string, Writing>();
  for (const [field] of WRITTEN_FIELDS) {
    const person = mine.get(field);
    if (person === undefined) continue;
    const handle = person.by ?? null;
    const client = person.via === 'mcp';
    const found = history.find((entry) => entry.actor.handle === handle && entry.field === field);
    const userId = found?.actor.userId ?? people.find((entry) => entry.handle === handle)?.id ?? null;
    const who: Actor = { kind: 'user', userId, handle };
    const key = `${words.full(who)} ${client}`;
    const group = groups.get(key) ?? { who, client, fields: [] };
    groups.set(key, { ...group, fields: [...group.fields, field] });
  }
  return [...groups.values()];
}

function writtenTitle(said: string, analysed: boolean, fields: readonly WrittenField[]): string {
  if (analysed) return `${said} corrected the guess`;
  return fields.includes('suspectedRootCause') ? `${said} wrote the likely cause` : `${said} described it`;
}

export function writtenBeats(input: Telling, mine: ReadonlyMap<string, PersonField>): Beat[] {
  const { ticket, words } = input;
  return writings(input, mine).flatMap(({ who, client, fields }) => {
    const edits = fields.flatMap((field) =>
      userEdits(input, field).filter((entry) => entry.actor.handle === who.handle && (entry.via === 'mcp') === client),
    );
    const at = edits.sort((left, right) => epochMs(left.createdAt) - epochMs(right.createdAt)).at(-1)?.createdAt;
    const said = words.inSentence(who, client);
    const removed = fields.includes('suspectedRootCause') && written(ticket.suspectedRootCause) === null;
    const texts = WRITTEN_FIELDS.flatMap(([field, label]) => {
      const text = fields.includes(field) ? written(ticket[field]) : null;
      return text === null ? [] : [{ label, text, cited: field === 'suspectedRootCause' }];
    });
    const shared = {
      at: at ?? ticket.analysis?.finishedAt ?? ticket.createdAt,
      timed: at !== undefined,
      kind: 'said' as const,
      writer: writerOf(who, client),
      mark: faceMark(words.face(who)),
      by: { userId: who.userId ?? null, client },
      sources: edits.map((entry) => entry.id),
    };
    const key = `${who.handle ?? 'somebody'}-${client}`;
    return [
      ...(removed ? [beat({ ...shared, id: `removed-${key}`, title: `${said} removed the likely cause` })] : []),
      ...(texts.length === 0
        ? []
        : [
            beat({
              ...shared,
              id: `written-${key}`,
              title: writtenTitle(said, isAnalysed(ticket), fields),
              parts: [{ kind: 'written' as const, texts }],
            }),
          ]),
    ];
  });
}
