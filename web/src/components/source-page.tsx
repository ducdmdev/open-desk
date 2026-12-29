import type { ErrorSource, IssuedSourceToken, ListedErrorSource, ProjectView, SourceKindView } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { IssuedSourceBlock, PasteLines } from '@web/components/issued-source-token.tsx';
import { ReadResult } from '@web/components/read-result.tsx';
import { SendWays } from '@web/components/send-ways.tsx';
import { SettingsPage } from '@web/components/settings-page.tsx';
import { SourceEnd } from '@web/components/source-end.tsx';
import { problemNotes, SourceFields, theirNotes } from '@web/components/source-fields.tsx';
import { DroppedSentence } from '@web/components/source-list.tsx';
import { SourceTokens } from '@web/components/source-tokens.tsx';
import { describeSourceError, type SourceStory, shownHealth, sourceStory } from '@web/error-sources-model.ts';
import { nowIso } from '@web/format.ts';
import { useSession } from '@web/session.tsx';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { changedByOf, passing } from '@web/settings-save-model.ts';
import { brokenValues, type SourceValues, valuesOfSource } from '@web/source-form-model.ts';
import { COLLECTOR_LOG, pushUrl } from '@web/source-lines-model.ts';
import { switchSource } from '@web/source-switch.ts';
import { Button } from '@web/ui/button.tsx';
import { CopyBlock } from '@web/ui/copy-block.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useArrival } from '@web/use-arrival.ts';
import { useReadNow } from '@web/use-read-now.ts';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { useSourceForm } from '@web/use-source-form.ts';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';

const ARRIVED = 'The first error arrived.';

function unchanged(map: Record<string, string>, values: SourceValues, saved: SourceValues): Record<string, string> {
  return Object.fromEntries(Object.entries(map).filter(([key]) => values[key] === saved[key]));
}

function panelSub(project: ProjectView, source: ListedErrorSource, story: SourceStory): ReactNode {
  if (story.dropped === null) return story.sub;
  return (
    <>
      {story.sub} <DroppedSentence project={project.key} source={source} />
    </>
  );
}

function panelWarn(project: ProjectView, story: SourceStory): ReactNode {
  if (!story.limit) return story.ending;
  return (
    <>
      <Link to={projectSettingsPath(project.key, 'ignored')} className={SAID}>
        An ignore rule
      </Link>{' '}
      can drop the noise.
    </>
  );
}

function panelOf(project: ProjectView, source: ListedErrorSource, story: SourceStory, arrived: { key: string } | null) {
  if (arrived === null) {
    return { say: story.say, sub: panelSub(project, source, story), warn: panelWarn(project, story) };
  }
  const sub = (
    <>
      <Link to={`/tickets/${arrived.key}`} className={SAID} data-testid="first-ticket">
        {arrived.key}
      </Link>{' '}
      is its ticket.
    </>
  );
  return { say: ARRIVED, sub, warn: null };
}

export function SourcePage({
  project,
  source,
  kind,
  environments,
  stale,
  fresh,
  onMade,
  onStored,
  onChanged,
  onDeleted,
  reload,
  stillHere,
}: {
  project: ProjectView;
  source: ListedErrorSource;
  kind: SourceKindView | undefined;
  environments: readonly string[];
  stale: string | null;
  fresh: IssuedSourceToken | null;
  onMade: (issued: IssuedSourceToken) => void;
  onStored: () => void;
  onChanged: (saved: ErrorSource) => void;
  onDeleted: (stayed: boolean) => void;
  reload: () => void;
  stillHere: () => () => boolean;
}) {
  const { api } = useSession();
  const saved = valuesOfSource(source, kind);
  const read = useReadNow(project.key, source.key, reload);
  const form = useSourceForm({
    projectKey: project.key,
    source,
    kind,
    onStale: reload,
    onSaved: (next, changed) => {
      onChanged(next);
      reload();
      if (kind?.pulls === true && changed.some((key) => key === 'services' || key.startsWith('settings.'))) {
        void read.read();
      }
    },
  });
  const arrived = useArrival(project.key, source.key, source.health === 'waiting' || fresh !== null);
  const health = shownHealth(source);
  const panel = panelOf(project, source, sourceStory(source, kind, nowIso(), read.reading), arrived);
  const broken = brokenValues(source, kind);
  const brokenRef = useRefusedFocus<HTMLDivElement>(Object.keys(broken).length > 0 ? source.key : null);

  const [readAtOnce] = useState(() => kind?.pulls === true && source.health === 'waiting' && source.enabled);
  const started = useRef(false);
  useEffect(() => {
    if (!readAtOnce || started.current) return;
    started.current = true;
    void read.read();
  }, [readAtOnce, read.read]);

  const flip = (enabled: boolean) =>
    switchSource(
      {
        api,
        projectKey: project.key,
        adopt: (next) => {
          form.adopt({ values: valuesOfSource(next, kind), revision: next.revision });
          onChanged(next);
          reload();
        },
        reload,
      },
      source,
      enabled,
    );

  const remove = async (revision: number): Promise<ChangeAnswer> => {
    const here = stillHere();
    const result = await api.deleteErrorSource(project.key, source.key, revision);
    if (result.ok) {
      const stayed = here();
      if (stayed) form.release();
      onDeleted(stayed);
      return { status: 'done', said: `${source.displayName} is deleted.` };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: `Not deleted. ${describeApiError(error)}`, again: true };
    reload();
    const current = error.kind === 'request_failed' ? error.detail?.currentSource : undefined;
    if (current === undefined) {
      return { status: 'failed', message: `Not deleted. ${describeSourceError(error)}`, again: false };
    }
    return { status: 'stale', by: changedByOf(error), mine: () => remove(current.revision), theirs: reload };
  };

  const actions = () => {
    if (!source.enabled) {
      return (
        <Button type="button" onClick={() => flip(true)}>
          Switch on
        </Button>
      );
    }
    if (kind?.pulls !== true || health === 'broken') return undefined;
    return (
      <Button
        type="button"
        variant="outline"
        loading={read.reading}
        onClick={() => void read.read()}
        data-testid="error-source-test"
      >
        {read.reading ? 'Reading' : 'Read now'}
      </Button>
    );
  };

  return (
    <SettingsPage
      name="Error sources"
      title={source.displayName}
      of={project.name}
      back={{ to: projectSettingsPath(project.key, 'sources'), label: 'Error sources' }}
      note={
        <>
          {source.kindLabel ?? kind?.label ?? source.kind}, key <code className="font-mono">{source.key}</code>
        </>
      }
      say={panel.say}
      sub={panel.sub}
      warn={panel.warn}
      warnings={[stale]}
      actions={actions()}
      wide={fresh !== null}
      testId="source-page"
    >
      <output className="sr-only">{arrived === null ? '' : ARRIVED}</output>
      <ReadResult view={read.view} />
      {fresh === null ? null : (
        <IssuedSourceBlock
          issued={fresh}
          source={{ key: source.key, name: source.displayName, enabled: source.enabled, values: saved }}
          kind={kind}
          onStored={onStored}
          onSwitchOn={() => flip(true)}
        />
      )}
      <div hidden={fresh !== null} className="mt-4 flex flex-col items-stretch gap-4.5">
        {kind?.heartbeat === true && (health === 'failing' || health === 'waiting') ? (
          <PasteLines title="Read its log where it runs">
            <CopyBlock value={COLLECTOR_LOG} label="the command" testId="collector-log" />
          </PasteLines>
        ) : null}
        {kind !== undefined && (kind.sourceTokens || kind.heartbeat) ? (
          <SourceTokens projectKey={project.key} source={source} kind={kind} onMade={onMade} onChanged={reload} />
        ) : null}
        {kind?.sourceTokens === true && kind.protocol === 'http' && (source.tokens ?? []).length > 0 ? (
          <Fold title="How to send errors">
            <SendWays address={pushUrl(window.location.origin)} token="<your token>" testId="source-ways" />
          </Fold>
        ) : null}
        <div ref={brokenRef}>
          <form
            ref={form.ref}
            noValidate
            onSubmit={form.submit}
            className="flex max-w-160 flex-col gap-5.5"
            data-testid="error-source-form"
            aria-label={`Error source ${source.key}`}
          >
            <SourceFields
              kind={kind}
              values={form.values}
              errors={{ ...unchanged(broken, form.values, saved), ...form.errors }}
              notes={{ ...problemNotes(source, kind, form.values, saved), ...theirNotes(form.theirs) }}
              environments={environments}
              adding={false}
              disabled={form.saving}
              onChange={form.set}
            />
            <button type="submit" hidden />
            <SaveBar changed={form.dirty} saving={form.saving} onSave={form.save} onDiscard={form.discard} />
          </form>
        </div>
        <SourceEnd
          projectKey={project.key}
          source={source}
          onSwitch={() => flip(!source.enabled)}
          onDelete={() => changeAtOnce(() => remove(source.revision))}
        />
      </div>
    </SettingsPage>
  );
}
