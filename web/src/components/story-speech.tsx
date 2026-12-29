import type { TicketComment } from '@web/api.ts';
import { type CommentEditors, SOMEBODY_ANSWERED } from '@web/comment-model.ts';
import { ClampedMarkdown } from '@web/components/markdown.tsx';
import type { AskedAbove } from '@web/story-beat.ts';
import { Button } from '@web/ui/button.tsx';
import { Textarea } from '@web/ui/textarea.tsx';
import { CornerLeftUp } from 'lucide-react';
import { type KeyboardEvent, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';

const MAX_COMMENT = 20_000;

export function sendsNow(event: KeyboardEvent): boolean {
  return event.key === 'Enter' && (event.metaKey || event.ctrlKey);
}

function AnsweredQuestion({ question, onQuestion }: { question: AskedAbove; onQuestion: (beat: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onQuestion(question.beat)}
      className="flex max-w-full cursor-pointer items-start gap-1.5 rounded-mark text-left text-sm text-ink-quiet underline-offset-4 wrap-anywhere hover:text-ink hover:underline pointer-coarse:min-h-target pointer-coarse:items-center"
      data-testid="answered-question"
    >
      <CornerLeftUp className="mt-0.75 size-3.5 shrink-0 pointer-coarse:mt-0" aria-hidden />
      <span>
        <span className="sr-only">Go to the question </span>“{question.words}”
      </span>
    </button>
  );
}

export function StorySpeech({
  comment,
  editable,
  editors,
  question,
  onQuestion,
}: {
  comment: TicketComment;
  editable: boolean;
  editors: CommentEditors;
  question: AskedAbove | null;
  onQuestion: (beat: string) => void;
}) {
  const editor = editors.editor(comment.id);
  const state = useSyncExternalStore(editors.subscribe, () => editor.state());
  const errorId = useId();
  const keptId = useId();
  const atEnd = useCallback((node: HTMLTextAreaElement | null) => {
    node?.setSelectionRange(node.value.length, node.value.length);
  }, []);
  const shown = useRef<HTMLDivElement>(null);
  const phase = useRef(state.phase);
  const [openedHere] = useState(() => state.phase === 'closed');
  useEffect(() => {
    if (phase.current !== 'closed' && state.phase === 'closed') shown.current?.focus({ preventScroll: true });
    phase.current = state.phase;
  }, [state.phase]);
  const saving = state.phase === 'saving';
  if (state.phase === 'closed') {
    return (
      <div ref={shown} tabIndex={-1} className="mt-px! max-w-[62ch] text-md" data-testid="comment">
        {question === null ? null : <AnsweredQuestion question={question} onQuestion={onQuestion} />}
        <ClampedMarkdown text={comment.body} />
        {editable && !state.refused ? (
          <Button variant="text" onClick={() => editor.open(comment.body)} data-testid="comment-edit">
            Edit
          </Button>
        ) : null}
      </div>
    );
  }
  const kept = (editable ? null : editors.overtaken(comment.id)) ?? (state.replied ? SOMEBODY_ANSWERED : null);
  const unchanged = state.draft.trim() === state.original;
  const empty = state.draft.trim() === '';
  const sendable = kept === null ? editable && !state.refused && !empty : !unchanged && !empty;
  const send = () => void (kept === null ? editor.submit() : editor.sendAsNew());
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && unchanged) {
      event.preventDefault();
      return editor.cancel();
    }
    if (!sendsNow(event) || !sendable) return;
    event.preventDefault();
    send();
  };
  const described = [kept === null ? null : keptId, state.error === null ? null : errorId].filter(Boolean).join(' ');
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      className="flex max-w-[62ch] flex-col gap-2"
      data-testid="comment"
    >
      <Textarea
        ref={atEnd}
        value={state.draft}
        onChange={(event) => editor.type(event.target.value)}
        onKeyDown={onKeyDown}
        aria-label="Change your comment"
        aria-invalid={state.error === null ? undefined : true}
        aria-describedby={described === '' ? undefined : described}
        maxLength={MAX_COMMENT}
        rows={3}
        autoFocus={openedHere}
        disabled={saving}
        data-testid="comment-edit-input"
      />
      {kept === null ? null : (
        <output id={keptId} className="text-sm font-medium text-warning-ink" data-testid="comment-edit-kept">
          {kept}
        </output>
      )}
      {state.error === null ? null : (
        <p id={errorId} role="alert" className="text-sm text-danger-ink" data-testid="comment-edit-error">
          {state.error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" size="sm" disabled={saving || !sendable} loading={saving} data-testid="comment-edit-save">
          {kept === null ? 'Save' : 'Send as a new comment'}
        </Button>
        <Button variant="text" disabled={saving} onClick={editor.cancel} data-testid="comment-edit-cancel">
          Cancel
        </Button>
      </div>
    </form>
  );
}
