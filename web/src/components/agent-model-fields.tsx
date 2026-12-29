import { deskCapHint, modelOption } from '@web/agent-model.ts';
import { type AgentDraft, draftPrice, OTHER_MODEL, RATE_FIELDS } from '@web/agent-settings-model.ts';
import type { AgentModelView } from '@web/api.ts';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/ui/select.tsx';
import { Tick } from '@web/ui/tick.tsx';
import type { SettingsForm } from '@web/use-settings-form.ts';

type Form = SettingsForm<AgentDraft, string>;

const theirs = (form: Form, field: keyof AgentDraft) => {
  const said = form.theirs[field];
  return said === undefined ? undefined : <span className="text-warning-ink">{said}</span>;
};

function modelHint(models: readonly AgentModelView[], choice: string): string | undefined {
  if (choice === OTHER_MODEL) return undefined;
  const long = models.find((entry) => entry.model === choice)?.price.long;
  return long == null ? 'Per million tokens.' : 'Per million tokens. Very long errors cost more.';
}

function OwnModel({ form, models }: { form: Form; models: readonly AgentModelView[] }) {
  const { values, errors } = form;
  const known = models.some((entry) => entry.model === values.id.trim());
  return (
    <div
      className="-mx-4.5 flex flex-col gap-4.5 rounded-surface bg-surface-sunken p-4.5 [&_input]:bg-surface-page"
      data-testid="agent-custom"
    >
      <Field label="Model id" error={errors.id} hint={theirs(form, 'id')}>
        {(control) => (
          <Input
            {...control}
            value={values.id}
            placeholder="claude-…"
            autoComplete="off"
            spellCheck={false}
            autoFocus={values.id === ''}
            className="font-mono"
            readOnly={form.saving}
            data-testid="agent-model-id"
            onChange={(event) => form.set({ id: event.target.value })}
          />
        )}
      </Field>
      {known ? (
        <p className="text-sm text-ink-quiet">The desk knows its price.</p>
      ) : (
        <>
          <fieldset>
            <legend className="sr-only">Its price in US dollars per million tokens</legend>
            <div className="grid grid-cols-4 items-start gap-3 max-sm:grid-cols-2">
              {RATE_FIELDS.map(({ field, label }) => (
                <Field key={field} label={label} error={errors[field]} hint={theirs(form, field)}>
                  {(control) => (
                    <Input
                      {...control}
                      value={values[field]}
                      inputMode="decimal"
                      autoComplete="off"
                      readOnly={form.saving}
                      data-testid={`agent-rate-${field}`}
                      onChange={(event) => form.set({ [field]: event.target.value })}
                    />
                  )}
                </Field>
              ))}
            </div>
            <p className="mt-1.5 text-sm text-ink-quiet">
              US dollars per million tokens. Without prices the limit cannot hold.
            </p>
          </fieldset>
          <div className="flex flex-col gap-2">
            <Tick checked={values.effort} disabled={form.saving} onChange={(effort) => form.set({ effort })}>
              It takes an effort setting
            </Tick>
            <Tick
              checked={values.taskBudget}
              disabled={form.saving}
              hint="Tick only what its documentation names. Otherwise runs fail."
              onChange={(taskBudget) => form.set({ taskBudget })}
            >
              It takes a task budget
            </Tick>
          </div>
        </>
      )}
    </div>
  );
}

export function AgentModelFields({ form, models }: { form: Form; models: readonly AgentModelView[] }) {
  const { values, errors } = form;
  const hint = deskCapHint(values.cap, draftPrice(values, models));
  return (
    <>
      <div className="grid grid-cols-2 items-start gap-4 max-sm:grid-cols-1">
        <Field label="Model" hint={theirs(form, 'choice') ?? modelHint(models, values.choice)}>
          {(control) => (
            <Select value={values.choice} disabled={form.saving} onValueChange={(choice) => form.set({ choice })}>
              <SelectTrigger {...control} data-testid="agent-model">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {models.map((entry) => (
                  <SelectItem key={entry.model} value={entry.model}>
                    {modelOption(entry)}
                  </SelectItem>
                ))}
                <SelectItem value={OTHER_MODEL}>Another model</SelectItem>
              </SelectContent>
            </Select>
          )}
        </Field>
        <Field
          label="Limit a day, in US dollars"
          error={errors.cap}
          hint={
            theirs(form, 'cap') ??
            (hint === null ? undefined : <span className={hint.warn ? 'text-warning-ink' : ''}>{hint.text}</span>)
          }
        >
          {(control) => (
            <Input
              {...control}
              value={values.cap}
              inputMode="decimal"
              autoComplete="off"
              readOnly={form.saving}
              data-testid="agent-cap"
              onChange={(event) => form.set({ cap: event.target.value })}
            />
          )}
        </Field>
      </div>
      {values.choice === OTHER_MODEL ? <OwnModel form={form} models={models} /> : null}
    </>
  );
}
