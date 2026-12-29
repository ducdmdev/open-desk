import {
  type DraftProblems,
  type NewTicketDraft,
  type Place,
  type TemplateParts,
  type TextField,
  textOf,
} from '@web/new-ticket-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Input } from '@web/ui/input.tsx';
import { Textarea } from '@web/ui/textarea.tsx';
import { Tick } from '@web/ui/tick.tsx';

type OnText = (field: TextField, value: string) => void;

const TALLEST = 'max-h-[calc(var(--dialog-room,84dvh)*0.4)] max-tablet:max-h-[calc(var(--dialog-room,100dvh)*0.4)]';

export function NewTicketQuestions({
  parts,
  draft,
  problems,
  stays,
  onText,
}: {
  parts: TemplateParts;
  draft: NewTicketDraft;
  problems: DraftProblems;
  stays: string | null;
  onText: OnText;
}) {
  return (
    <>
      {parts.questions.map(({ section, field }) => (
        <Field key={section.id} label={section.label} error={problems[field]}>
          {(control) =>
            section.input === 'line' ? (
              <Input
                {...control}
                value={textOf(draft, field)}
                placeholder={section.placeholder}
                autoComplete="off"
                aria-required={section.required}
                onChange={(event) => onText(field, event.target.value)}
                data-testid={`input-${field}`}
              />
            ) : (
              <Textarea
                {...control}
                value={textOf(draft, field)}
                placeholder={section.placeholder}
                rows={section.placeholder.split('\n').length + 1}
                className={TALLEST}
                aria-required={section.required}
                onChange={(event) => onText(field, event.target.value)}
                data-testid={`input-${field}`}
              />
            )
          }
        </Field>
      ))}
      <output className="block text-sm text-ink-quiet empty:sr-only" data-testid="kept-sections">
        {stays}
      </output>
    </>
  );
}

export function NewTicketMore({
  parts,
  draft,
  problems,
  places,
  placesFailed,
  note,
  unfolded,
  onRetryPlaces,
  onPlace,
  onText,
  onLabels,
}: {
  parts: TemplateParts;
  draft: NewTicketDraft;
  problems: DraftProblems;
  places: readonly Place[] | null;
  placesFailed: boolean;
  note: string;
  unfolded: number;
  onRetryPlaces: () => void;
  onPlace: (key: string, on: boolean) => void;
  onText: OnText;
  onLabels: (labels: string) => void;
}) {
  const { component, environments } = parts;
  return (
    <Fold reveal={unfolded} title="More" note={note === '' ? undefined : note}>
      <div className="flex flex-col gap-4.5">
        {environments === null || places === null || places.length === 0 ? null : (
          <fieldset
            className="flex flex-col gap-1.5"
            tabIndex={-1}
            data-invalid={problems.environments === undefined ? undefined : true}
          >
            <legend className="mb-1.5 text-sm font-semibold text-ink-strong">Where it happens</legend>
            {places.map((place) => (
              <Tick
                key={place.key}
                checked={draft.environments.includes(place.key)}
                onChange={(on) => onPlace(place.key, on)}
              >
                {place.name}
              </Tick>
            ))}
            {problems.environments === undefined ? null : (
              <p role="alert" className="text-sm font-medium text-danger-ink">
                {problems.environments}
              </p>
            )}
          </fieldset>
        )}
        {environments !== null && placesFailed ? (
          <p className="text-sm text-ink-quiet">
            The environments could not be loaded.{' '}
            <Button type="button" variant="text" onClick={onRetryPlaces}>
              Try again
            </Button>
          </p>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-[3fr_2fr]">
          {component === null ? null : (
            <Field label={component.section.label} error={problems.component}>
              {(control) => (
                <Input
                  {...control}
                  value={textOf(draft, component.field)}
                  placeholder={component.section.placeholder}
                  autoComplete="off"
                  onChange={(event) => onText(component.field, event.target.value)}
                  data-testid="input-component"
                />
              )}
            </Field>
          )}
          <Field label="Labels" error={problems.labels}>
            {(control) => (
              <Input
                {...control}
                value={draft.labels}
                placeholder="Separate with commas"
                autoComplete="off"
                onChange={(event) => onLabels(event.target.value)}
                data-testid="input-labels"
              />
            )}
          </Field>
        </div>
      </div>
    </Fold>
  );
}
