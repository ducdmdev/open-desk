import type { ProjectDetail } from '@web/api.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { closingQuestion } from '@web/closing-model.ts';
import { askedList } from '@web/components/closing-lines.tsx';
import { FOLDED, PlaceFields, VersionExample } from '@web/components/environment-fields.tsx';
import { SettingsPage } from '@web/components/settings-page.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  addedSaid,
  blankPlace,
  builtPlace,
  changedValues,
  fieldErrors,
  type Goals,
  goalFor,
  inserted,
  keyFrom,
  lead,
  NO_APP,
  newSaid,
  type Place,
  type PlaceValues,
  stoppedName,
  stoppedToo,
  valuesOf,
  wrongs,
} from '@web/environments-model.ts';
import { leftUnsaved, notSaved } from '@web/settings-save-model.ts';
import { Button } from '@web/ui/button.tsx';
import { type ClosingQuestion, useClosingQuestion } from '@web/use-closing-question.ts';
import type { EnvironmentStore, Stored } from '@web/use-environments.ts';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { useStillHere, useStillShown } from '@web/use-still-here.ts';
import { type FormEvent, useRef, useState } from 'react';

type Errors = Partial<Record<keyof PlaceValues, string>>;

type Props = {
  project: ProjectDetail;
  stored: Stored;
  goals: Goals;
  app: boolean;
  stale: readonly (string | null)[];
  store: EnvironmentStore;
  question: ClosingQuestion;
  back: string;
  added: () => void;
};

export function NewEnvironment({ project, stored, goals, app, stale, store, question: listed, back, added }: Props) {
  const repos = project.repos.map((setting) => setting.repo);
  const [start] = useState(() => {
    const repo = stored.places.at(-1)?.repo || repos[0] || '';
    return { ...valuesOf(blankPlace(repo)), to: '' };
  });
  const [values, setValues] = useState(start);
  const [keyTyped, setKeyTyped] = useState(false);
  const [goalTyped, setGoalTyped] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [refusals, setRefusals] = useState(0);
  const [sending, setSending] = useState(false);
  const release = useUnsaved(changedValues(start, values).length > 0);
  const ref = useRefusedFocus<HTMLFormElement>(refusals === 0 ? null : refusals);
  const question = useClosingQuestion(() => JSON.stringify([values, store.latest.current.revision]));
  const stillHere = useStillHere();
  const stillShown = useStillShown();

  const set = (patch: Partial<PlaceValues>) => {
    if (patch.key !== undefined) setKeyTyped(true);
    if (patch.to !== undefined) setGoalTyped(true);
    const key = patch.key?.toLowerCase() ?? (patch.name === undefined || keyTyped ? undefined : keyFrom(patch.name));
    const derived = key === undefined ? {} : { key, ...(goalTyped ? {} : { to: goalFor(key, goals) }) };
    setValues((current) => ({ ...current, ...patch, ...derived }));
    const typed = Object.keys({ ...patch, ...derived });
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([field]) => !typed.includes(field))));
  };

  const own = (): Place => builtPlace(blankPlace(values.repo), values);

  const withOwn = (places: readonly Place[]) => lead(inserted(places, own()), own().key, values.to);

  const refuse = (next: Errors) => {
    setErrors(next);
    setRefusals((count) => count + 1);
  };

  const create = async (closing: number, since: string | null): Promise<ChangeAnswer> => {
    const from = store.latest.current;
    const next = withOwn(from.places);
    const asked = question.now();
    const total = since === asked ? closing : 0;
    const here = stillHere();
    const shown = stillShown();
    const lost = (why: string): ChangeAnswer => ({
      status: 'failed',
      message: leftUnsaved('Environments', ['Environment'], why),
      again: false,
    });
    const leave = () => {
      if (!here()) return;
      release();
      added();
    };
    setSending(true);
    const sent = await store.send(next, from.revision, total > 0);
    setSending(false);
    switch (sent.status) {
      case 'saved':
        leave();
        return { status: 'done', said: addedSaid(own().name, total) };
      case 'closes': {
        if (!shown()) return lost(closingQuestion(sent.closing));
        const { count } = sent.closing;
        const close = () => send(count, asked);
        const also = stoppedToo(stoppedName(from.places, next));
        question.put(sent.closing, close, { also, since: asked, again: () => send(0, null) });
        return { status: 'held' };
      }
      case 'stale':
        return { status: 'stale', by: sent.by, mine: () => latest.current(0, null), theirs: leave };
      case 'refused': {
        const { field, message } = sent.refusal;
        if (field === null) return { status: 'failed', message: notSaved(message), again: false };
        if (!shown()) return lost(message);
        refuse({ [field]: message });
        return { status: 'held' };
      }
      case 'failed':
        return { status: 'failed', message: notSaved(sent.message), again: true };
      case 'inUse':
      case 'held':
        return { status: 'held' };
      default:
        return sent satisfies never;
    }
  };

  const latest = useRef(create);
  latest.current = create;

  const send = (closing: number, since: string | null) =>
    changeAtOnce(() => latest.current(closing, since), question.offer);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    const found = fieldErrors(wrongs(withOwn(store.latest.current.places), repos, goals), own().key);
    if (Object.keys(found).length > 0) return refuse(found);
    setSending(true);
    send(0, null);
  };

  const { say, sub } = newSaid(project.name, stored.places);
  return (
    <SettingsPage
      name="Environments"
      title="Add environment"
      of={project.name}
      say={say}
      sub={askedList(question.asked ?? listed.asked) ?? sub}
      warnings={stale}
      warn={app ? undefined : `${NO_APP.say} No release moves a ticket.`}
      back={{ to: back, label: 'Environments' }}
      testId="settings-environments"
    >
      <form
        ref={ref}
        className="mt-4.5 flex flex-col gap-5.5"
        noValidate
        onSubmit={submit}
        data-testid="environment-form"
        aria-label="Add environment"
      >
        <PlaceFields
          values={values}
          set={set}
          errors={errors}
          creating
          projectKey={project.key}
          repos={repos}
          goals={goals}
          reveal={FOLDED.some((field) => errors[field] !== undefined) ? refusals : 0}
          urlNote={<VersionExample field={values.field} />}
        />
        <div className="flex flex-wrap items-center gap-x-4.5 gap-y-2">
          <Button type="submit" loading={sending} data-testid="environment-create">
            Add environment
          </Button>
          <Button type="button" variant="text" disabled={sending} onClick={added}>
            Cancel
          </Button>
        </div>
      </form>
    </SettingsPage>
  );
}
