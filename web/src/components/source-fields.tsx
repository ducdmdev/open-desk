import type { ListedErrorSource, SourceKindView } from '@web/api.ts';
import { readWhy } from '@web/error-sources-model.ts';
import {
  environmentHint,
  foldedKeys,
  foldedSet,
  foldTitle,
  type SourceValues,
  servicesHint,
  settingKey,
  withEnvironment,
} from '@web/source-form-model.ts';
import { Field } from '@web/ui/field.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Input } from '@web/ui/input.tsx';
import { Options } from '@web/ui/options.tsx';
import { type ReactNode, useId, useState } from 'react';

type Typed = {
  values: SourceValues;
  errors: Partial<Record<string, string>>;
  notes: Record<string, ReactNode>;
  disabled: boolean;
  onChange: (patch: SourceValues) => void;
};

type KindField = SourceKindView['fields'][number];

const hintBeside = (error: string | undefined, hint: ReactNode) =>
  error === undefined ? (hint ?? undefined) : undefined;

function KindInput({ field, values, errors, notes, disabled, onChange }: Typed & { field: KindField }) {
  const key = settingKey(field.name);
  if (field.choices != null) {
    return (
      <div data-testid={`error-source-setting-${field.name}`}>
        <Options
          label={field.label}
          value={values[key] ?? ''}
          disabled={disabled}
          options={field.choices.map((choice) => ({
            value: choice.value,
            name: choice.label,
            hint: choice.hint ?? undefined,
          }))}
          onChange={(value) => onChange({ [key]: value })}
        />
      </div>
    );
  }
  return (
    <Field label={field.label} hint={notes[key] ?? hintBeside(errors[key], field.hint)} error={errors[key]}>
      {(control) => (
        <Input
          {...control}
          value={values[key] ?? ''}
          placeholder={field.placeholder ?? ''}
          autoComplete="off"
          readOnly={disabled}
          data-testid={`error-source-setting-${field.name}`}
          onChange={(event) => onChange({ [key]: event.target.value })}
        />
      )}
    </Field>
  );
}

function Plain({
  name,
  label,
  hint,
  placeholder,
  suggestions,
  values,
  errors,
  notes,
  disabled,
  mono = false,
  onType,
}: Omit<Typed, 'onChange'> & {
  name: string;
  label: string;
  hint?: ReactNode;
  placeholder?: string;
  suggestions?: readonly string[];
  mono?: boolean;
  onType: (value: string) => void;
}) {
  const list = useId();
  return (
    <Field label={label} hint={notes[name] ?? hintBeside(errors[name], hint)} error={errors[name]}>
      {(control) => (
        <>
          <Input
            {...control}
            value={values[name] ?? ''}
            placeholder={placeholder}
            autoComplete="off"
            readOnly={disabled}
            className={mono ? 'font-mono' : undefined}
            list={suggestions === undefined ? undefined : list}
            data-testid={`error-source-${name === 'displayName' ? 'name' : name}`}
            onChange={(event) => onType(event.target.value)}
          />
          {suggestions === undefined ? null : (
            <datalist id={list}>
              {suggestions.map((suggestion) => (
                <option key={suggestion} value={suggestion} />
              ))}
            </datalist>
          )}
        </>
      )}
    </Field>
  );
}

function useRefusals(refused: boolean): number {
  const [seen, setSeen] = useState({ refused: false, times: 0 });
  if (seen.refused !== refused) setSeen({ refused, times: refused ? seen.times + 1 : seen.times });
  return seen.times;
}

export function problemNotes(
  source: Pick<ListedErrorSource, 'problem'>,
  kind: SourceKindView | undefined,
  values: SourceValues,
  saved: SourceValues,
): Record<string, ReactNode> {
  const { problem } = source;
  if (problem?.stream == null) return {};
  const key = settingKey(`${problem.stream}Url`);
  const field = kind?.fields.find((candidate) => settingKey(candidate.name) === key);
  if (field === undefined || values[key] !== saved[key]) return {};
  return { [key]: <span className="text-danger-ink">{readWhy(problem.code).sentence}</span> };
}

export function theirNotes(theirs: Partial<Record<string, string>>): Record<string, ReactNode> {
  return Object.fromEntries(
    Object.entries(theirs).map(([key, said]) => [
      key,
      <span key={key} className="text-warning-ink">
        {said}
      </span>,
    ]),
  );
}

export function KindFields({ kind, ...typed }: Typed & { kind: SourceKindView | undefined }) {
  return (kind?.fields ?? [])
    .filter((field) => field.advanced !== true)
    .map((field) => <KindInput key={field.name} field={field} {...typed} />);
}

export function NamingFields({
  kind,
  environments,
  ...typed
}: Typed & { kind: SourceKindView | undefined; environments: readonly string[] }) {
  const { values, onChange } = typed;
  const environment = kind === undefined ? undefined : environmentHint(values, kind, environments);
  const environmentNote =
    environment === undefined ? undefined : (
      <span className={environment.warning ? 'text-warning-ink' : undefined}>{environment.text}</span>
    );
  return (
    <div className="grid grid-cols-1 items-start gap-x-4 gap-y-5.5 sm:grid-cols-2">
      <Plain {...typed} name="displayName" label="Name" onType={(displayName) => onChange({ displayName })} />
      <Plain
        {...typed}
        name="environment"
        label="Environment"
        hint={environmentNote}
        suggestions={environments}
        onType={(value) => onChange(withEnvironment(values, value))}
      />
    </div>
  );
}

export function SourceFields({
  kind,
  environments,
  adding,
  ...typed
}: Typed & { kind: SourceKindView | undefined; environments: readonly string[]; adding: boolean }) {
  const { values, errors, onChange } = typed;
  const folded = kind === undefined ? [] : foldedKeys(kind, adding);
  const refusals = useRefusals(folded.some((key) => errors[key] !== undefined));
  const rare = (kind?.fields ?? []).filter((field) => field.advanced === true);

  return (
    <>
      <KindFields kind={kind} {...typed} />
      <NamingFields kind={kind} environments={environments} {...typed} />
      <Fold
        reveal={refusals}
        open={!adding && kind !== undefined && foldedSet(values, kind)}
        title={kind === undefined ? 'More' : foldTitle(kind, adding)}
      >
        <div className="flex flex-col gap-5.5">
          {adding ? (
            <Plain
              {...typed}
              name="key"
              label="Key"
              mono
              hint="For project files and collectors. It never changes."
              onType={(key) => onChange({ key: key.toLowerCase() })}
            />
          ) : null}
          <Plain
            {...typed}
            name="services"
            label="Services"
            placeholder="shop-web, shop-worker"
            hint={kind === undefined ? undefined : servicesHint(kind)}
            onType={(services) => onChange({ services })}
          />
          {rare.map((field) => (
            <KindInput key={field.name} field={field} {...typed} />
          ))}
        </div>
      </Fold>
    </>
  );
}
