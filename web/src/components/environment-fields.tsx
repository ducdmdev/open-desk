import { askedEvery, CLOSES, type Goals, type PlaceValues } from '@web/environments-model.ts';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { Field } from '@web/ui/field.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Input } from '@web/ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/ui/select.tsx';
import { SAID } from '@web/ui/word.tsx';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

const NOWHERE = ':nowhere';

export const FOLDED: readonly (keyof PlaceValues)[] = ['field', 'ask', 'grace'];

type Errors = Partial<Record<keyof PlaceValues, string>>;

export function VersionExample({ field }: { field: string }) {
  return (
    <>
      It answers with JSON such as <code className="font-mono">{`{"${field.trim() || 'appVersion'}": "1.4.0"}`}</code>.
      The desk sends no sign-in.
    </>
  );
}

function noteOf(said: string | undefined, hint: ReactNode): ReactNode {
  return said === undefined ? hint : <span className="text-warning-ink">{said}</span>;
}

export function RepositoryField({
  value,
  repos,
  projectKey,
  error,
  label,
  onChange,
}: {
  value: string;
  repos: readonly string[];
  projectKey: string;
  error: string | undefined;
  label: string;
  onChange: (repo: string) => void;
}) {
  const stranger = value !== '' && !repos.includes(value);
  return (
    <Field
      label={label}
      error={error}
      hint={
        repos.length === 0 ? (
          <Link to={projectSettingsPath(projectKey, 'repositories')} className={SAID}>
            Add a repository first
          </Link>
        ) : undefined
      }
    >
      {(control) => (
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger {...control} data-testid="environment-repo">
            <SelectValue placeholder="Choose one" />
          </SelectTrigger>
          <SelectContent>
            {stranger ? <SelectItem value={value}>{value}, not in this project</SelectItem> : null}
            {repos.map((repo) => (
              <SelectItem key={repo} value={repo}>
                {repo}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </Field>
  );
}

export function PlaceFields({
  values,
  set,
  errors,
  theirs = {},
  creating,
  projectKey,
  repos,
  goals,
  urlNote,
  reveal,
}: {
  values: PlaceValues;
  set: (patch: Partial<PlaceValues>) => void;
  errors: Errors;
  theirs?: Errors;
  creating: boolean;
  projectKey: string;
  repos: readonly string[];
  goals: Goals;
  urlNote: ReactNode;
  reveal: number;
}) {
  const text = (field: 'name' | 'key' | 'url' | 'field' | 'ask' | 'grace', testId: string) => ({
    value: values[field],
    autoComplete: 'off',
    'data-testid': testId,
    onChange: (event: { target: { value: string } }) => set({ [field]: event.target.value }),
  });
  const name = (
    <Field label="Name" error={errors.name} hint={noteOf(theirs.name, undefined)}>
      {(control) => <Input {...control} {...text('name', 'environment-name')} placeholder="Staging" />}
    </Field>
  );
  return (
    <>
      {creating ? (
        <div className="grid items-start gap-4 sm:grid-cols-2">
          {name}
          <Field label="Key" error={errors.key} hint="As your error sources call it. It never changes.">
            {(control) => (
              <Input {...control} {...text('key', 'environment-key')} placeholder="staging" className="font-mono" />
            )}
          </Field>
        </div>
      ) : (
        name
      )}
      <Field label="Address of its version" error={errors.url} hint={noteOf(theirs.url, urlNote)}>
        {(control) => (
          <Input
            {...control}
            {...text('url', 'environment-url')}
            placeholder="https://staging.shop.example.com/version"
          />
        )}
      </Field>
      {repos.length === 1 && repos[0] === values.repo && errors.repo === undefined ? null : (
        <RepositoryField
          value={values.repo}
          repos={repos}
          projectKey={projectKey}
          error={errors.repo}
          label="Repository it runs"
          onChange={(repo) => set({ repo })}
        />
      )}
      <Field label="When a fix runs here, tickets move to" error={errors.to} hint={noteOf(theirs.to, undefined)}>
        {(control) => (
          <Select
            value={values.to === '' ? NOWHERE : values.to}
            onValueChange={(to) => set({ to: to === NOWHERE ? '' : to })}
          >
            <SelectTrigger {...control} data-testid="environment-goal">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {goals.deployed.map((status) => (
                <SelectItem key={status.key} value={status.key}>
                  {status.name}
                </SelectItem>
              ))}
              <SelectItem value={CLOSES}>{goals.closed}</SelectItem>
              <SelectItem value={NOWHERE}>Nowhere, the desk only notes it</SelectItem>
            </SelectContent>
          </Select>
        )}
      </Field>
      <Fold reveal={reveal} title="Field and timing" note={askedEvery(values.ask)}>
        <div className="flex flex-col gap-5.5">
          <Field label="Field with the version" error={errors.field} hint={noteOf(theirs.field, undefined)}>
            {(control) => <Input {...control} {...text('field', 'environment-field')} className="font-mono" />}
          </Field>
          <div className="grid items-start gap-4 sm:grid-cols-2">
            <Field label="Minutes between questions" error={errors.ask} hint={noteOf(theirs.ask, undefined)}>
              {(control) => <Input {...control} {...text('ask', 'environment-ask')} inputMode="decimal" />}
            </Field>
            <Field
              label="Minutes to settle after a release"
              error={errors.grace}
              hint={noteOf(theirs.grace, 'Errors in that time do not reopen a ticket.')}
            >
              {(control) => <Input {...control} {...text('grace', 'environment-grace')} inputMode="decimal" />}
            </Field>
          </div>
        </div>
      </Fold>
    </>
  );
}
