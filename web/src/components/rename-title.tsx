import { stillTrue } from '@web/signed-out.ts';
import { Button } from '@web/ui/button.tsx';
import { useAutoHeight } from '@web/ui/use-auto-height.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { CircleAlert } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

const TITLE_LIMIT = 200;

export type Renamed = { ok: true } | { ok: false; message: string | null; why: string | null };

const DEED = 'pointer-coarse:min-h-target max-tablet:min-h-target';

function problemOf(title: string): string | null {
  if (title === '') return 'It needs a title.';
  return title.length > TITLE_LIMIT ? `At most ${TITLE_LIMIT} characters.` : null;
}

export function RenameTitle({
  start,
  opened,
  current,
  restored,
  renamedBy,
  onSave,
  onClose,
  onTyped,
  onDraft,
}: {
  start: string;
  opened: string;
  current: string;
  restored: string | undefined;
  renamedBy: string;
  onSave: (title: string) => Promise<Renamed>;
  onClose: () => void;
  onTyped: (changed: boolean) => void;
  onDraft: (draft: string) => void;
}) {
  const [draft, setDraft] = useState(restored ?? start);
  const [comesBack] = useState(restored !== undefined);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const { attach, grow } = useAutoHeight(field);
  const errorId = useId();
  const theirsId = useId();
  const theirs = current !== opened && current !== draft.trim() ? current : null;
  useSessionBack(() => setProblem(stillTrue));

  useEffect(() => {
    if (comesBack) return;
    field.current?.focus();
    field.current?.select();
  }, [comesBack]);

  const changed = draft.trim() !== start;
  useEffect(() => {
    onTyped(changed);
    return () => onTyped(false);
  }, [changed, onTyped]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const title = draft.trim();
    if (title === start) return onClose();
    const found = problemOf(title);
    setProblem(found);
    if (found !== null) return;
    setSaving(true);
    const answer = await onSave(title);
    setSaving(false);
    if (answer.ok) return onClose();
    setProblem(answer.message);
  };

  const described = [theirs === null ? null : theirsId, problem === null ? null : errorId].filter(Boolean).join(' ');
  return (
    <form
      onSubmit={(event) => void save(event)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onClose();
      }}
      data-testid="rename"
    >
      <h1 className="sr-only">{start}</h1>
      <textarea
        ref={attach}
        value={draft}
        rows={2}
        aria-label="Title"
        aria-invalid={problem === null ? undefined : true}
        aria-describedby={described || undefined}
        readOnly={saving}
        onInput={grow}
        onChange={(event) => {
          const typed = event.target.value.replace(/\n/g, ' ');
          setDraft(typed);
          setProblem(null);
          onDraft(typed);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }}
        className="block w-full resize-none border-0 border-b-[2.5px] border-deep-word bg-transparent pb-2 text-say-ticket font-semibold text-deep-on focus-visible:border-deep-on focus-visible:outline-none"
        data-testid="title-input"
      />
      {theirs === null ? null : (
        <output id={theirsId} className="mt-2.5 block text-md text-deep-quiet" data-testid="renamed-meanwhile">
          {renamedBy} renamed it to “{theirs}”.
        </output>
      )}
      {problem === null ? null : (
        <p id={errorId} role="alert" className="mt-2.5 flex items-start gap-1.5 text-md font-medium text-deep-on">
          <CircleAlert className="mt-1 size-4 shrink-0 text-deep-danger" aria-hidden />
          <span>{problem}</span>
        </p>
      )}
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        <Button type="submit" variant="deep" className={DEED} disabled={saving} data-testid="save-title">
          {theirs === null ? 'Save' : 'Save mine'}
        </Button>
        <Button type="button" variant="deep-outline" className={DEED} onClick={onClose}>
          {theirs === null ? 'Cancel' : 'Keep theirs'}
        </Button>
      </div>
    </form>
  );
}
