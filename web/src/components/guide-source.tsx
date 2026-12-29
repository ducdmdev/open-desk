import type { ErrorSource, IssuedSourceToken, ListedErrorSource, SourceKindView } from '@web/api.ts';
import { failed } from '@web/bar.ts';
import { IssuedSourceBlock } from '@web/components/issued-source-token.tsx';
import { ReadResult } from '@web/components/read-result.tsx';
import { KindFields, NamingFields, problemNotes, theirNotes } from '@web/components/source-fields.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  describeSourceError,
  readWhy,
  type Standing,
  shownHealth,
  sourcePath,
  sourceStanding,
} from '@web/error-sources-model.ts';
import { lineOffer, type Reach, TOKEN_QUESTION } from '@web/first-run-model.ts';
import { nowIso } from '@web/format.ts';
import { besideTryAgain } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { type SourceValues, valuesOfSource } from '@web/source-form-model.ts';
import { switchSource } from '@web/source-switch.ts';
import { Awaits } from '@web/ui/awaits.tsx';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { focusingNear, sectionHeading } from '@web/use-page-focus.ts';
import type { SettingsForm } from '@web/use-settings-form.ts';
import { useSourceForm } from '@web/use-source-form.ts';
import type { StoreRead } from '@web/use-store-read.ts';
import { RefreshCw } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';

type Form = SettingsForm<SourceValues>;

function headingOf(kind: SourceKindView, arrived: boolean): string {
  if (arrived) return 'Keep your token';
  if (kind.pulls) return 'Your logs';
  return kind.heartbeat ? 'Start the collector' : 'Send a first error';
}

function troubleOf(source: ListedErrorSource, kind: SourceKindView, holding: boolean): Standing | null {
  const health = shownHealth(source);
  if (health === 'waiting' || health === 'healthy') return null;
  if (health === 'failing' && kind.pulls) return null;
  if (health === 'no_token' && holding) return null;
  return sourceStanding(source, kind, nowIso());
}

function NewLines({
  project,
  source,
  onHeld,
  reload,
}: {
  project: string;
  source: ListedErrorSource;
  onHeld: (issued: IssuedSourceToken) => void;
  reload: () => void;
}) {
  const { api } = useSession();
  const [busy, setBusy] = useState(false);
  useUnsaved(busy, TOKEN_QUESTION);
  const offer = lineOffer(source.tokens ?? [], nowIso());

  const renew = async (): Promise<void> => {
    setBusy(true);
    const result = await api.createSourceToken(project, source.key, null, true);
    setBusy(false);
    if (result.ok) onHeld(result.data);
    else if (result.error.kind !== 'unauthorized') {
      failed(`No new lines. ${describeSourceError(result.error)}`, {
        name: 'Try again',
        main: true,
        run: () => void renew(),
      });
    }
    reload();
  };

  return (
    <div className="flex flex-col items-start gap-3">
      {offer.say === null ? null : <p className="text-ink-quiet">{offer.say}</p>}
      {offer.room ? (
        <Button type="button" loading={busy} onClick={() => void renew()} data-testid="setup-new-token">
          <RefreshCw aria-hidden />
          Show new lines
        </Button>
      ) : (
        <Link to={sourcePath(project, source.key)} className={linkButtonStyle('outline')}>
          Open {source.displayName}
        </Link>
      )}
    </div>
  );
}

function StoreAnswer({
  source,
  kind,
  reach,
  read,
  form,
}: {
  source: ListedErrorSource;
  kind: SourceKindView;
  reach: Reach;
  read: StoreRead;
  form: Form;
}) {
  if (reach === 'stopped') return null;
  if (reach === 'testing') {
    return (
      <output className="block">
        <Awaits>Reading your logs.</Awaits>
      </output>
    );
  }
  if (reach === 'works') return <ReadResult view={read.view} />;

  const saved = valuesOfSource(source, kind);
  const view = read.view === null ? null : { ...read.view, lines: read.view.lines.map(besideTryAgain) };
  const why = read.view === null && source.problem != null ? readWhy(source.problem.code).sentence : null;
  const notes = read.view === null ? {} : problemNotes(source, kind, form.values, saved);
  const testAgain = (event: FormEvent) => {
    event.preventDefault();
    if (form.dirty) form.save();
    else read.read();
  };
  return (
    <>
      <ReadResult view={view} />
      {why === null ? null : <Hint tone="danger">{why}</Hint>}
      <form
        ref={form.ref}
        noValidate
        onSubmit={testAgain}
        className="flex max-w-160 flex-col gap-5.5"
        aria-label="Address of the store"
        data-testid="guide-address"
      >
        <KindFields
          kind={kind}
          values={form.values}
          errors={form.errors}
          notes={{ ...notes, ...theirNotes(form.theirs) }}
          disabled={form.saving}
          onChange={form.set}
        />
        <Button
          type="submit"
          className="self-start"
          loading={read.reading || form.saving}
          onClick={focusingNear(sectionHeading)}
          data-testid="setup-test"
        >
          Try again
        </Button>
      </form>
    </>
  );
}

function Naming({ form, kind, source }: { form: Form; kind: SourceKindView; source: ListedErrorSource }) {
  const environment = form.errors.environment ?? form.errors['settings.environmentTag'];
  return (
    <Fold title="Name and environment" note={source.environment}>
      <form
        ref={form.ref}
        noValidate
        onSubmit={form.submit}
        className="flex max-w-160 flex-col gap-4"
        aria-label="Name and environment"
        data-testid="guide-naming"
      >
        <NamingFields
          kind={kind}
          environments={[]}
          values={form.values}
          errors={{ ...form.errors, ...(environment === undefined ? {} : { environment }) }}
          notes={theirNotes(form.theirs)}
          disabled={form.saving}
          onChange={form.set}
        />
        <Button type="submit" variant="outline" className="self-start" disabled={!form.dirty} loading={form.saving}>
          Save
        </Button>
      </form>
    </Fold>
  );
}

export function GuideSource({
  project,
  source,
  kind,
  reach,
  read,
  held,
  arrived,
  aiClientUsed,
  onHeld,
  onStored,
  onSaved,
  reload,
}: {
  project: string;
  source: ListedErrorSource;
  kind: SourceKindView;
  reach: Reach;
  read: StoreRead;
  held: IssuedSourceToken | null;
  arrived: boolean;
  aiClientUsed: boolean;
  onHeld: (issued: IssuedSourceToken) => void;
  onStored: () => void;
  onSaved: (saved: ErrorSource) => void;
  reload: () => void;
}) {
  const { api } = useSession();
  const form = useSourceForm({
    projectKey: project,
    source,
    kind,
    onStale: reload,
    onSaved: (next, changed) => {
      onSaved(next);
      reload();
      if (kind.pulls && changed.some((key) => key.startsWith('settings.'))) read.read();
    },
  });
  const trouble = troubleOf(source, kind, held !== null);
  const switchOn = () =>
    switchSource(
      {
        api,
        projectKey: project,
        adopt: (next) => {
          form.adopt({ values: valuesOfSource(next, kind), revision: next.revision });
          onSaved(next);
          reload();
        },
        reload,
      },
      source,
      true,
    );
  const sending = () => {
    if (held !== null) {
      return (
        <IssuedSourceBlock
          issued={held}
          source={{
            key: source.key,
            name: source.displayName,
            enabled: source.enabled,
            values: valuesOfSource(source, kind),
          }}
          kind={kind}
          onStored={onStored}
          onSwitchOn={switchOn}
          testable={!arrived}
        />
      );
    }
    return arrived ? null : <NewLines project={project} source={source} onHeld={onHeld} reload={reload} />;
  };

  return (
    <section aria-label={headingOf(kind, arrived)} data-testid="first-error">
      <Heading>{headingOf(kind, arrived)}</Heading>
      <div className="flex flex-col gap-4">
        {trouble === null || arrived ? null : (
          <Hint tone={trouble.tone === 'danger' ? 'danger' : 'warning'}>{trouble.text}</Hint>
        )}
        {source.enabled || arrived ? null : (
          <Button type="button" variant="outline" className="self-start" onClick={switchOn}>
            Switch on
          </Button>
        )}
        {kind.pulls ? <StoreAnswer source={source} kind={kind} reach={reach} read={read} form={form} /> : sending()}
        {arrived || reach !== 'works' ? null : (
          <output className="block">
            <Awaits>Waiting for the first error.</Awaits>
          </output>
        )}
        {arrived || reach === 'testing' || reach === 'fails' ? null : (
          <Naming form={form} kind={kind} source={source} />
        )}
        {arrived || aiClientUsed ? null : (
          <p className="text-ink-quiet">
            Meanwhile,{' '}
            <Link to="/connect" className="font-semibold text-accent-ink underline underline-offset-4">
              connect your AI client
            </Link>
            .
          </p>
        )}
      </div>
    </section>
  );
}
