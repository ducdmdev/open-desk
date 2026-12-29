import type { ApiClient, ApiError, ApiToken, IssuedToken, Me } from '@web/api.ts';
import { ask, busy, done, failed, inTurn, settle } from '@web/bar.ts';
import { type ClientAccess, type ClientId, clientOfName, repositoryFile, signsInByBrowser } from '@web/client-lines.ts';
import { startingSentence } from '@web/client-names.ts';
import { ClientPicker, LimitWords, SignInLines, Waiting } from '@web/components/client-connect.tsx';
import { IssuedLines, TokenForm } from '@web/components/client-token.tsx';
import { ConnectedList } from '@web/components/connected-list.tsx';
import { LoadFailure, RefreshWarning } from '@web/components/feedback.tsx';
import { isolatedNames } from '@web/components/isolated-names.tsx';
import { Panel } from '@web/components/panel.tsx';
import { UnsavedGuard, useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  arrival,
  awaiting,
  type Connected,
  type Connections,
  connections,
  currentId,
  describeTokenError,
  endQuestion,
  following,
  keepIssued,
  type Lapsed,
  limitedProject,
  type PanelWords,
  type Pending,
  panelWords,
  projectNames,
  replaceToken,
} from '@web/connect-model.ts';
import { focusAfterRemoval } from '@web/focus-after-removal.ts';
import { nowIso } from '@web/format.ts';
import { useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { CopyScript } from '@web/ui/script-lines.tsx';
import { Say, Sub, Warn, Warnings } from '@web/ui/voice.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { useResource } from '@web/use-resource.ts';
import { useEffect, useRef, useState } from 'react';

const WAIT_MS = 2000;

type Choice = {
  client: ClientId;
  token: boolean;
  project: string | null;
  access: ClientAccess;
  everywhere: boolean;
};

const FIRST_CHOICE: Choice = {
  client: 'claude-code',
  token: false,
  project: null,
  access: 'work',
  everywhere: false,
};

const CHOICES = new WeakMap<ApiClient, Choice>();

function useChoice(api: ApiClient): [Choice, (next: Partial<Choice>) => void] {
  const [choice, setChoice] = useState(() => CHOICES.get(api) ?? FIRST_CHOICE);
  useEffect(() => {
    CHOICES.set(api, choice);
  }, [api, choice]);
  return [choice, (next) => setChoice((current) => ({ ...current, ...next }))];
}

function panelText(found: Connections | null, role: Me['role'], now: string) {
  return found === null ? null : <Says words={panelWords(found, role, now)} />;
}

function Says({ words }: { words: PanelWords }) {
  return (
    <>
      <Say>{isolatedNames(words.say)}</Say>
      <Sub data-testid="connect-rights">{words.sentences.join(' ')}</Sub>
      <Warnings>
        {words.warn === null ? null : <Warn data-testid="connect-warning">{isolatedNames(words.warn)}</Warn>}
      </Warnings>
    </>
  );
}

function SignInAgain({ lapsed, onCopy }: { lapsed: readonly Lapsed[]; onCopy: (client: ClientId) => void }) {
  return (
    <>
      <Heading>Sign in again</Heading>
      <div className="flex flex-col gap-3.5">
        {lapsed.map((entry, index) => (
          <CopyScript
            key={entry.key}
            text={entry.line}
            label={`What to run for ${entry.said}`}
            name="Copy line"
            quiet={index > 0}
            onCopy={() => onCopy(clientOfName(entry.name))}
            testId="sign-in-line"
          >
            Run it in a terminal. Your browser opens, and you allow it.
          </CopyScript>
        ))}
      </div>
    </>
  );
}

function TeamFile({ text }: { text: string }) {
  return (
    <Fold title="One file for a whole team">
      <p className="mb-2.5 max-w-[64ch] text-ink-quiet">
        Save it as .mcp.json in the repository root. It holds no secret: everybody sets DESK_MCP_TOKEN.
      </p>
      <CopyScript text={text} file quiet label="The file .mcp.json" name="Copy file" testId="team-file" />
    </Fold>
  );
}

function useEnding(onEnded: (entry: Connected, revoked: ApiToken) => void) {
  const { api } = useSession();
  const dismiss = useRef<(() => void) | null>(null);
  useEffect(() => () => dismiss.current?.(), []);
  const send = async (entry: Connected, refocus: () => void): Promise<void> => {
    busy(`Ending ${entry.said}`);
    const listed = await api.listTokens();
    const result = await api.revokeToken(listed.ok ? currentId(listed.data, entry) : entry.id);
    if (!result.ok) {
      refused(entry, result.error, refocus);
      return;
    }
    refocus();
    onEnded(entry, result.data);
    done(startingSentence(`${entry.said} stops at its next request.`));
  };
  const refused = (entry: Connected, error: ApiError, refocus: () => void) => {
    if (error.kind === 'unauthorized') {
      settle();
      return;
    }
    failed(startingSentence(`${entry.said} still works. ${describeTokenError(error)}`), {
      name: 'Try again',
      main: true,
      run: () => inTurn(() => void send(entry, refocus)),
    });
  };
  return (entry: Connected, from: HTMLElement) => {
    const refocus = focusAfterRemoval(from, '[data-testid="connected"] h2');
    dismiss.current = ask(
      endQuestion(entry),
      { name: 'End it', run: () => inTurn(() => void send(entry, refocus)) },
      { name: 'Keep it', main: true, escape: true, run: () => undefined },
    );
  };
}

function Connect() {
  const { api, me } = useSession();
  usePageTitle('Connect an AI client');
  const tokens = useResource(() => api.listTokens(), 'tokens');
  const projects = projectNames(useResource(() => api.projects(), 'connect-projects').resource);
  const [choice, choose] = useChoice(api);
  const [issued, setIssued] = useState<IssuedToken | null>(null);
  const [kept, setKept] = useState(false);
  const [making, setMaking] = useState(false);
  const [waited, setWaited] = useState<Pending | null>(null);
  const now = nowIso();
  const { resource } = tokens;
  const found: Connections | null = resource.state === 'ready' ? connections(resource.data, me, now, projects) : null;
  const used = found?.live.some((entry) => entry.id === issued?.token.id && entry.lastUsedAt !== null) ?? false;
  useUnsaved(making || (issued !== null && !kept && !used));
  const { client } = choice;
  const byToken = choice.token || !signsInByBrowser(client);
  const shown = { client, byToken, issued: issued?.token.id ?? null };
  const pending = waited === null || found === null ? null : following(waited, found.live, shown);
  const arrived = pending === null || found === null ? null : arrival(pending, found.live);
  useAutoRefresh({
    reload: tokens.reload,
    paused: !(arrived !== null && arrived.connected === null),
    intervalMs: WAIT_MS,
  });
  const end = useEnding((entry, revoked) => {
    setIssued((current) => keepIssued(current, entry.id));
    setWaited(null);
    tokens.update((current) => replaceToken(current, revoked));
    void tokens.reload();
  });

  const lapsed = found?.lapsed ?? [];
  const limits = {
    project: limitedProject(choice.project, projects),
    access: choice.access,
    everywhere: choice.everywhere,
  };
  const wait = (waitedFor: ClientId, from: { token?: string; again?: boolean } = {}) => {
    if (found === null) return;
    const { token = null, again = false } = from;
    setWaited({ ...awaiting(waitedFor, found.live, token), again });
  };
  const connectedBefore = (found?.live.some((entry) => entry.kind === 'client') ?? false) || lapsed.length > 0;

  return (
    <div className="flex max-w-206 flex-col gap-11" data-testid="connect-page">
      <Panel>
        {resource.state === 'error' && resource.error.kind !== 'unauthorized' ? (
          <LoadFailure
            what="Your AI clients"
            error={resource.error}
            onRetry={() => void tokens.reload()}
            testId="tokens-error"
          />
        ) : (
          panelText(found, me.role, now)
        )}
      </Panel>
      {lapsed.length === 0 ? null : (
        <section>
          <SignInAgain lapsed={lapsed} onCopy={(entry) => wait(entry, { again: true })} />
          <Waiting client={pending?.client ?? null} arrival={arrived} />
        </section>
      )}
      <section>
        <Heading>{connectedBefore ? 'Connect another AI client' : 'Connect an AI client'}</Heading>
        <div className="flex flex-col gap-3.5">
          <ClientPicker value={client} onChange={(next) => choose({ client: next })} />
          {byToken && issued !== null ? (
            <IssuedLines
              client={client}
              limits={limits}
              issued={issued}
              onCopied={() => {
                setKept(true);
                if (waited?.token !== issued.token.id) wait(client, { token: issued.token.id });
              }}
              onStored={() => setIssued(null)}
            />
          ) : null}
          {byToken && issued === null ? (
            <TokenForm
              key={client}
              client={client}
              reads={limits.access === 'read'}
              admin={canAdminister(me)}
              onMaking={setMaking}
              onMade={(token) => {
                setKept(false);
                setIssued(token);
                wait(client, { token: token.token.id });
                void tokens.reload();
              }}
            />
          ) : null}
          {!byToken && signsInByBrowser(client) ? (
            <SignInLines client={client} limits={limits} quiet={lapsed.length > 0} onCopy={() => wait(client)} />
          ) : null}
        </div>
        <Waiting client={lapsed.length > 0 ? null : (pending?.client ?? null)} arrival={arrived} />
        <LimitWords client={client} limits={limits} projects={projects} onChange={choose} />
        {signsInByBrowser(client) ? (
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-ink-quiet">
            {choice.token ? null : 'No browser there, or a script?'}
            <Button variant="text" onClick={() => choose({ token: !choice.token })} data-testid="use-token">
              {choice.token ? 'Sign in instead' : 'Use a token'}
            </Button>
          </p>
        ) : null}
        {client === 'other' || client === 'claude-code' ? (
          <TeamFile text={repositoryFile(window.location.origin, limits)} />
        ) : null}
      </section>
      {found === null ? null : (
        <>
          {resource.state === 'ready' ? (
            <RefreshWarning error={resource.refreshError} testId="tokens-refresh-error" />
          ) : null}
          <ConnectedList live={found.live} ended={found.ended} onEnd={end} />
        </>
      )}
    </div>
  );
}

export function ConnectPage() {
  return (
    <UnsavedGuard question="You never see this token again. Leave?">
      <Connect />
    </UnsavedGuard>
  );
}
