import type { ProjectDetail } from '@web/api.ts';
import { busy, done, failed, inTurn, settle, useBar } from '@web/bar.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { askedList } from '@web/components/closing-lines.tsx';
import { FOLDED, PlaceFields, VersionExample } from '@web/components/environment-fields.tsx';
import { SettingsPage } from '@web/components/settings-page.tsx';
import {
  applied,
  changedValues,
  fieldErrors,
  type Goals,
  NO_APP,
  oneSaid,
  type Place,
  type PlaceValues,
  placesOf,
  problemWith,
  readRefusal,
  readSaid,
  reasonSaid,
  savedSaid,
  stoppedName,
  stoppedToo,
  VALUE_NAMES,
  valuesOf,
  wrongs,
} from '@web/environments-model.ts';
import { useSession } from '@web/session.tsx';
import { notSaved, passing } from '@web/settings-save-model.ts';
import { Button } from '@web/ui/button.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { type ClosingQuestion, useClosingQuestion } from '@web/use-closing-question.ts';
import type { EnvironmentChanges } from '@web/use-environment-changes.ts';
import type { EnvironmentStore, Sent, Stored } from '@web/use-environments.ts';
import {
  type Refusal,
  type SaveAnswer,
  type Saved,
  type SettingsForm,
  useSettingsForm,
} from '@web/use-settings-form.ts';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';

type Props = {
  project: ProjectDetail;
  stored: Stored;
  place: Place;
  gone: boolean;
  goals: Goals;
  app: boolean;
  now: string;
  stale: readonly (string | null)[];
  store: EnvironmentStore;
  changes: EnvironmentChanges;
  question: ClosingQuestion;
  reread: () => Promise<void>;
  back: string;
};

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

function becameClosing(key: string, before: readonly Place[], next: readonly Place[]): boolean {
  const closes = (places: readonly Place[]) => places.some((place) => place.key === key && place.isClosing);
  return closes(next) && !closes(before);
}

function useEditForm({ place, stored, goals, project, store, gone }: Props, folded: () => void) {
  const repos = project.repos.map((setting) => setting.repo);
  const latest = useRef<SettingsForm<PlaceValues> | null>(null);
  const question = useClosingQuestion(() => JSON.stringify([latest.current?.values, store.latest.current.revision]));
  const isGone: SaveAnswer<PlaceValues> = { status: 'refused', errors: {}, problem: `${place.name} is gone.` };
  const savedFrom = ({ places, revision }: Stored): Saved<PlaceValues> => ({
    values: valuesOf(places.find((entry) => entry.key === place.key) ?? place),
    revision,
  });

  const check = (values: PlaceValues): Refusal<PlaceValues> | null => {
    const places = store.latest.current.places;
    const base = places.find((entry) => entry.key === place.key) ?? place;
    const next = applied(places, place.key, values, changedValues(valuesOf(base), values));
    const found = wrongs(next, repos, goals);
    const errors = fieldErrors(found, place.key);
    if (Object.keys(errors).length > 0) {
      if (FOLDED.some((field) => errors[field] !== undefined)) folded();
      return { errors, problem: null };
    }
    const [other] = found;
    return other === undefined ? null : { errors: {}, problem: problemWith(next, place.key, other) };
  };

  const answerOf = (sent: Exclude<Sent, { status: 'closes' }>): SaveAnswer<PlaceValues> => {
    switch (sent.status) {
      case 'saved':
        return { status: 'saved', saved: savedFrom(sent.stored) };
      case 'stale':
        return sent.theirs.places.some((entry) => entry.key === place.key)
          ? { status: 'stale', by: sent.by, theirs: savedFrom(sent.theirs) }
          : isGone;
      case 'refused': {
        const { field, message } = sent.refusal;
        if (field === null || field === 'key') return { status: 'refused', errors: {}, problem: message };
        if (FOLDED.includes(field)) folded();
        return { status: 'refused', errors: { [field]: message }, problem: null };
      }
      case 'failed':
        return { status: 'failed', message: sent.message };
      case 'inUse':
      case 'held':
        return { status: 'held' };
      default:
        return sent satisfies never;
    }
  };

  const send = async (
    values: PlaceValues,
    changed: readonly (keyof PlaceValues)[],
    revision: number,
  ): Promise<SaveAnswer<PlaceValues>> => {
    const before = store.latest.current.places;
    const next = applied(before, place.key, values, changed);
    const since = question.now();
    const sent = await store.send(next, revision, false);
    if (sent.status === 'closes') {
      const total = sent.closing.count;
      const close = () => changeAtOnce(() => confirmed(values, changed, revision, total, since), question.offer);
      const again = () => latest.current?.save();
      question.put(sent.closing, close, { also: stoppedToo(stoppedName(before, next)), since, again });
      return { status: 'held' };
    }
    const answer = answerOf(sent);
    if (answer.status !== 'saved' || !becameClosing(place.key, before, next)) return answer;
    return { ...answer, said: savedSaid(values.name.trim(), stoppedName(before, next), 0) };
  };

  const confirmed = async (
    values: PlaceValues,
    changed: readonly (keyof PlaceValues)[],
    revision: number,
    total: number,
    since: string,
  ): Promise<ChangeAnswer> => {
    if (question.now() !== since) {
      latest.current?.save();
      return { status: 'held' };
    }
    const before = store.latest.current.places;
    const next = applied(before, place.key, values, changed);
    const sent = await store.send(next, revision, true);
    switch (sent.status) {
      case 'saved':
        form.adopt(savedFrom(sent.stored));
        return { status: 'done', said: savedSaid(values.name.trim(), stoppedName(before, next), total) };
      case 'stale': {
        if (!sent.theirs.places.some((entry) => entry.key === place.key)) {
          return { status: 'failed', message: notSaved(`${place.name} is gone.`), again: false };
        }
        const mine = async (): Promise<ChangeAnswer> => {
          flushSync(() => latest.current?.adopt(savedFrom(sent.theirs)));
          latest.current?.save();
          return { status: 'held' };
        };
        return { status: 'stale', by: sent.by, mine, theirs: () => latest.current?.discard() };
      }
      case 'refused':
        return { status: 'failed', message: notSaved(sent.refusal.message), again: false };
      case 'failed':
        return { status: 'failed', message: notSaved(sent.message), again: true };
      case 'closes':
      case 'inUse':
      case 'held':
        return { status: 'held' };
      default:
        return sent satisfies never;
    }
  };

  const form = useSettingsForm<PlaceValues>({
    page: 'Environments',
    current: { values: valuesOf(place), revision: stored.revision },
    names: VALUE_NAMES,
    changed: changedValues,
    check,
    save: gone ? async () => isGone : send,
  });
  latest.current = form;
  return { form, savedFrom, question };
}

function useReadNow(project: string, place: Place, reread: () => Promise<void>) {
  const { api } = useSession();
  const [reading, setReading] = useState(false);
  const read = () =>
    inTurn(() => {
      setReading(true);
      busy('Reading');
      void api.readEnvironment(project, place.key).then(async (result) => {
        await reread();
        setReading(false);
        if (result.ok) {
          const said = placesOf([result.data]).map(readSaid)[0];
          if (said === undefined) return settle();
          return said.ok ? done(said.text) : failed(said.text);
        }
        const { error } = result;
        if (error.kind === 'unauthorized') return settle();
        const again = { name: 'Try again', main: true, run: read };
        return failed(readRefusal(error), ...(passing(error) ? [again] : []));
      });
    });
  return { reading, read };
}

export function EditEnvironment(props: Props) {
  const { project, place, gone, goals, app, now, stale, changes, question, back, reread } = props;
  const [refusals, setRefusals] = useState(0);
  const { form, savedFrom, question: own } = useEditForm(props, () => setRefusals((count) => count + 1));
  const saving = useBar()?.tone === 'busy';
  const { reading, read } = useReadNow(project.key, place, reread);
  const { say, sub } = oneSaid(place, app, now);
  const repos = project.repos.map((setting) => setting.repo);
  const unread = place.enabled && place.lastPollError !== null && form.values.url.trim() === (place.versionUrl ?? '');
  const actions = place.enabled ? (
    app && place.versionUrl !== null ? (
      <Button type="button" variant="outline" loading={reading} disabled={saving} onClick={read}>
        {reading ? 'Reading' : 'Read now'}
      </Button>
    ) : undefined
  ) : (
    <Button
      type="button"
      variant="outline"
      disabled={saving}
      onClick={() => changes.turn(place.key, true, () => form.adopt(savedFrom(props.store.latest.current)))}
    >
      Switch on
    </Button>
  );
  return (
    <SettingsPage
      name="Environments"
      title={place.name}
      of={project.name}
      say={say}
      sub={askedList(own.asked ?? question.asked) ?? sub}
      warnings={[...stale, gone ? `${place.name} is gone.` : null]}
      warn={app ? undefined : `${NO_APP.say} No release moves a ticket.`}
      back={{ to: back, label: 'Environments' }}
      note={
        <>
          Key <code className="font-mono">{place.key}</code>
        </>
      }
      actions={actions}
      testId="settings-environments"
    >
      <form
        ref={form.ref}
        className="mt-4.5 flex flex-col gap-5.5"
        noValidate
        onSubmit={form.submit}
        data-testid="environment-form"
        aria-label={`Environment ${place.name}`}
      >
        <PlaceFields
          values={form.values}
          set={form.set}
          errors={form.errors}
          theirs={form.theirs}
          creating={false}
          projectKey={project.key}
          repos={repos}
          goals={goals}
          reveal={refusals}
          urlNote={
            unread ? (
              <span className="text-danger-ink">
                {capitalized(reasonSaid(place.lastPollError ?? '', place.lastPollMissing))}
              </span>
            ) : (
              <VersionExample field={form.values.field} />
            )
          }
        />
        <button type="submit" hidden />
        <SaveBar
          changed={form.dirty}
          saving={form.saving}
          onSave={form.save}
          onDiscard={() => {
            own.drop();
            form.discard();
          }}
        />
      </form>
    </SettingsPage>
  );
}
