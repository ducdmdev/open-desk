import type { IgnoreField, IgnorePreview, IgnoreRule, IgnoreRuleRequest, IgnoreSuggestion } from '@web/api.ts';
import { busy, failed, inTurn, settle } from '@web/bar.ts';
import { Blanks } from '@web/components/blanks.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  EMPTY_IGNORE_DRAFT,
  FULL_SENTENCE,
  IGNORE_PARTS,
  type IgnoreDraft,
  ignoreRefusal,
  numbersAsStars,
  PART_ORDER,
  patternProblem,
  previewAnswer,
  reasonProblem,
  type Staying,
  staying,
  suggestedDraft,
  typingProblem,
  withField,
} from '@web/ignore-rules-model.ts';
import { glue, number } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { leftUnsaved, notSaved } from '@web/settings-save-model.ts';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { Textarea } from '@web/ui/textarea.tsx';
import { SAID, Word } from '@web/ui/word.tsx';
import { focusingNear } from '@web/use-page-focus.ts';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { useStillHere, useStillShown } from '@web/use-still-here.ts';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';

const COUNT_AFTER_MS = 400;

type Counted =
  | { status: 'ready'; preview: IgnorePreview; wrappable: boolean }
  | { status: 'refused'; why: string }
  | { status: 'failed' };

function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), COUNT_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [value]);
  return settled;
}

function useCount(projectKey: string, field: IgnoreField, pattern: string, attempt: number): Counted | null {
  const { api } = useSession();
  const [returns, setReturns] = useState(0);
  const asked = JSON.stringify([field, pattern, attempt, returns]);
  const [counted, setCounted] = useState<{ asked: string; value: Counted } | null>(null);
  useEffect(() => {
    if (pattern === '' || typingProblem(pattern) !== null) return undefined;
    let current = true;
    const answer = async (): Promise<Counted> => {
      const result = await api.previewIgnoreRule(projectKey, { field, pattern });
      if (!result.ok) {
        const why = ignoreRefusal(result.error).pattern;
        return why === null ? { status: 'failed' } : { status: 'refused', why };
      }
      const { errors, total } = result.data;
      if (errors > 0 || total === 0 || pattern.includes('*')) {
        return { status: 'ready', preview: result.data, wrappable: false };
      }
      const around = await api.previewIgnoreRule(projectKey, { field, pattern: `*${pattern}*` });
      return { status: 'ready', preview: result.data, wrappable: around.ok && around.data.errors > 0 };
    };
    void answer().then((value) => {
      if (current) setCounted({ asked, value });
    });
    return () => {
      current = false;
    };
  }, [api, projectKey, field, pattern, asked]);
  const shown = counted?.asked === asked ? counted.value : null;
  useSessionBack(() => {
    if (shown?.status === 'failed') setReturns((current) => current + 1);
  });
  return shown;
}

function Answer({ counted, onWrap }: { counted: Extract<Counted, { status: 'ready' }>; onWrap: () => void }) {
  const answer = previewAnswer(counted.preview);
  return (
    <>
      <p className={answer.warn ? 'font-bold text-warning-ink' : 'font-bold'}>
        {answer.sentence}
        {counted.wrappable ? (
          <>
            {' '}
            <Button type="button" variant="text" onClick={onWrap}>
              Put * around it
            </Button>
          </>
        ) : null}
      </p>
      {answer.window === null ? null : <p className="text-sm text-ink-quiet">{answer.window}</p>}
      {answer.rows.length === 0 ? null : (
        <ul className="grid gap-1" aria-label="Tickets it would reach">
          {answer.rows.map((row) => (
            <li key={row.key} className="grid grid-cols-[minmax(0,1fr)_max-content] items-baseline gap-2.5">
              <Link
                to={`/tickets/${row.key}`}
                target="_blank"
                rel="noreferrer"
                className={`min-w-0 wrap-anywhere ${SAID}`}
              >
                {glue(row.headline)}
              </Link>
              <span className="text-sm text-ink-quiet tabular-nums">
                {number(row.errors)} in {row.key}
              </span>
            </li>
          ))}
        </ul>
      )}
      {answer.more === null ? null : <p className="text-sm text-ink-quiet">{answer.more}</p>}
    </>
  );
}

function earlyProblem(typed: string, full: boolean): string | null {
  if (typed === '') return null;
  return full ? FULL_SENTENCE : typingProblem(typed);
}

type Ready = Extract<Counted, { status: 'ready' }>;

const patternOf = (from: Element) => from.closest('form')?.querySelector('textarea');

function Count({
  ready,
  failed,
  pending,
  onWrap,
  onAgain,
}: {
  ready: Ready | null;
  failed: boolean;
  pending: boolean;
  onWrap: () => void;
  onAgain: () => void;
}) {
  if (ready !== null) return <Answer counted={ready} onWrap={onWrap} />;
  if (failed) {
    return (
      <p>
        The desk could not count it.{' '}
        <Button type="button" variant="text" onClick={focusingNear(patternOf, onAgain)}>
          Try again
        </Button>
      </p>
    );
  }
  return pending ? <p className="text-ink-quiet">Counting</p> : null;
}

export type Start = { ticket: string; values: IgnoreSuggestion['values'] | null; unread: boolean };

function unfilled({ ticket, unread }: Start): string {
  return unread ? `The desk could not read ${ticket}.` : `${ticket} has no error to start from.`;
}

type Problems = { pattern: string | null; reason: string | null };

const NO_PROBLEMS: Problems = { pattern: null, reason: null };

function patternLine(part: string, mistake: string | null, numbers: ReactNode): { hint: ReactNode; error: ReactNode } {
  if (mistake === null) {
    return {
      hint: (
        <>
          * stands for any text. The whole {part} must match.{numbers}
        </>
      ),
      error: null,
    };
  }
  return {
    hint: undefined,
    error: (
      <>
        {mistake}
        {numbers}
      </>
    ),
  };
}

export function IgnoreRuleForm({
  projectKey,
  start,
  full,
  opened,
  onCreated,
  onCancel,
}: {
  projectKey: string;
  start: Start | null;
  full: boolean;
  opened: boolean;
  onCreated: (rule: IgnoreRule, stays: Staying | null, stayed: boolean) => void;
  onCancel: () => void;
}) {
  const { api } = useSession();
  const stillHere = useStillHere();
  const stillShown = useStillShown();
  const values = start?.values ?? null;
  const [first] = useState(() => (values === null ? EMPTY_IGNORE_DRAFT : suggestedDraft(values)));
  const [draft, setDraft] = useState(first);
  const [problems, setProblems] = useState(NO_PROBLEMS);
  const [refusals, setRefusals] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const release = useUnsaved(
    draft.field !== first.field || draft.pattern !== first.pattern || draft.reason !== first.reason,
  );
  const ref = useRefusedFocus<HTMLFormElement>(refusals === 0 ? null : refusals);
  const patternField = useRef<HTMLTextAreaElement>(null);
  const typed = draft.pattern.trim();
  const settled = useSettled(typed);
  const counted = useCount(projectKey, draft.field, settled, attempt);
  const quiet = settled === typed;
  const early = earlyProblem(typed, full);
  const refused = early ?? (quiet && counted?.status === 'refused' ? counted.why : null);
  const ready = quiet && refused === null && counted?.status === 'ready' ? counted : null;

  const change = (patch: Partial<IgnoreDraft>) => {
    setDraft((now) => ({ ...now, ...patch }));
    setProblems((now) => ({
      pattern: patch.pattern === undefined ? now.pattern : null,
      reason: patch.reason === undefined ? now.reason : null,
    }));
  };

  const refuse = (found: Problems) => {
    setProblems(found);
    setRefusals((count) => count + 1);
  };

  const send = async (rule: IgnoreRuleRequest, counted: Ready, here: () => boolean, shown: () => boolean) => {
    const result = await api.createIgnoreRule(projectKey, rule);
    sending.current = false;
    setSaving(false);
    if (result.ok) {
      const stayed = here();
      if (stayed) release();
      onCreated(result.data, staying(values === null ? null : (start?.ticket ?? null), counted.preview), stayed);
      return;
    }
    settle();
    if (result.error.kind === 'unauthorized') return;
    const refusal = ignoreRefusal(result.error);
    const atFields = [refusal.pattern, refusal.reason].filter((part) => part !== null);
    if (atFields.length > 0) {
      if (shown()) refuse(refusal);
      else failed(leftUnsaved('Ignore rules', ['Rule'], atFields.join(' ')));
    } else if (refusal.problem !== null) failed(notSaved(refusal.problem));
  };

  const create = () => {
    if (sending.current) return;
    const found = {
      pattern: patternProblem(draft.field, draft.pattern) ?? (full ? FULL_SENTENCE : null),
      reason: reasonProblem(draft.reason),
    };
    if (found.pattern !== null || found.reason !== null) {
      refuse(found);
      return;
    }
    if (ready === null) return;
    const here = stillHere();
    const shown = stillShown();
    sending.current = true;
    inTurn(() => {
      busy('Saving');
      setSaving(true);
      void send({ field: draft.field, pattern: typed, reason: draft.reason.trim() }, ready, here, shown);
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    create();
  };

  const write = (pattern: string) => {
    change({ pattern });
    patternField.current?.focus();
  };

  const digits = draft.field === 'message' && /\d/.test(draft.pattern);
  const part = IGNORE_PARTS[draft.field].name;
  const numbers = digits ? (
    <>
      {' '}
      <Button type="button" variant="text" onClick={() => write(numbersAsStars(draft.pattern))}>
        Put * for numbers
      </Button>
    </>
  ) : null;
  const { hint, error } = patternLine(part, problems.pattern ?? (quiet ? refused : null), numbers);
  return (
    <Blanks
      ref={ref}
      onSubmit={submit}
      aria-label="Add ignore rule"
      className="[&_input]:max-w-none"
      data-testid="ignore-rule-form"
    >
      {start === null ? null : (
        <p className="text-ink-quiet" data-testid="ignore-suggestion">
          {values === null ? (
            unfilled(start)
          ) : (
            <>
              Filled in from{' '}
              <Link to={`/tickets/${start.ticket}`} className={SAID}>
                {start.ticket}
              </Link>
              .
            </>
          )}
        </p>
      )}
      <p className="text-xl font-semibold">
        Drop errors whose{' '}
        <Word
          what="the part that is compared"
          items={PART_ORDER.map((field) => (
            <DropdownMenuItem
              key={field}
              hint={IGNORE_PARTS[field].hint}
              checked={field === draft.field}
              onSelect={() => change(withField(draft, field, values))}
            >
              {IGNORE_PARTS[field].name}
            </DropdownMenuItem>
          ))}
        >
          {part}
        </Word>{' '}
        looks like
      </p>
      <Field label="Pattern" hideLabel error={error} hint={hint}>
        {(control) => (
          <Textarea
            {...control}
            ref={patternField}
            rows={1}
            value={draft.pattern}
            placeholder="*connection reset by peer*"
            autoComplete="off"
            spellCheck={false}
            autoFocus={opened && start === null}
            readOnly={saving}
            data-testid="ignore-rule-pattern-input"
            className="min-h-control bg-surface-page py-2.25 font-mono text-sm wrap-anywhere"
            onChange={(event) => change({ pattern: event.target.value.replace(/\s*\n\s*/g, ' ') })}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              create();
            }}
          />
        )}
      </Field>
      <p className="text-xl font-semibold">because</p>
      <Field
        label="Reason"
        hideLabel
        hint={problems.reason === null ? 'Needed. The next person reads it.' : undefined}
        error={problems.reason}
      >
        {(control) => (
          <Input
            {...control}
            value={draft.reason}
            autoFocus={values !== null}
            placeholder="Why does nobody need a ticket for this?"
            autoComplete="off"
            readOnly={saving}
            data-testid="ignore-rule-reason"
            onChange={(event) => change({ reason: event.target.value })}
          />
        )}
      </Field>
      <output className="grid max-w-165 gap-1.5" data-testid="ignore-rule-preview">
        <Count
          ready={ready}
          failed={quiet && counted?.status === 'failed'}
          pending={typed !== '' && refused === null}
          onWrap={() => write(`*${typed}*`)}
          onAgain={() => setAttempt(attempt + 1)}
        />
      </output>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-4.5 gap-y-2">
        {typed === '' ? null : (
          <Button type="submit" disabled={ready === null} loading={saving} data-testid="ignore-rule-submit">
            Add rule
          </Button>
        )}
        <Button
          type="button"
          variant="text"
          onClick={() => {
            release();
            onCancel();
          }}
        >
          Cancel
        </Button>
      </div>
    </Blanks>
  );
}
