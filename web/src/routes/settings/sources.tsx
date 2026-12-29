import type { ErrorSource, ErrorSourceList, IssuedSourceToken, ListedErrorSource, SourceKindView } from '@web/api.ts';
import { REFRESH_INTERVAL_MS } from '@web/auto-refresh.ts';
import { done, failed } from '@web/bar.ts';
import { type CreatedSource, NewSourceForm } from '@web/components/new-source-form.tsx';
import { type LoadedProject, ProjectPage } from '@web/components/project-page.tsx';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { type ListActions, SourceList } from '@web/components/source-list.tsx';
import { SourceOffers } from '@web/components/source-offers.tsx';
import { SourcePage } from '@web/components/source-page.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  describeSourceError,
  newSourcePath,
  type PanelWarning,
  readWhy,
  sourcePath,
  sourcesPanel,
  sourceViewOf,
} from '@web/error-sources-model.ts';
import { TOKEN_QUESTION } from '@web/first-run-model.ts';
import { nowIso } from '@web/format.ts';
import { useSession } from '@web/session.tsx';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { nextWords } from '@web/source-form-model.ts';
import { switchSource } from '@web/source-switch.ts';
import { linkButtonStyle } from '@web/ui/button.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useViewFocus } from '@web/use-page-focus.ts';
import { useResource } from '@web/use-resource.ts';
import { useSettingsData } from '@web/use-settings-data.ts';
import { useStillHere } from '@web/use-still-here.ts';
import { Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';

const WAITING_POLL_MS = 3_000;

const NAME = 'Error sources';

type Fresh = { key: string; issued: IssuedSourceToken };

function useForgetToken(fresh: Fresh | null, showing: boolean, forget: () => void): void {
  const shown = useRef<Fresh | null>(null);
  useEffect(() => {
    if (showing) shown.current = fresh;
    else if (fresh !== null && shown.current === fresh) forget();
  }, [fresh, showing, forget]);
}

function listedAs(source: ErrorSource, issued: IssuedSourceToken | null): ListedErrorSource {
  if (issued === null) return { ...source, health: 'waiting' };
  const { id, prefix, createdAt, expiresAt, lastUsedAt } = issued;
  return { ...source, health: 'waiting', tokens: [{ id, prefix, createdAt, expiresAt, lastUsedAt }] };
}

function withSource(list: ErrorSourceList, added: ListedErrorSource): ErrorSourceList {
  const others = list.errorSources.filter((source) => source.key !== added.key);
  return { ...list, errorSources: [...others, added].sort((left, right) => left.key.localeCompare(right.key)) };
}

function Warning({ warning, project }: { warning: PanelWarning; project: string }) {
  if (warning.about === 'reading') return <>This desk reads no stores now.</>;
  if (warning.about === 'limit') {
    return (
      <>
        New kinds of error {warning.waits ? 'wait' : 'are refused'}.{' '}
        <Link to={projectSettingsPath(project, 'ignored')} className={SAID}>
          An ignore rule
        </Link>{' '}
        can drop the noise.
      </>
    );
  }
  return (
    <>
      {warning.before}
      <Link to={sourcePath(project, warning.key)} className={SAID}>
        {warning.name}
      </Link>
      {warning.after}
    </>
  );
}

type Data = ReturnType<typeof useSettingsData<ErrorSourceList>>;

function useListActions(projectKey: string, data: Data, onToken: (fresh: Fresh) => void): ListActions {
  const { api } = useSession();
  const navigate = useNavigate();
  const stillHere = useStillHere();
  const [making, setMaking] = useState(false);
  const release = useUnsaved(making, TOKEN_QUESTION);
  const reload = () => void data.reload();
  return {
    onSwitchOn: (source) =>
      switchSource(
        {
          api,
          projectKey,
          adopt: (saved) => {
            data.update((list) => ({
              ...list,
              errorSources: list.errorSources.map((held) => (held.key === saved.key ? { ...held, ...saved } : held)),
            }));
            reload();
          },
          reload,
        },
        source,
        true,
      ),
    onRead: async (source) => {
      const result = await api.testErrorSource(projectKey, source.key);
      reload();
      const open = { name: 'Edit it', main: true, run: () => void navigate(sourcePath(projectKey, source.key)) };
      if (!result.ok) {
        if (result.error.kind !== 'unauthorized') {
          failed(`${source.displayName}: ${describeSourceError(result.error)}`, open);
        }
        return;
      }
      const broke = result.data.sources.find((report) => report.status === 'error' || report.failed > 0);
      if (broke === undefined && result.data.sources.length > 0) {
        done(`${source.displayName} works again.`);
        return;
      }
      const why = broke?.error == null ? 'not read' : readWhy(broke.error).words;
      failed(`${source.displayName}: ${why}.`, open);
    },
    onMakeToken: async (source) => {
      const here = stillHere();
      setMaking(true);
      const result = await api.createSourceToken(projectKey, source.key, null, false);
      setMaking(false);
      if (result.ok) {
        onToken({ key: source.key, issued: result.data });
        if (here()) {
          release();
          void navigate(sourcePath(projectKey, source.key));
        }
        reload();
        return;
      }
      if (result.error.kind !== 'unauthorized') {
        failed(`${source.displayName}: ${describeSourceError(result.error)}`);
        reload();
      }
    },
  };
}

function Sources({ project, stale: projectStale }: LoadedProject) {
  const { api } = useSession();
  const navigate = useNavigate();
  const stillHere = useStillHere();
  const [params] = useSearchParams();
  const view = sourceViewOf(params);
  const data = useSettingsData(() => api.errorSources(project.key), `error-sources:${project.key}`);
  const environments = useResource(() => api.projectEnvironments(project.key), `source-environments:${project.key}`);
  const [fresh, setFresh] = useState<Fresh | null>(null);
  const names = useRef(new Map<string, string>());
  const { resource } = data;
  const sources = resource.state === 'ready' ? resource.data.errorSources : [];
  for (const source of sources) names.current.set(source.key, source.displayName);
  const waiting = sources.some((source) => source.health === 'waiting');
  useAutoRefresh({
    reload: data.reload,
    paused: resource.state === 'error',
    intervalMs: waiting ? WAITING_POLL_MS : REFRESH_INTERVAL_MS,
  });
  const showing =
    fresh !== null &&
    view.at === 'source' &&
    view.key === fresh.key &&
    sources.some((source) => source.key === fresh.key);
  useUnsaved(showing, TOKEN_QUESTION);
  useForgetToken(fresh, showing, () => setFresh(null));
  useViewFocus(params.toString());
  const actions = useListActions(project.key, data, setFresh);

  if (resource.state === 'loading') return <SettingsWait testId="error-sources-loading" />;
  if (resource.state === 'error') {
    return (
      <SettingsFailed
        name={NAME}
        error={resource.error}
        onRetry={() => void data.reload()}
        testId="error-sources-error"
      />
    );
  }

  const { kinds } = resource.data;
  const stale = projectStale ?? data.stale;
  const listPath = projectSettingsPath(project.key, 'sources');
  const back = { to: listPath, label: NAME };
  const listed =
    environments.resource.state === 'ready'
      ? environments.resource.data.environments.map((environment) => environment.key)
      : [];

  if (view.at === 'source') {
    const source = sources.find((found) => found.key === view.key);
    if (source === undefined) {
      const name = names.current.get(view.key);
      return (
        <SettingsPage
          name={NAME}
          of={project.name}
          say={name === undefined ? `There is no error source ${view.key}.` : `${name} is gone.`}
          sub={name === undefined ? null : 'Somebody deleted it.'}
          warnings={[stale]}
          back={back}
          testId="source-gone"
        >
          {null}
        </SettingsPage>
      );
    }
    const kind = kinds.find((candidate) => candidate.kind === source.kind);
    return (
      <SourcePage
        key={`${source.key}:${source.kind}`}
        project={project}
        source={source}
        kind={kind}
        environments={listed}
        stale={stale}
        fresh={showing ? fresh.issued : null}
        onMade={(issued) => setFresh({ key: source.key, issued })}
        onStored={() => {
          setFresh(null);
          window.requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="panel"] h1')?.focus());
        }}
        onChanged={(saved) =>
          data.update((list) => ({
            ...list,
            errorSources: list.errorSources.map((held) => (held.key === saved.key ? { ...held, ...saved } : held)),
          }))
        }
        stillHere={stillHere}
        onDeleted={(stayed) => {
          names.current.delete(source.key);
          if (stayed) void navigate(listPath, { replace: true });
          data.update((list) => ({
            ...list,
            errorSources: list.errorSources.filter((held) => held.key !== source.key),
            retiredKeys: [...(list.retiredKeys ?? []), source.key],
          }));
          void data.reload();
        }}
        reload={() => void data.reload()}
      />
    );
  }

  const chosen: SourceKindView | undefined =
    view.at === 'new' ? kinds.find((candidate) => candidate.kind === view.kind) : undefined;

  if (chosen !== undefined) {
    const created = ({ source, issued }: CreatedSource, stayed: boolean) => {
      data.update((list) => withSource(list, listedAs(source, issued)));
      if (issued !== null) setFresh({ key: source.key, issued });
      if (stayed) void navigate(sourcePath(project.key, source.key), { replace: true });
      void data.reload();
    };
    return (
      <SettingsPage
        name={NAME}
        heading={chosen.offer ?? chosen.label}
        of={project.name}
        say={`${project.name} gets an error source.`}
        sub={nextWords(chosen)}
        warnings={[stale]}
        back={{ to: newSourcePath(project.key), label: 'What do you have?' }}
        testId="new-source"
      >
        <NewSourceForm
          key={chosen.kind}
          project={project}
          kind={chosen}
          existing={sources}
          retired={resource.data.retiredKeys ?? []}
          environments={listed}
          onCreated={created}
          cancel={{ name: 'Cancel', run: () => void navigate(listPath) }}
        />
      </SettingsPage>
    );
  }

  const none = sources.length === 0;
  if (none || view.at !== 'list') {
    return (
      <SettingsPage
        name={NAME}
        heading={none ? 'What do you have?' : 'Add error source'}
        of={project.name}
        say={none ? `No error reaches ${project.name} yet.` : 'What do you have?'}
        warnings={[stale]}
        back={none ? undefined : back}
        testId="error-sources-editor"
      >
        <div data-testid={none ? 'error-sources-empty' : 'error-sources-offers'}>
          <SourceOffers kinds={kinds} onChoose={(kind) => void navigate(newSourcePath(project.key, kind.kind))} />
        </div>
      </SettingsPage>
    );
  }

  const panel = sourcesPanel(sources, kinds, nowIso());
  return (
    <SettingsPage
      name={NAME}
      of={project.name}
      say={panel.say}
      warn={panel.warn === null ? null : <Warning warning={panel.warn} project={project.key} />}
      warnings={[stale]}
      actions={
        <Link to={newSourcePath(project.key)} className={linkButtonStyle('default')} data-testid="error-sources-add">
          <Plus className="size-4" aria-hidden />
          Add error source
        </Link>
      }
      wide
      testId="error-sources-editor"
    >
      <SourceList project={project} sources={sources} kinds={kinds} environments={listed} actions={actions} />
    </SettingsPage>
  );
}

export function ProjectSourcesPage() {
  return <ProjectPage panelShowsStale>{(loaded) => <Sources {...loaded} />}</ProjectPage>;
}
