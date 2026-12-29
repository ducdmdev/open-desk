import type { LifecycleRole } from '@web/api.ts';
import { StatusDot } from '@web/components/status-dot.tsx';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/ui/select.tsx';
import { Tick } from '@web/ui/tick.tsx';
import {
  type Draft,
  endOf,
  meaningsOf,
  PLACES,
  type Place,
  placeOf,
  STATUS_PALETTE,
  type Status,
  statusesIn,
  type Use,
} from '@web/workflow-model.ts';
import { closingReasons, colorName, meaningWords, shownName, usedBy } from '@web/workflow-words-model.ts';

type StatusActions = {
  rename: (key: string, name: string) => void;
  recolor: (key: string, color: string) => void;
  place: (key: string, place: Place) => unknown;
  meaning: (key: string, role: LifecycleRole | null) => unknown;
  end: (key: string) => void;
  counted: (key: string, closed: boolean) => void;
};

const HAND = 'hand';

function Choice({
  id,
  describedBy,
  value,
  options,
  onChange,
  testId,
}: {
  id: string;
  describedBy: string | undefined;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  testId: string;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} aria-describedby={describedBy} className="w-full" data-testid={testId}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Colours({ status, onChoose }: { status: Status; onChoose: (color: string) => void }) {
  const known = STATUS_PALETTE.some((entry) => entry.value.toLowerCase() === status.color.toLowerCase());
  const options = known ? STATUS_PALETTE : [...STATUS_PALETTE, { value: status.color, label: colorName(status.color) }];
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" data-testid="workflow-status-color">
      <legend className="mb-1.5 text-sm font-semibold text-ink-strong">
        Colour{' '}
        <span aria-hidden className="ml-1 font-normal text-ink-quiet">
          {known ? colorName(status.color) : status.color}
        </span>
      </legend>
      <div className="flex flex-wrap gap-1">
        {options.map((option) => (
          <label
            key={option.value}
            title={option.label}
            className="relative grid size-8.5 cursor-pointer place-items-center rounded-full hover:shadow-[inset_0_0_0_1.5px_var(--line-control)] has-[:checked]:shadow-[inset_0_0_0_2.5px_var(--ink)] pointer-coarse:size-target"
          >
            <input
              type="radio"
              name={`colour-${status.key}`}
              value={option.value}
              checked={status.color.toLowerCase() === option.value.toLowerCase()}
              aria-label={option.label}
              onChange={() => onChoose(option.value)}
              className="absolute inset-0 size-full cursor-pointer appearance-none rounded-full"
            />
            <StatusDot color={option.value} className="pointer-events-none size-5" />
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function WorkflowStatusDetails({
  status,
  draft,
  base,
  uses,
  id,
  nameError,
  blocked,
  counting,
  actions,
  onStep,
  onDelete,
  onSave,
}: {
  status: Status;
  draft: Draft;
  base: Draft;
  uses: readonly Use[];
  id: string;
  nameError: string | null;
  blocked: boolean;
  counting: boolean;
  actions: StatusActions;
  onStep: (by: -1 | 1, pressed: HTMLElement) => void;
  onDelete: () => void;
  onSave: () => void;
}) {
  const place = placeOf(status);
  const meanings = meaningsOf(status);
  const closing = endOf(draft)?.key === status.key;
  const first = draft.statuses[0]?.key === status.key && place === PLACES[0]?.key;
  const last = draft.statuses.at(-1)?.key === status.key && place === PLACES.at(-1)?.key;
  const saved = base.statuses.some((each) => each.key === status.key);
  return (
    <div id={id} className="flex max-w-175 flex-col gap-4.5 pt-2 pr-4.5 pb-4.5 pl-9.5 max-sm:px-3">
      <Field label="Name" error={nameError}>
        {(control) => (
          <Input
            {...control}
            value={status.name}
            placeholder="For example: Testing"
            onChange={(event) => actions.rename(status.key, event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              onSave();
            }}
            data-testid="workflow-status-name"
          />
        )}
      </Field>
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field label="On the board">
          {(control) => (
            <Choice
              id={control.id}
              describedBy={control['aria-describedby']}
              value={place}
              options={PLACES.map((entry) => ({ value: entry.key, label: entry.name }))}
              onChange={(value) => {
                const chosen = PLACES.find((entry) => entry.key === value);
                if (chosen !== undefined) actions.place(status.key, chosen.key);
              }}
              testId="workflow-status-place"
            />
          )}
        </Field>
        {meanings.length < 2 ? null : (
          <Field
            label="Tickets come here"
            hint={status.role === 'deployed' && uses.length > 0 ? usedBy(uses) : undefined}
          >
            {(control) => (
              <Choice
                id={control.id}
                describedBy={control['aria-describedby']}
                value={status.role ?? HAND}
                options={meanings.map((role) => ({ value: role ?? HAND, label: meaningWords(role) }))}
                onChange={(value) => {
                  const chosen = meanings.find((role) => (role ?? HAND) === value);
                  if (chosen !== undefined) actions.meaning(status.key, chosen);
                }}
                testId="workflow-status-meaning"
              />
            )}
          </Field>
        )}
      </div>
      {closing ? (
        <div className="flex flex-col gap-1 text-ink-quiet" data-testid="workflow-closes">
          <p>The desk closes a ticket when</p>
          <ul className="list-disc pl-5">
            {closingReasons(draft).map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <Colours status={status} onChoose={(color) => actions.recolor(status.key, color)} />
      {place === 'done' && statusesIn(draft, 'done').length > 1 ? (
        <Tick checked={closing} disabled={closing} onChange={() => actions.end(status.key)}>
          Tickets closed without a release go here
        </Tick>
      ) : null}
      {place === 'archive' && status.role === null ? (
        <Tick checked={status.category === 'done'} onChange={(closed) => actions.counted(status.key, closed)}>
          Its tickets count as closed
        </Tick>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-4.5 gap-y-1.5">
        <Button
          type="button"
          variant="text"
          disabled={first}
          onClick={(event) => onStep(-1, event.currentTarget)}
          data-move="up"
        >
          Move up
        </Button>
        <Button
          type="button"
          variant="text"
          disabled={last}
          onClick={(event) => onStep(1, event.currentTarget)}
          data-move="down"
        >
          Move down
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          aria-busy={counting}
          disabled={saved && blocked}
          onClick={onDelete}
          aria-label={`Delete status ${shownName(status)}`}
          data-testid="workflow-status-remove"
        >
          Delete status
        </Button>
        {saved && blocked ? <span className="text-sm text-ink-quiet">Save or discard your changes first.</span> : null}
      </div>
    </div>
  );
}
