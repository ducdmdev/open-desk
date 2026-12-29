import type { ListedErrorSource, ProjectView, SourceKindView } from '@web/api.ts';
import {
  endingSentence,
  ignoringNow,
  isPublic,
  shownHealth,
  sourcePath,
  sourceStanding,
  type Tone,
} from '@web/error-sources-model.ts';
import { nowIso } from '@web/format.ts';
import { count } from '@web/say.ts';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { Row, RowLink, Rows } from '@web/ui/row.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useState } from 'react';
import { Link } from 'react-router';

const TONES: Record<Tone, string> = { calm: '', warning: 'text-warning-ink', danger: 'text-danger-ink' };

export type ListActions = {
  onSwitchOn: (source: ListedErrorSource) => void;
  onRead: (source: ListedErrorSource) => Promise<void>;
  onMakeToken: (source: ListedErrorSource) => Promise<void>;
};

export function DroppedSentence({ project, source }: { project: string; source: ListedErrorSource }) {
  const dropped = ignoringNow(source);
  if (dropped === null) return null;
  const reports = count(dropped.count, 'report');
  if (dropped.reason === 'level') return <span>{reports} had a level below error.</span>;
  return (
    <span>
      <Link to={projectSettingsPath(project, 'ignored')} className={SAID} data-testid="error-source-rules">
        A rule
      </Link>{' '}
      dropped {reports}.
    </span>
  );
}

function Busy({ name, label, idle, run }: { name: string; label: string; idle: string; run: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const press = async () => {
    setBusy(true);
    await run();
    setBusy(false);
  };
  return (
    <Button type="button" variant="outline" loading={busy} onClick={() => void press()}>
      {busy ? label : idle}
      <span className="sr-only"> {name}</span>
    </Button>
  );
}

function Deed({
  project,
  source,
  kind,
  actions,
}: {
  project: string;
  source: ListedErrorSource;
  kind: SourceKindView | undefined;
  actions: ListActions;
}) {
  const health = shownHealth(source);
  const name = source.displayName;
  if (health === 'off') {
    return (
      <Button type="button" variant="outline" onClick={() => actions.onSwitchOn(source)}>
        Switch on<span className="sr-only"> {name}</span>
      </Button>
    );
  }
  if (health === 'failing' && kind?.pulls === true) {
    return <Busy name={name} idle="Read now" label="Reading" run={() => actions.onRead(source)} />;
  }
  if (health === 'no_token') {
    return <Busy name={name} idle="Make token" label="Making" run={() => actions.onMakeToken(source)} />;
  }
  if (health === 'broken') {
    return (
      <Link to={sourcePath(project, source.key)} className={linkButtonStyle('outline')}>
        Correct it<span className="sr-only"> {name}</span>
      </Link>
    );
  }
  return (
    <RowLink to={sourcePath(project, source.key)}>
      Edit<span className="sr-only"> {name}</span>
    </RowLink>
  );
}

function SourceRow({
  project,
  source,
  kind,
  environmentKnown,
  actions,
}: {
  project: ProjectView;
  source: ListedErrorSource;
  kind: SourceKindView | undefined;
  environmentKnown: boolean;
  actions: ListActions;
}) {
  const now = nowIso();
  const standing = sourceStanding(source, kind, now);
  const health = shownHealth(source);
  const ending = health === 'off' || health === 'no_token' ? null : endingSentence(source.tokens ?? [], now);
  return (
    <Row
      className="wrap-anywhere"
      data-testid="error-source-row"
      data-key={source.key}
      title={source.displayName}
      to={sourcePath(project.key, source.key)}
      meta={
        <>
          <span data-testid="error-source-row-kind">{source.kindLabel ?? kind?.label ?? source.kind}</span>
          <span data-testid="error-source-row-environment">{source.environment}</span>
          {isPublic(source) ? <span>public token</span> : null}
        </>
      }
      actions={<Deed project={project.key} source={source} kind={kind} actions={actions} />}
    >
      <p data-testid="error-source-row-health" data-tone={standing.tone}>
        <span className={TONES[standing.tone]}>{standing.text}</span>{' '}
        <DroppedSentence project={project.key} source={source} />
      </p>
      {ending === null ? null : (
        <p className="text-warning-ink" data-testid="error-source-row-ending">
          {ending}
        </p>
      )}
      {environmentKnown ? null : (
        <p data-testid="error-source-row-unfollowed">
          <span className="text-warning-ink">
            No environment is called {source.environment}. Fixes are not followed there.
          </span>{' '}
          <Link to={projectSettingsPath(project.key, 'environments')} className={SAID}>
            Environments
          </Link>
        </p>
      )}
    </Row>
  );
}

export function SourceList({
  project,
  sources,
  kinds,
  environments,
  actions,
}: {
  project: ProjectView;
  sources: readonly ListedErrorSource[];
  kinds: readonly SourceKindView[];
  environments: readonly string[];
  actions: ListActions;
}) {
  return (
    <Rows aria-label="Error sources">
      {sources.map((source) => (
        <SourceRow
          key={source.key}
          project={project}
          source={source}
          kind={kinds.find((candidate) => candidate.kind === source.kind)}
          environmentKnown={environments.length === 0 || environments.includes(source.environment)}
          actions={actions}
        />
      ))}
    </Rows>
  );
}
