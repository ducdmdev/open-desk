import type { ErrorSourceList, ProjectView, SourceKindView } from '@web/api.ts';
import { busy, failed, inTurn, settle } from '@web/bar.ts';
import { type CreatedSource, NewSourceForm } from '@web/components/new-source-form.tsx';
import { SourceOffers } from '@web/components/source-offers.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import { describeSourceError } from '@web/error-sources-model.ts';
import { TOKEN_QUESTION } from '@web/first-run-model.ts';
import { useSession } from '@web/session.tsx';
import { createRequest, type ExistingSource, suggestedValues } from '@web/source-form-model.ts';
import { Heading } from '@web/ui/heading.tsx';
import { useViewFocus } from '@web/use-page-focus.ts';
import { useRef, useState } from 'react';

function useConnect({
  project,
  onMade,
  onNeedsForm,
  reload,
}: {
  project: ProjectView;
  onMade: (made: CreatedSource) => void;
  onNeedsForm: (kind: string) => void;
  reload: () => void;
}) {
  const { api } = useSession();
  const creating = useRef(false);
  const [making, setMaking] = useState(false);
  useUnsaved(making, TOKEN_QUESTION);

  const create = async (
    kind: SourceKindView,
    existing: readonly ExistingSource[],
    retired: readonly string[],
  ): Promise<void> => {
    const values = suggestedValues(kind, project, existing, retired);
    const result = await api.createErrorSource(project.key, createRequest(values, kind));
    if (result.ok) {
      settle();
      onMade({ source: result.data.errorSource, issued: result.data.issued ?? null, kind });
      return;
    }
    const { error } = result;
    if (error.kind === 'unauthorized') {
      settle();
      return;
    }
    if (error.kind === 'request_failed' && error.code === 'error_source_key_taken') {
      const now = await api.errorSources(project.key);
      if (now.ok && now.data.errorSources.length === 0) return create(kind, existing, [...retired, values.key ?? '']);
      settle();
      reload();
      return;
    }
    if (error.kind === 'request_failed' && error.code === 'invalid_request') {
      settle();
      onNeedsForm(kind.kind);
      return;
    }
    failed(`Not connected. ${describeSourceError(error)}`, {
      name: 'Try again',
      main: true,
      run: () => inTurn(() => void connect(kind, existing, retired)),
    });
    reload();
  };

  const connect = async (kind: SourceKindView, existing: readonly ExistingSource[], retired: readonly string[]) => {
    if (creating.current) return;
    creating.current = true;
    setMaking(kind.sourceTokens || kind.heartbeat);
    busy('Saving');
    await create(kind, existing, retired);
    setMaking(false);
    creating.current = false;
  };

  return connect;
}

export function GuideProgram({
  project,
  list,
  onMade,
  reload,
}: {
  project: ProjectView;
  list: ErrorSourceList;
  onMade: (made: CreatedSource) => void;
  reload: () => void;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const connect = useConnect({ project, onMade, onNeedsForm: setChosen, reload });
  useViewFocus(chosen ?? '');
  const existing = list.errorSources;
  const retired = list.retiredKeys ?? [];
  const kind = list.kinds.find((found) => found.kind === chosen);

  if (kind !== undefined) {
    return (
      <section data-testid="guide-program">
        <Heading>{kind.offer ?? kind.label}</Heading>
        <NewSourceForm
          key={kind.kind}
          project={project}
          kind={kind}
          existing={existing}
          retired={retired}
          environments={[]}
          onCreated={onMade}
          cancel={{ name: 'Choose another kind', run: () => setChosen(null) }}
          submit={kind.pulls ? 'Test connection' : 'Add error source'}
          page="Today"
        />
      </section>
    );
  }
  return (
    <section data-testid="guide-program">
      <Heading className="mb-4">What do you have?</Heading>
      <SourceOffers
        kinds={list.kinds}
        onChoose={(offered) => {
          if (offered.pulls) setChosen(offered.kind);
          else void connect(offered, existing, retired);
        }}
      />
    </section>
  );
}
