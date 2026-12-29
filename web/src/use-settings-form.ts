import { busy, done, failed, inTurn, settle } from '@web/bar.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  type Changed,
  differing,
  leftUnsaved,
  notSaved,
  rebased,
  savedFirst,
  savedSentence,
  theirsSentence,
} from '@web/settings-save-model.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { type FormEvent, type RefObject, useEffect, useRef, useState } from 'react';

type Revision = number | string;

export type Saved<Values, Read extends Revision = number> = { values: Values; revision: Read };

type FieldErrors<Values> = Partial<Record<keyof Values, string>>;

export type Refusal<Values> = { errors: FieldErrors<Values>; problem: string | null };

export type SaveAnswer<Values, Read extends Revision = number> =
  | { status: 'saved'; saved: Saved<Values, Read>; said?: string | undefined }
  | { status: 'stale'; theirs: Saved<Values, Read>; by: string | null }
  | ({ status: 'refused' } & Refusal<Values>)
  | { status: 'failed'; message: string }
  | { status: 'held' };

export type Save<Values, Read extends Revision = number> = (
  values: Values,
  changed: readonly (keyof Values & string)[],
  revision: Read,
) => Promise<SaveAnswer<Values, Read>>;

type State<Values, Read extends Revision> = {
  base: Saved<Values, Read>;
  latest: Saved<Values, Read>;
  seen: Read;
  draft: Values;
  errors: FieldErrors<Values>;
  theirs: FieldErrors<Values>;
  refusals: number;
  saving: boolean;
};

export type SettingsForm<Values, Read extends Revision = number> = {
  ref: RefObject<HTMLFormElement | null>;
  values: Values;
  errors: FieldErrors<Values>;
  theirs: FieldErrors<Values>;
  dirty: boolean;
  saving: boolean;
  set: (patch: Partial<Values>) => void;
  save: () => void;
  submit: (event: FormEvent) => void;
  discard: () => void;
  adopt: (saved: Saved<Values, Read>) => void;
  release: () => void;
};

function without<Values>(map: FieldErrors<Values>, keys: readonly string[]): FieldErrors<Values> {
  const next = { ...map };
  for (const key in next) if (keys.includes(key)) delete next[key];
  return next;
}

function start<Values, Read extends Revision>(current: Saved<Values, Read>): State<Values, Read> {
  return {
    base: current,
    latest: current,
    seen: current.revision,
    draft: current.values,
    errors: {},
    theirs: {},
    refusals: 0,
    saving: false,
  };
}

export function useSettingsForm<Values extends object, Read extends Revision = number>({
  page,
  current,
  names,
  check,
  save: send,
  changed = differing,
  restorable = () => true,
  sharesRevision = false,
}: {
  page: string;
  current: Saved<Values, Read>;
  names: Record<keyof Values, string>;
  check: (values: Values) => Refusal<Values> | null;
  save: Save<Values, Read>;
  changed?: Changed<Values> | undefined;
  restorable?: ((before: Values, changed: readonly (keyof Values & string)[]) => boolean) | undefined;
  sharesRevision?: boolean | undefined;
}): SettingsForm<Values, Read> {
  const [state, setState] = useState(() => start(current));
  const sending = useRef(false);
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);
  const bar = useQuestionAbout(() => '');
  const dirty = changed(state.base.values, state.draft).length > 0;
  const release = useUnsaved(dirty);
  const ref = useRefusedFocus<HTMLFormElement>(state.refusals === 0 ? null : state.refusals);

  if (current.revision !== state.seen) {
    const elsewhere = sharesRevision && !state.saving && changed(state.base.values, current.values).length === 0;
    setState({ ...state, seen: current.revision, latest: current, base: elsewhere ? current : state.base });
  } else if (!dirty && !state.saving && state.latest.revision !== state.base.revision) {
    setState({ ...state, base: state.latest, draft: state.latest.values, theirs: {} });
  }

  const adopt = (saved: Saved<Values, Read>) =>
    setState((now) => ({
      ...now,
      base: saved,
      latest: saved,
      draft: rebased(now.base.values, now.draft, saved.values, changed).draft,
      theirs: {},
    }));

  const refuse = (refusal: Refusal<Values>, keys: readonly (keyof Values & string)[]) => {
    setState((now) => ({ ...now, errors: refusal.errors, refusals: now.refusals + 1 }));
    const atFields = Object.keys(refusal.errors).length > 0;
    if (atFields && left.current) {
      const why = Object.values(refusal.errors).join(' ');
      failed(
        leftUnsaved(
          page,
          keys.map((key) => names[key]),
          why,
        ),
      );
    } else if (!atFields && refusal.problem !== null) failed(notSaved(refusal.problem));
  };

  const deliver = async (
    values: Values,
    keys: readonly (keyof Values & string)[],
    known: Saved<Values, Read>,
    revision: Read = known.revision,
  ): Promise<SaveAnswer<Values, Read>> => {
    const answer = await send(values, keys, revision);
    if (!sharesRevision || answer.status !== 'stale' || answer.theirs.revision === revision) return answer;
    if (changed(known.values, answer.theirs.values).length > 0) return answer;
    return deliver(values, keys, known, answer.theirs.revision);
  };

  const undo =
    (before: Saved<Values, Read>, after: Saved<Values, Read>, keys: readonly (keyof Values & string)[]) =>
    async (revision: Read = after.revision): Promise<ChangeAnswer> => {
      const values = { ...after.values };
      for (const key of keys) values[key] = before.values[key];
      const answer = await deliver(values, keys, after, revision);
      switch (answer.status) {
        case 'saved':
          adopt(answer.saved);
          return { status: 'done', said: 'Undone.' };
        case 'stale':
          return {
            status: 'stale',
            by: answer.by,
            mine: () => undo(before, after, keys)(answer.theirs.revision),
            theirs: () => adopt(answer.theirs),
          };
        case 'refused': {
          const why = answer.problem ?? Object.values(answer.errors).join(' ');
          return { status: 'failed', message: notSaved(why), again: false };
        }
        case 'failed':
          return { status: 'failed', message: notSaved(answer.message), again: true };
        case 'held':
          return { status: 'held' };
        default:
          return answer satisfies never;
      }
    };

  const taken = (
    answer: Extract<SaveAnswer<Values, Read>, { status: 'stale' }>,
    base: Saved<Values, Read>,
    values: Values,
  ) => {
    const merged = rebased(base.values, values, answer.theirs.values, changed);
    const theirs: FieldErrors<Values> = {};
    for (const key of merged.conflicts) theirs[key] = theirsSentence(answer.by, answer.theirs.values[key]);
    setState((now) => ({ ...now, base: answer.theirs, latest: answer.theirs, draft: merged.draft, theirs }));
    if (changed(answer.theirs.values, merged.draft).length === 0) return done(savedFirst(answer.by));
    bar.offer(
      savedFirst(answer.by),
      { name: 'Save mine', run: () => latestSave.current() },
      { name: 'Take theirs', main: true, run: () => latestDiscard.current() },
    );
  };

  const run = async (values: Values, keys: readonly (keyof Values & string)[], base: Saved<Values, Read>) => {
    const answer = await deliver(values, keys, base);
    sending.current = false;
    setState((now) => ({ ...now, saving: false }));
    switch (answer.status) {
      case 'saved': {
        const { saved } = answer;
        setState((now) => ({ ...now, base: saved, latest: saved, draft: saved.values, errors: {}, theirs: {} }));
        const said = answer.said ?? savedSentence(keys.map((key) => names[key]));
        const takeBack = () => changeAtOnce(() => undo(base, saved, keys)());
        done(said, restorable(base.values, keys) ? takeBack : undefined);
        return;
      }
      case 'stale':
        taken(answer, base, values);
        return;
      case 'refused':
        settle();
        refuse(answer, keys);
        return;
      case 'failed':
        bar.offer(notSaved(answer.message), { name: 'Try again', main: true, run: () => latestSave.current() });
        return;
      case 'held':
        settle();
        return;
      default:
        answer satisfies never;
    }
  };

  const save = () => {
    const keys = changed(state.base.values, state.draft);
    if (sending.current || keys.length === 0) return;
    const refusal = check(state.draft);
    if (refusal !== null) return refuse(refusal, keys);
    sending.current = true;
    const { draft, base } = state;
    inTurn(() => {
      busy('Saving');
      setState((now) => ({ ...now, saving: true, errors: {} }));
      void run(draft, keys, base);
    });
  };

  const discard = () => {
    bar.drop();
    setState((now) => ({ ...now, base: now.latest, draft: now.latest.values, errors: {}, theirs: {} }));
  };

  const latestSave = useRef(save);
  latestSave.current = save;
  const latestDiscard = useRef(discard);
  latestDiscard.current = discard;

  return {
    ref,
    values: state.draft,
    errors: state.errors,
    theirs: state.theirs,
    dirty,
    saving: state.saving,
    set: (patch) =>
      setState((now) => ({
        ...now,
        draft: { ...now.draft, ...patch },
        errors: without(now.errors, Object.keys(patch)),
        theirs: without(now.theirs, Object.keys(patch)),
      })),
    save,
    submit: (event) => {
      event.preventDefault();
      save();
    },
    discard,
    adopt,
    release,
  };
}
