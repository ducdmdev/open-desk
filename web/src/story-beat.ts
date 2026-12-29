import type {
  Attachment,
  HistoryEntry,
  TicketComment,
  TicketDetail,
  TicketLifecycle,
  TicketTemplate,
  Workflow,
} from '@web/api.ts';
import type { NamedEnvironment } from '@web/environment-names.ts';
import { epochMs } from '@web/format.ts';
import { firstName } from '@web/say.ts';
import type { PullLine } from '@web/story-pulls.ts';
import type { StoryChart } from '@web/story-rate.ts';
import type { StackFrame } from '@web/ticket-model.ts';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;

export type StoryPerson = { id: string; handle: string; name: string };

export type StoryFace = { name: string; kind: 'you' | 'person' | 'desk'; mark?: string };

export type BeatIcon = 'error' | 'rate' | 'guess' | 'pull' | 'fix' | 'live' | 'gone' | 'dot';

export type BeatMark = { kind: 'icon'; icon: BeatIcon } | { kind: 'face'; face: StoryFace };

export type Quote = {
  exception: string | null;
  message: string | null;
  where: string[];
  frames: StackFrame[];
  traceId: string | null;
};

export type Told = { id: string; label: string; text: string; shape: 'text' | 'steps' | 'bullets' };

export type Guess = {
  cause: string | null;
  fix: string | null;
  parts: [string, string][];
  why: string | null;
  model: string | null;
  finishedAt: string | null;
  note: string | null;
};

export type Written = { label: string | null; text: string; cited: boolean };

export type AskedAbove = { beat: string; words: string };

export type BeatPart =
  | { kind: 'quote'; quote: Quote }
  | { kind: 'chart'; chart: StoryChart }
  | { kind: 'told'; sections: Told[]; seen: string | null; pending: boolean; knownAs: string | null }
  | { kind: 'guess'; guess: Guess; folded: boolean }
  | { kind: 'written'; texts: Written[] }
  | { kind: 'speech'; comment: TicketComment; editable: boolean; question: AskedAbove | null }
  | { kind: 'file'; file: Attachment }
  | { kind: 'pull'; pull: PullLine }
  | { kind: 'aside'; pulls: PullLine[] };

export type BeatAuthor = { userId: string | null; client: boolean };

export type Beat = {
  id: string;
  at: string;
  timed: boolean;
  kind: 'said' | 'did' | 'fact';
  writer: 'person' | 'client' | 'desk';
  look: 'loud' | 'calm' | 'plain' | 'small';
  mark: BeatMark;
  title: string;
  link: { label: string; url: string } | null;
  edited: string | null;
  moved: { name: string; color: string | null } | null;
  details: string[];
  parts: BeatPart[];
  sources: string[];
  by: BeatAuthor | null;
  news: string;
  movable: boolean;
};

export type StoryInput = {
  ticket: TicketDetail;
  history: readonly HistoryEntry[];
  lifecycle: TicketLifecycle | null;
  places?: readonly NamedEnvironment[] | null | undefined;
  repos?: readonly string[] | null | undefined;
  files: readonly Attachment[] | null;
  filesOff?: boolean;
  template: TicketTemplate | null;
  workflow: Workflow;
  people: readonly StoryPerson[];
  projectName: (key: string) => string;
  deskName: string;
  me: { id: string; seesGithub: boolean; admin?: boolean | undefined };
  now: string;
  timeZone: string;
};

export type Actor = {
  kind: HistoryEntry['actor']['kind'];
  userId?: string | null | undefined;
  handle?: string | null | undefined;
};

export type Words = {
  full: (actor: Actor) => string;
  inSentence: (actor: Actor, client: boolean) => string;
  alone: (actor: Actor, client: boolean) => string;
  face: (actor: Actor) => StoryFace;
  nameOfId: (id: string) => string | null;
};

export type Telling = StoryInput & { words: Words; used: Set<string> };

export function wordsOf({ people, me, deskName }: StoryInput): Words {
  const byId = new Map(people.map((person) => [person.id, person.name]));
  const byHandle = new Map(people.map((person) => [person.handle, person.name]));
  const full = ({ userId, handle }: Actor): string => {
    const named = userId == null ? undefined : byId.get(userId);
    if (named !== undefined) return named;
    return handle == null ? 'Somebody' : (byHandle.get(handle) ?? handle);
  };
  const inSentence = (actor: Actor, client: boolean): string => {
    if (actor.kind === 'system') return 'The desk';
    if (actor.kind === 'agent') return 'The AI agent';
    if (actor.kind === 'github') return 'GitHub';
    const you = actor.userId === me.id;
    const first = firstName(full(actor));
    if (client) return you ? 'Your AI' : `${first}'s AI`;
    return you ? 'You' : first;
  };
  const alone = (actor: Actor, client: boolean): string =>
    actor.kind === 'user' && !client && actor.userId !== me.id ? full(actor) : inSentence(actor, client);
  const face = (actor: Actor): StoryFace => {
    if (actor.kind === 'system') return { name: deskName, kind: 'desk' };
    if (actor.kind === 'agent') return { name: 'The AI agent', kind: 'desk', mark: 'AI' };
    if (actor.kind === 'github') return { name: 'GitHub', kind: 'desk', mark: 'GH' };
    return { name: full(actor), kind: actor.userId === me.id ? 'you' : 'person' };
  };
  return { full, inSentence, alone, face, nameOfId: (id) => byId.get(id) ?? null };
}

export const icon = (name: BeatIcon): BeatMark => ({ kind: 'icon', icon: name });

export const faceMark = (face: StoryFace): BeatMark => ({ kind: 'face', face });

export function beat(fields: Partial<Beat> & Pick<Beat, 'id' | 'at' | 'kind' | 'mark' | 'title'>): Beat {
  return {
    timed: true,
    writer: 'desk',
    look: 'plain',
    link: null,
    edited: null,
    moved: null,
    details: [],
    parts: [],
    sources: [],
    by: null,
    news: fields.title,
    movable: false,
    ...fields,
  };
}

export function written(value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  return text === '' ? null : text;
}

export const isText = (value: string | null | undefined): value is string => value != null && value !== '';

export const apart = (left: string, right: string): number => Math.abs(epochMs(left) - epochMs(right));

export function writerOf(actor: Actor, client: boolean): Beat['writer'] {
  if (client) return 'client';
  return actor.kind === 'user' || actor.kind === 'github' ? 'person' : 'desk';
}

export function doneKeys(workflow: Workflow): ReadonlySet<string> {
  return new Set(workflow.statuses.filter((status) => status.category === 'done').map((status) => status.key));
}

export function statusName(workflow: Workflow, key: unknown): string {
  return workflow.statuses.find((status) => status.key === key)?.name ?? String(key);
}
