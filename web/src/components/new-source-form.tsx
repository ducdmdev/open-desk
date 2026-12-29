import type { ErrorSource, IssuedSourceToken, ProjectView, SourceKindView } from '@web/api.ts';
import { failed } from '@web/bar.ts';
import { SourceFields } from '@web/components/source-fields.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import { TOKEN_QUESTION } from '@web/first-run-model.ts';
import { useSession } from '@web/session.tsx';
import { leftUnsaved } from '@web/settings-save-model.ts';
import {
  changedValues,
  createRequest,
  type ExistingSource,
  refusedValues,
  type SourceRefusal,
  suggestedValues,
} from '@web/source-form-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { useStillHere, useStillShown } from '@web/use-still-here.ts';
import { type FormEvent, useState } from 'react';

export type CreatedSource = { source: ErrorSource; issued: IssuedSourceToken | null; kind: SourceKindView };

const NOTHING_REFUSED: SourceRefusal & { times: number } = { errors: {}, problem: null, times: 0 };

export function NewSourceForm({
  project,
  kind,
  existing,
  retired = [],
  environments,
  onCreated,
  cancel,
  submit: action = 'Add error source',
  page = 'Error sources',
}: {
  project: ProjectView;
  kind: SourceKindView;
  existing: readonly ExistingSource[];
  retired?: readonly string[] | undefined;
  environments: readonly string[];
  onCreated: (created: CreatedSource, stayed: boolean) => void;
  cancel: { name: string; run: () => void };
  submit?: string;
  page?: string;
}) {
  const { api } = useSession();
  const [start] = useState(() => suggestedValues(kind, project, existing, retired));
  const [values, setValues] = useState(start);
  const [refusal, setRefusal] = useState(NOTHING_REFUSED);
  const [busy, setBusy] = useState(false);
  const release = useUnsaved(changedValues(start, values).length > 0);
  useUnsaved(busy && (kind.sourceTokens || kind.heartbeat), TOKEN_QUESTION);
  const stillHere = useStillHere();
  const stillShown = useStillShown();
  const form = useRefusedFocus<HTMLFormElement>(refusal.times === 0 ? null : refusal.times);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const here = stillHere();
    const shown = stillShown();
    setBusy(true);
    const result = await api.createErrorSource(project.key, createRequest(values, kind));
    setBusy(false);
    if (result.ok) {
      const stayed = here();
      if (stayed) release();
      onCreated({ source: result.data.errorSource, issued: result.data.issued ?? null, kind }, stayed);
      return;
    }
    if (result.error.kind === 'unauthorized') return;
    const found = refusedValues(result.error, kind);
    if (!shown()) {
      const why = [...Object.values(found.errors), found.problem].filter((part) => part !== null).join(' ');
      failed(leftUnsaved(page, ['Error source'], why));
      return;
    }
    setRefusal((current) => ({ ...found, times: current.times + 1 }));
  };

  return (
    <form
      ref={form}
      className="mt-4.5 flex max-w-160 flex-col gap-5.5"
      noValidate
      onSubmit={(event) => void submit(event)}
      data-testid="error-source-form"
      aria-label="Add error source"
    >
      <SourceFields
        kind={kind}
        values={values}
        errors={refusal.errors}
        notes={{}}
        environments={environments}
        adding
        disabled={busy}
        onChange={(patch) => {
          setValues((current) => ({ ...current, ...patch }));
          setRefusal((current) => ({
            ...current,
            errors: Object.fromEntries(Object.entries(current.errors).filter(([key]) => !(key in patch))),
          }));
        }}
      />
      {refusal.problem === null ? null : (
        <div data-testid="error-source-problem">
          <Hint tone="danger">{refusal.problem}</Hint>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4.5 gap-y-2">
        <Button type="submit" loading={busy} data-testid="error-source-save">
          {action}
        </Button>
        <Button type="button" variant="text" disabled={busy} onClick={cancel.run} data-testid="error-source-cancel">
          {cancel.name}
        </Button>
      </div>
    </form>
  );
}
