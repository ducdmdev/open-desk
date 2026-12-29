import type {
  ErrorSourceList,
  IssuedSourceToken,
  ListedErrorSource,
  ProjectView,
  SetupState,
  SourceKindView,
} from '@web/api.ts';
import { ErrorPanel } from '@web/components/feedback.tsx';
import { GuideClient } from '@web/components/guide-client.tsx';
import { GuideProgram } from '@web/components/guide-program.tsx';
import { GuideSource } from '@web/components/guide-source.tsx';
import { GuideSteps } from '@web/components/guide-steps.tsx';
import { NewProjectForm, useNewProject } from '@web/components/new-project-form.tsx';
import type { CreatedSource } from '@web/components/new-source-form.tsx';
import { Panel } from '@web/components/panel.tsx';
import { StillToAdd } from '@web/components/still-to-add.tsx';
import { UnsavedGuard, useUnsaved } from '@web/components/unsaved-guard.tsx';
import { shownHealth } from '@web/error-sources-model.ts';
import {
  canStillAdd,
  guideSteps,
  headline,
  reachOf,
  stageOf,
  stillToAdd,
  TOKEN_QUESTION,
} from '@web/first-run-model.ts';
import { nowIso } from '@web/format.ts';
import { glue } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { newsPath } from '@web/ticket-key.ts';
import { headlineText } from '@web/today-model.ts';
import { lately } from '@web/today-words.ts';
import { Button } from '@web/ui/button.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Row, Rows } from '@web/ui/row.tsx';
import { Say, Sub } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { focusingHeading, useViewFocus } from '@web/use-page-focus.ts';
import { usePutAway } from '@web/use-put-away.ts';
import { useResource } from '@web/use-resource.ts';
import { useStoreRead } from '@web/use-store-read.ts';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';

const POLL_MS = 2_000;

type SourceRef = NonNullable<SetupState['source']>;

type Fresh = { key: string; issued: IssuedSourceToken };

function listedAs({ source, issued }: CreatedSource): ListedErrorSource {
  if (issued === null) return { ...source, health: 'waiting', tokens: [] };
  const { id, prefix, createdAt, expiresAt, lastUsedAt } = issued;
  return { ...source, health: 'waiting', tokens: [{ id, prefix, createdAt, expiresAt, lastUsedAt }] };
}

function refOf(made: CreatedSource | null, found: SourceRef | null): SourceRef | null {
  return made === null ? found : { project: made.source.project, key: made.source.key, kind: made.kind.kind };
}

function useProject(key: string | null, created: ProjectView | null) {
  const { api } = useSession();
  const { resource } = useResource(() => api.projects(), `guide-projects:${key ?? ''}`);
  const projects = resource.state === 'ready' ? resource.data.projects : [];
  const view = projects.find((project) => project.key === key) ?? (created?.key === key ? created : null);
  return { projects, view };
}

function useGuideSource(listed: string | null, ref: SourceRef | null, made: CreatedSource | null) {
  const { api } = useSession();
  const sources = useResource<ErrorSourceList | null>(
    () => (listed === null ? Promise.resolve({ ok: true, data: null }) : api.errorSources(listed)),
    `guide-sources:${listed ?? ''}`,
  );
  const list = sources.resource.state === 'ready' ? sources.resource.data : null;
  const ours = made !== null && made.source.key === ref?.key ? made : null;
  const found = list?.errorSources.find((source) => source.key === ref?.key);
  const source = found ?? (ours === null ? null : listedAs(ours));
  const kind: SourceKindView | null = list?.kinds.find((entry) => entry.kind === ref?.kind) ?? ours?.kind ?? null;
  return { sources, list, source, kind };
}

type Sources = ReturnType<typeof useGuideSource>['sources'];

function Loaded({ sources, children }: { sources: Sources; children: ReactNode }) {
  if (sources.resource.state === 'loading') return <Wait rows={4} />;
  if (sources.resource.state === 'error') {
    return (
      <ErrorPanel
        title="The error sources could not be loaded"
        error={sources.resource.error}
        onRetry={focusingHeading(() => void sources.reload())}
        testId="guide-sources-error"
      />
    );
  }
  return children;
}

function Unreadable({ project }: { project: string }) {
  return (
    <p className="text-ink-quiet">
      Open the{' '}
      <Link to={projectSettingsPath(project, 'sources')} className="text-accent-ink underline underline-offset-4">
        error sources
      </Link>{' '}
      of {project}.
    </p>
  );
}

function FirstProject({ onCreated }: { onCreated: (project: ProjectView) => void }) {
  const form = useNewProject({ asDefault: true, replaceStart: true, page: 'Today', onCreated });
  return (
    <section data-testid="guide-project">
      <Heading className="mb-4">Your first project</Heading>
      <NewProjectForm form={form} focused folded />
    </section>
  );
}

function FirstTicketRow({ ticket }: { ticket: NonNullable<SetupState['firstTicket']> }) {
  const { api } = useSession();
  const { resource } = useResource(() => api.getTicket(ticket.key), `guide-ticket:${ticket.key}`);
  const found = resource.state === 'ready' ? resource.data : null;
  return (
    <section aria-label="Your first ticket">
      <Heading>Your first ticket</Heading>
      <Rows>
        <Row
          data-testid="first-ticket"
          title={glue(found === null ? ticket.title : headlineText(found))}
          to={newsPath(ticket.key)}
          meta={
            <>
              <span>{ticket.key}</span>
              {found === null ? null : <span>{found.status.name}</span>}
            </>
          }
        >
          {found === null ? undefined : <p>{lately(found, nowIso())}</p>}
        </Row>
      </Rows>
    </section>
  );
}

function useLeaveOnReturn(leave: boolean, onLeave: () => void): void {
  const { key } = useLocation();
  const shown = useRef(key);
  useEffect(() => {
    if (shown.current === key) return;
    shown.current = key;
    if (leave) onLeave();
  }, [key, leave, onLeave]);
}

function Guide({ initial, onClosed, onLeave }: { initial: SetupState; onClosed: () => void; onLeave: () => void }) {
  const { api } = useSession();
  const { resource, reload } = useResource(() => api.setup(), 'first-run');
  useAutoRefresh({ reload, paused: false, intervalMs: POLL_MS });
  const setup = resource.state === 'ready' ? resource.data : initial;

  const [created, setCreated] = useState<ProjectView | null>(null);
  const [made, setMade] = useState<CreatedSource | null>(null);
  const [fresh, setFresh] = useState<Fresh | null>(null);
  const [clientNeeded, setClientNeeded] = useState(false);

  const ref = refOf(made, setup.source);
  const projectKey = ref?.project ?? setup.project?.key ?? created?.key ?? null;
  const { projects, view } = useProject(projectKey, created);
  const { sources, list, source, kind } = useGuideSource(projectKey, ref, made);

  const arrived = setup.firstTicket !== null;
  if (arrived && !setup.aiClientUsed && !clientNeeded) setClientNeeded(true);
  const held = fresh !== null && fresh.key === ref?.key ? fresh.issued : null;
  useUnsaved(held !== null, TOKEN_QUESTION);

  const wanted =
    !arrived &&
    kind?.pulls === true &&
    source !== null &&
    source.enabled &&
    source.health !== 'broken' &&
    source.health !== 'unknown';
  const read = useStoreRead(ref?.project ?? null, ref?.key ?? null, wanted, () => void sources.reload());
  const reach =
    source === null || kind === null
      ? 'works'
      : reachOf({
          pulls: kind.pulls,
          health: shownHealth(source),
          failed: read.view?.failed ?? null,
          reading: read.reading,
          holding: held !== null,
        });

  const stage = stageOf({
    project: projectKey !== null,
    source: ref !== null,
    arrived,
    aiClientUsed: setup.aiClientUsed,
  });
  const name = view?.name ?? setup.project?.name ?? projectKey;
  const steps = guideSteps({
    stage,
    reach,
    project: projectKey === null || name === null ? null : { key: projectKey, name },
    source: ref === null ? null : { project: ref.project, key: ref.key, name: source?.displayName ?? ref.key },
    ticket: setup.firstTicket,
  });
  const extras = stillToAdd({
    project: projectKey,
    connected: ref !== null,
    have: setup.have,
    aiClientUsed: clientNeeded ? null : setup.aiClientUsed,
  });

  useAutoRefresh({
    reload: sources.reload,
    paused: ref === null || (stage !== 'error' && held === null),
    intervalMs: POLL_MS,
  });
  useLeaveOnReturn(arrived && held === null, onLeave);
  useViewFocus(stage === 'project' || stage === 'program' ? stage : 'errors');
  const putAway = usePutAway(onClosed);

  const sourcePart = ref !== null && (stage === 'error' || held !== null);
  const deciding = stage === 'error' && made === null && sources.resource.state === 'loading';

  return (
    <>
      <Panel>
        {deciding ? null : (
          <>
            <Say>{headline(stage, reach)}</Say>
            {stage === 'done' && extras.length > 0 ? (
              <Sub>{canStillAdd(extras.length)}</Sub>
            ) : (
              <GuideSteps steps={steps} />
            )}
            <p className="mt-5.5 max-tablet:mt-2.5">
              <Button
                type="button"
                variant="text"
                className="on-deep:text-deep-quiet"
                onClick={(event) => putAway(event.currentTarget, held !== null)}
                data-testid="guide-close"
              >
                Do not show this again
              </Button>
            </p>
          </>
        )}
      </Panel>
      <div className="flex max-w-180 flex-col gap-11 max-tablet:gap-8" data-testid="first-run">
        <output className="sr-only">{arrived ? 'Your first error is in.' : ''}</output>
        {setup.firstTicket === null ? null : <FirstTicketRow ticket={setup.firstTicket} />}
        {stage === 'project' ? <FirstProject onCreated={setCreated} /> : null}
        {stage === 'program' ? (
          <Loaded sources={sources}>
            {view === null || list === null ? (
              <Wait rows={4} />
            ) : (
              <GuideProgram
                project={view}
                list={list}
                onMade={(next) => {
                  setMade(next);
                  if (next.issued !== null) setFresh({ key: next.source.key, issued: next.issued });
                  void sources.reload();
                  void reload();
                }}
                reload={() => {
                  void sources.reload();
                  void reload();
                }}
              />
            )}
          </Loaded>
        ) : null}
        {sourcePart ? (
          source === null || kind === null ? (
            <Loaded sources={sources}>
              <Unreadable project={ref.project} />
            </Loaded>
          ) : (
            <GuideSource
              key={source.key}
              project={ref.project}
              source={source}
              kind={kind}
              reach={reach}
              read={read}
              held={held}
              arrived={arrived}
              aiClientUsed={setup.aiClientUsed}
              onHeld={(issued) => setFresh({ key: source.key, issued })}
              onStored={() => setFresh(null)}
              onSaved={(saved) =>
                sources.update((now) =>
                  now === null
                    ? now
                    : {
                        ...now,
                        errorSources: now.errorSources.map((entry) =>
                          entry.key === saved.key ? { ...entry, ...saved } : entry,
                        ),
                      },
                )
              }
              reload={() => void sources.reload()}
            />
          )
        ) : null}
        {clientNeeded ? <GuideClient projects={projects} used={setup.aiClientUsed} /> : null}
        {arrived ? <StillToAdd extras={extras} main={!clientNeeded && held === null} /> : null}
      </div>
    </>
  );
}

export function FirstRunGuide({
  initial,
  onClosed,
  onLeave,
}: {
  initial: SetupState;
  onClosed: () => void;
  onLeave: () => void;
}) {
  return (
    <UnsavedGuard>
      <Guide initial={initial} onClosed={onClosed} onLeave={onLeave} />
    </UnsavedGuard>
  );
}
