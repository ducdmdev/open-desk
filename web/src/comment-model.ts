import type { ApiError, TicketComment } from '@web/api.ts';
import { firstName } from '@web/say.ts';
import { saysSignedOut } from '@web/signed-out.ts';

const REFUSALS_THAT_RELOAD = new Set(['comment_has_reply', 'comment_not_found', 'not_comment_author']);

function isByUser(comment: Pick<TicketComment, 'author'>, userId: string): boolean {
  return comment.author.kind === 'user' && comment.author.userId === userId;
}

export function canEditComment(
  comments: readonly Pick<TicketComment, 'id' | 'author' | 'kind' | 'via'>[],
  commentId: string,
  meUserId: string,
): boolean {
  const comment = comments.at(-1);
  if (comment === undefined || comment.id !== commentId || comment.kind === 'question') return false;
  return comment.via !== 'mcp' && isByUser(comment, meUserId);
}

type Answering = Pick<TicketComment, 'id' | 'author' | 'via'>;

function whoWrote(comment: Answering, meUserId: string, nameOf: (userId: string) => string | null): string {
  const { kind, userId, handle } = comment.author;
  if (kind === 'agent') return 'The AI agent has answered';
  if (kind === 'system') return 'The desk has answered';
  const client = comment.via === 'mcp';
  if (isByUser(comment, meUserId)) return client ? 'Your AI has answered' : 'You have written another one';
  const name = firstName((userId == null ? null : nameOf(userId)) ?? handle ?? 'Somebody');
  return client ? `${name}'s AI has answered` : `${name} has answered`;
}

export const SOMEBODY_ANSWERED = 'Somebody has answered, so your comment stays.';

export function overtakenSentence(
  comments: readonly Answering[],
  commentId: string,
  meUserId: string,
  nameOf: (userId: string) => string | null,
): string | null {
  const at = comments.findIndex((comment) => comment.id === commentId);
  if (at === -1) return null;
  const newer = comments.slice(at + 1).reverse();
  const answer = newer.find((comment) => !isByUser(comment, meUserId) || comment.via === 'mcp') ?? newer[0];
  return answer === undefined ? null : `${whoWrote(answer, meUserId, nameOf)}, so your comment stays.`;
}

export function commentSaid(
  comment: Pick<TicketComment, 'kind' | 'answers'>,
): 'asked' | 'answered' | 'feedback' | null {
  if (comment.kind === 'question') return 'asked';
  if (comment.answers != null) return 'answered';
  return comment.kind === 'feedback' ? 'feedback' : null;
}

export function editRefusalReloads(error: ApiError): boolean {
  return error.kind === 'request_failed' && REFUSALS_THAT_RELOAD.has(error.code);
}

export function replaceComment(comments: readonly TicketComment[], edited: TicketComment): TicketComment[] {
  return comments.map((comment) => (comment.id === edited.id ? edited : comment));
}

export type CommentEditorState = {
  phase: 'closed' | 'editing' | 'saving';
  original: string;
  draft: string;
  error: string | null;
  refused: boolean;
  held: boolean;
  replied: boolean;
};

export type CommentEditOutcome =
  | { ok: true }
  | { ok: false; message: string; final: boolean; held?: boolean; replied?: boolean };

export type HeldEdit = { original: string; draft: string; error: string | null };

export type HeldEdits = {
  read: (commentId: string) => HeldEdit | null;
  write: (commentId: string, edit: HeldEdit | null) => void;
};

type CommentEditor = {
  open(body: string): void;
  type(draft: string): void;
  cancel(): void;
  submit(): Promise<void>;
  sendAsNew(): Promise<void>;
  forgive(): void;
  state(): CommentEditorState;
};

type CommentEditorOptions = {
  save: (body: string) => Promise<CommentEditOutcome>;
  send: (body: string) => Promise<CommentEditOutcome>;
  restored?: HeldEdit | null;
  onChange: (state: CommentEditorState) => void;
};

const CLOSED_COMMENT_EDITOR: CommentEditorState = {
  phase: 'closed',
  original: '',
  draft: '',
  error: null,
  refused: false,
  held: false,
  replied: false,
};

export type CommentEditors = {
  editor(commentId: string): CommentEditor;
  overtaken(commentId: string): string | null;
  forgive(): void;
  present(here: boolean): void;
  changed(): boolean;
  subscribe(listener: () => void): () => void;
};

type CommentEditorsOptions = {
  save: (commentId: string, body: string) => Promise<CommentEditOutcome>;
  send: (body: string) => Promise<CommentEditOutcome>;
  overtaken: (commentId: string) => string | null;
  held: HeldEdits;
};

export function createCommentEditors(options: CommentEditorsOptions): CommentEditors {
  const editors = new Map<string, CommentEditor>();
  const listeners = new Set<() => void>();

  let here = true;

  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };

  const keep = (commentId: string, { phase, held, original, draft, error }: CommentEditorState): void => {
    const unsent = phase !== 'closed' && (held || draft.trim() !== original);
    if (here) options.held.write(commentId, unsent ? { original, draft, error } : null);
    else if (phase === 'closed' && options.held.read(commentId)?.draft === draft) options.held.write(commentId, null);
  };

  return {
    editor(commentId) {
      const existing = editors.get(commentId);
      if (existing !== undefined) return existing;
      const created = createCommentEditor({
        save: (body) => options.save(commentId, body),
        send: options.send,
        restored: options.held.read(commentId),
        onChange: (state) => {
          keep(commentId, state);
          notify();
        },
      });
      editors.set(commentId, created);
      return created;
    },
    overtaken: (commentId) => options.overtaken(commentId),
    forgive() {
      for (const editor of editors.values()) editor.forgive();
    },
    present(shown) {
      here = shown;
    },
    changed: () =>
      [...editors.values()].some((editor) => {
        const { phase, draft, original } = editor.state();
        return phase !== 'closed' && draft.trim() !== original;
      }),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function createCommentEditor(options: CommentEditorOptions): CommentEditor {
  let current: CommentEditorState =
    options.restored == null
      ? CLOSED_COMMENT_EDITOR
      : { ...CLOSED_COMMENT_EDITOR, ...options.restored, phase: 'editing', held: options.restored.error !== null };

  const publish = (next: CommentEditorState): void => {
    current = next;
    options.onChange(next);
  };

  const close = (): void => publish({ ...current, phase: 'closed', error: null, held: false });

  const attempt = async (body: string, run: (body: string) => Promise<CommentEditOutcome>): Promise<void> => {
    publish({ ...current, phase: 'saving', error: null });
    const outcome = await run(body);
    if (outcome.ok) return close();
    publish({
      ...current,
      phase: 'editing',
      error: outcome.replied === true ? null : outcome.message,
      refused: current.refused || outcome.final,
      held: current.held || outcome.held === true,
      replied: current.replied || outcome.replied === true,
    });
  };

  return {
    open(body) {
      if (current.phase !== 'closed' || current.refused) return;
      publish({ ...CLOSED_COMMENT_EDITOR, phase: 'editing', original: body, draft: body });
    },
    type(draft) {
      if (current.phase !== 'editing') return;
      publish({ ...current, draft });
    },
    cancel() {
      if (current.phase !== 'editing') return;
      close();
    },
    async submit() {
      if (current.phase !== 'editing' || current.refused) return;
      const body = current.draft.trim();
      if (body === '' || body === current.original) return close();
      await attempt(body, options.save);
    },
    async sendAsNew() {
      const body = current.draft.trim();
      if (current.phase !== 'editing' || body === '') return;
      await attempt(body, options.send);
    },
    forgive() {
      if (saysSignedOut(current.error)) publish({ ...current, error: null });
    },
    state: () => current,
  };
}
