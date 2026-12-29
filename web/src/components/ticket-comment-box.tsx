import { browserDrafts } from '@web/browser-drafts.ts';
import { sendsNow } from '@web/components/story-speech.tsx';
import { closeDraft, isClosed, keepDraft, openDraft, readDraft } from '@web/draft-store.ts';
import { answerLabel, askedOf, firstWords } from '@web/question-model.ts';
import type { WriteRefusal } from '@web/refusal-model.ts';
import { type SentComment, useRefusedDrafts } from '@web/refused-drafts.ts';
import { number } from '@web/say.ts';
import { stillTrue } from '@web/signed-out.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Face } from '@web/ui/face.tsx';
import { Textarea } from '@web/ui/textarea.tsx';
import { Word } from '@web/ui/word.tsx';
import type { Answering } from '@web/use-answering.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { CircleAlert, Paperclip } from 'lucide-react';
import { type FormEvent, type ReactNode, type Ref, type RefObject, useEffect, useId, useRef, useState } from 'react';

export const MAX_COMMENT = 20_000;

export function draftAfter(now: string, sent: string): string {
  if (now === sent) return '';
  return now.startsWith(sent) ? now.slice(sent.length).trimStart() : now;
}

export type BoxFiles = { accept: string; add: (files: File[]) => void; hint: string | null };

function useRoomForTheBar(foot: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const node = foot.current;
    if (node === null) return;
    const root = document.documentElement;
    const watch = new ResizeObserver(() => root.style.setProperty('--foot-height', `${node.offsetHeight}px`));
    watch.observe(node);
    return () => {
      watch.disconnect();
      root.style.removeProperty('--foot-height');
    };
  }, [foot]);
}

function useRestoredAim(written: boolean, begin: () => void): void {
  const restored = useRef(written);
  const start = useRef(begin);
  useEffect(() => {
    if (restored.current) start.current();
  }, []);
}

function useLateAnswer(flight: SentComment | null, take: (sent: string, refusal: WriteRefusal | null) => void): void {
  const latest = useRef(take);
  latest.current = take;
  useEffect(() => {
    if (flight === null) return;
    let shown = true;
    void flight.landed.then((refusal) => {
      if (shown) latest.current(flight.sent, refusal);
    });
    return () => {
      shown = false;
    };
  }, [flight]);
}

function WhichQuestion({ answering, meId }: { answering: Answering; meId: string }) {
  const { target, choices, choose } = answering;
  if (target === null || choices.every((question) => question.id === target.id)) return null;
  return (
    <p
      className="flex w-full flex-wrap items-center gap-x-1.5 bg-surface-page text-sm text-ink-quiet"
      data-testid="answer-which"
    >
      Answer to
      <Word
        what="the question"
        items={choices.map((question) => (
          <DropdownMenuItem
            key={question.id}
            checked={question.id === target.id}
            hint={askedOf(question, meId)}
            onSelect={() => choose(question.id)}
          >
            {firstWords(question.text)}
          </DropdownMenuItem>
        ))}
      >
        {`“${firstWords(target.text)}”`}
      </Word>
    </p>
  );
}

export function CommentBox({
  draftName,
  me,
  meId,
  files,
  pill,
  answering,
  inputRef,
  onSend,
  onLanded,
  onTyped,
}: {
  draftName: string;
  me: string;
  meId: string;
  files: BoxFiles | null;
  pill: ReactNode;
  answering: Answering;
  inputRef: Ref<HTMLTextAreaElement>;
  onSend: (body: string, answers: string | null) => Promise<WriteRefusal | null>;
  onLanded: () => void;
  onTyped: (held: boolean) => void;
}) {
  const [storage] = useState(browserDrafts);
  const refused = useRefusedDrafts();
  const [draft, setDraft] = useState(() => refused.comment(draftName)?.text ?? readDraft(storage, draftName));
  const [flight] = useState(() => refused.sending(draftName));
  const [sending, setSending] = useState(flight !== null);
  const [problem, setProblem] = useState<string | null>(() => refused.comment(draftName)?.problem ?? null);
  const picker = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const errorId = useId();
  useRoomForTheBar(form);
  useSessionBack(() => setProblem(stillTrue));

  const written = draft.trim() !== '';
  useEffect(() => {
    onTyped(written);
    return () => onTyped(false);
  }, [written, onTyped]);
  useRestoredAim(written, answering.begin);

  const { target } = answering;
  const answers = target?.id ?? null;
  const label = target === null ? 'Write a comment' : answerLabel(target, meId);

  const change = (text: string) => {
    setDraft(text);
    setProblem(null);
    const inMemory = refused.comment(draftName) !== null || isClosed(storage, draftName);
    if (inMemory) refused.keepComment(draftName, text.trim() === '' ? null : { text, problem: null });
    if (!inMemory || text.trim() === '') keepDraft(storage, draftName, text);
    if (text.trim() === '') answering.release();
    else answering.begin();
  };

  const kept = () => refused.comment(draftName)?.text ?? readDraft(storage, draftName);

  const landed = (sent: string, refusal: WriteRefusal | null) => {
    setSending(false);
    setProblem(refusal?.message ?? null);
    if (refusal !== null) return;
    setDraft((now) => draftAfter(now, sent));
    answering.release();
  };

  useLateAnswer(flight, (sent, refusal) => {
    landed(sent, refusal);
    onLanded();
  });

  const send = async (to: string | null) => {
    const sent = draft;
    const body = sent.trim();
    if (body === '' || sending) return;
    if (body.length > MAX_COMMENT) return setProblem(`At most ${number(MAX_COMMENT)} characters.`);
    setSending(true);
    const landing = onSend(body, to);
    refused.keepSending(draftName, { sent, landed: landing });
    const refusal = await landing;
    refused.keepSending(draftName, null);
    if (refusal === null) {
      const rest = draftAfter(kept(), sent);
      refused.keepComment(draftName, null);
      openDraft(storage, draftName);
      keepDraft(storage, draftName, rest);
    } else if (refusal.refused) {
      refused.keepComment(draftName, { text: kept() || sent, problem: refusal.message });
      closeDraft(storage, draftName);
    }
    landed(sent, refusal);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send(answers);
  };

  return (
    <form
      ref={form}
      onSubmit={submit}
      data-comment-box
      data-testid="comment-box"
      className="sticky bottom-0 z-sticky -mx-4.5 mt-auto flex flex-wrap items-end gap-x-2.5 gap-y-2 bg-[linear-gradient(transparent,var(--surface-page)_1rem)] px-4.5 pt-3.5 pb-5 max-tablet:-mx-3.5 max-tablet:gap-x-1.5 max-tablet:px-3.5 max-tablet:pt-2.5 max-tablet:pb-3.5"
    >
      {pill}
      <WhichQuestion answering={answering} meId={meId} />
      <Face name={me} kind="you" size={34} className="mb-1.25 max-tablet:hidden" />
      <div className={cn('min-w-0 flex-1', target !== null && 'max-tablet:basis-full')}>
        <Textarea
          ref={inputRef}
          value={draft}
          rows={written ? 3 : 1}
          aria-label={label}
          aria-invalid={problem === null ? undefined : true}
          aria-describedby={problem === null ? undefined : errorId}
          placeholder={label}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => {
            if (!sendsNow(event)) return;
            event.preventDefault();
            void send(answers);
          }}
          className="block max-h-[40dvh] min-h-11 rounded-sheet px-4.25 py-2.5"
          data-testid="comment-input"
        />
      </div>
      {files === null ? null : (
        <>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            accept={files.accept}
            onChange={(event) => {
              files.add(Array.from(event.target.files ?? []));
              event.target.value = '';
            }}
            data-testid="attachment-file"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn('size-11 text-ink-quiet', target !== null && 'max-tablet:mr-auto')}
            aria-label="Attach files"
            title={files.hint ?? 'Attach files'}
            onClick={() => picker.current?.click()}
            data-testid="attach-files"
          >
            <Paperclip className="size-4.5" aria-hidden />
          </Button>
        </>
      )}
      {target === null ? null : (
        <Button
          type="button"
          variant="outline"
          className={cn('h-11 px-5', files === null && 'max-tablet:ml-auto')}
          disabled={!written || sending}
          onClick={() => void send(null)}
          data-testid="comment-only"
        >
          Comment
        </Button>
      )}
      <Button
        type="submit"
        className="h-11 px-5"
        disabled={!written || sending}
        title="⌘ or Ctrl with Enter"
        data-testid="comment-submit"
      >
        {target === null ? 'Send' : 'Answer'}
      </Button>
      {answering.note === null ? null : (
        <output className="w-full bg-surface-page text-sm font-medium text-warning-ink" data-testid="answered-note">
          {answering.note}
        </output>
      )}
      {problem === null ? null : (
        <p
          id={errorId}
          role="alert"
          className="flex w-full items-start gap-1.5 text-sm font-medium text-danger-ink"
          data-testid="comment-error"
        >
          <CircleAlert className="mt-0.75 size-3.5 shrink-0" aria-hidden />
          <span>{problem}</span>
        </p>
      )}
    </form>
  );
}
