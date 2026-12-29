import { TICKET_SOURCES, TICKET_TYPES, type TicketSource, type TicketType, type TrackingOutcome } from '@web/api.ts';
import { conditionsNote, NEW_ROW, type RuleDraft, type RuleEdit, type Trouble } from '@web/release-tracking-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Input } from '@web/ui/input.tsx';
import { Options } from '@web/ui/options.tsx';
import { Tick } from '@web/ui/tick.tsx';

const OUTCOMES: readonly { value: TrackingOutcome; name: string; hint: string }[] = [
  { value: 'untracked', name: 'Not followed', hint: 'A merged fix closes them.' },
  { value: 'tracked', name: 'Followed', hint: 'Also when a rule below says no.' },
];

const TYPE_NAMES: Record<TicketType, string> = { bug: 'Bug', feature: 'Feature', task: 'Task' };

const SOURCE_NAMES: Record<TicketSource, string> = {
  error: 'An error',
  github: 'A GitHub issue',
  desk: 'Filed here, by a person or an AI client',
};

export function RuleDetails({
  id,
  rule,
  first,
  last,
  locked,
  trouble,
  refusals,
  onEdit,
  onSource,
  onType,
  onMove,
  onRemove,
}: {
  id: string;
  rule: RuleDraft;
  first: boolean;
  last: boolean;
  locked: boolean;
  trouble: Trouble | null;
  refusals: number;
  onEdit: (edit: RuleEdit) => void;
  onSource: (source: TicketSource) => void;
  onType: (type: TicketType) => void;
  onMove: (by: -1 | 1, pressed: HTMLElement) => void;
  onRemove: () => void;
}) {
  const bad = (field: Trouble['field']) => (trouble?.field === field ? trouble.text : undefined);
  const set = rule.sources.length + rule.types.length > 0 || rule.repos.trim() !== '';

  return (
    <div
      id={id}
      className="flex max-w-175 flex-col gap-4.5 pt-2 pr-4.5 pb-4.5 pl-9.5 max-sm:pr-4 max-sm:pl-3.5 [&_input]:bg-surface-page"
    >
      <Field label="Label" error={bad('labels')} hint="On the ticket or its GitHub issue. Several: put commas between.">
        {(control) => (
          <Input
            {...control}
            value={rule.labels}
            placeholder="For example: docs"
            autoFocus={rule.id.startsWith(NEW_ROW)}
            autoComplete="off"
            readOnly={locked}
            data-testid="tracking-rule-labels"
            onChange={(event) => onEdit({ labels: event.target.value })}
          />
        )}
      </Field>
      <Options
        label="These tickets are"
        value={rule.outcome}
        options={OUTCOMES}
        disabled={locked}
        className="[&_label]:mx-0 [&_label:has([data-state=checked])]:bg-surface-page"
        onChange={(outcome) => onEdit({ outcome })}
      />
      <Fold
        title="More conditions"
        note={conditionsNote(rule)}
        open={set}
        reveal={bad('repos') === undefined ? 0 : refusals}
      >
        <div className="grid gap-x-6 gap-y-4.5 sm:grid-cols-2">
          <fieldset className="m-0 flex min-w-0 flex-col gap-2.25 border-0 p-0">
            <legend className="mb-2 p-0 font-semibold text-ink-strong">What it is</legend>
            {TICKET_TYPES.map((type) => (
              <Tick key={type} checked={rule.types.includes(type)} disabled={locked} onChange={() => onType(type)}>
                {TYPE_NAMES[type]}
              </Tick>
            ))}
          </fieldset>
          <fieldset className="m-0 flex min-w-0 flex-col gap-2.25 border-0 p-0">
            <legend className="mb-2 p-0 font-semibold text-ink-strong">Where it came from</legend>
            {TICKET_SOURCES.map((source) => (
              <Tick
                key={source}
                checked={rule.sources.includes(source)}
                disabled={locked}
                onChange={() => onSource(source)}
              >
                {SOURCE_NAMES[source]}
              </Tick>
            ))}
          </fieldset>
          <Field label="Repository" error={bad('repos')} hint="Several: put commas between." className="sm:col-span-2">
            {(control) => (
              <Input
                {...control}
                value={rule.repos}
                placeholder="acme/docs"
                autoComplete="off"
                readOnly={locked}
                data-testid="tracking-rule-repos"
                onChange={(event) => onEdit({ repos: event.target.value })}
              />
            )}
          </Field>
        </div>
      </Fold>
      <Field label="Why" error={bad('note')} hint="People read it on the ticket.">
        {(control) => (
          <Input
            {...control}
            value={rule.note}
            placeholder="For example: It ships with the next release."
            autoComplete="off"
            readOnly={locked}
            data-testid="tracking-rule-note"
            onChange={(event) => onEdit({ note: event.target.value })}
          />
        )}
      </Field>
      <div className="flex flex-wrap items-center gap-x-4.5 gap-y-1.5">
        <Button
          type="button"
          variant="text"
          disabled={locked || first}
          data-move="up"
          onClick={(event) => onMove(-1, event.currentTarget)}
        >
          Move up
        </Button>
        <Button
          type="button"
          variant="text"
          disabled={locked || last}
          data-move="down"
          onClick={(event) => onMove(1, event.currentTarget)}
        >
          Move down
        </Button>
        <Button type="button" variant="destructive" size="sm" disabled={locked} onClick={onRemove}>
          Remove rule
        </Button>
      </div>
    </div>
  );
}
