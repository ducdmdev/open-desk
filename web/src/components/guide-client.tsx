import type { IssuedToken } from '@web/api.ts';
import { REFRESH_INTERVAL_MS } from '@web/auto-refresh.ts';
import { type ClientId, type Limits, signsInByBrowser } from '@web/client-lines.ts';
import { startingSentence } from '@web/client-names.ts';
import { ClientPicker, SignInLines, Waiting } from '@web/components/client-connect.tsx';
import { IssuedLines, TokenForm } from '@web/components/client-token.tsx';
import { ErrorPanel } from '@web/components/feedback.tsx';
import { isolatedNames } from '@web/components/isolated-names.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import { arrival, connections, describeTokenError, type ProjectName } from '@web/connect-model.ts';
import { TOKEN_QUESTION } from '@web/first-run-model.ts';
import { nowIso } from '@web/format.ts';
import { useSession } from '@web/session.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { focusingNear, sectionHeading } from '@web/use-page-focus.ts';
import { useResource } from '@web/use-resource.ts';
import { useEffect, useState } from 'react';

const WAIT_MS = 2_000;

const LIMITS: Limits = { project: null, access: 'work', everywhere: false };

const ASK_IT = 'Ask it: “What needs me on the desk?”';

export function GuideClient({ projects, used }: { projects: readonly ProjectName[]; used: boolean }) {
  const { api, me } = useSession();
  const tokens = useResource(() => api.listTokens(), 'guide-tokens');
  const [client, setClient] = useState<ClientId>('claude-code');
  const [issued, setIssued] = useState<IssuedToken | null>(null);
  const [kept, setKept] = useState(false);
  const [making, setMaking] = useState(false);
  const [before, setBefore] = useState<readonly string[] | null>(null);
  useUnsaved(making || (issued !== null && !kept), TOKEN_QUESTION);

  const { resource } = tokens;
  const live = resource.state === 'ready' ? connections(resource.data, me, nowIso(), projects).live : null;
  if (live !== null && before === null) setBefore(live.map((entry) => entry.key));
  const waited = live === null || before === null ? null : arrival({ client, before }, live);
  const connected = waited?.connected ?? live?.find((entry) => entry.kind === 'client')?.said ?? null;
  const { reload } = tokens;
  useEffect(() => {
    if (used) void reload();
  }, [used, reload]);
  useAutoRefresh({ reload, paused: connected !== null, intervalMs: used ? REFRESH_INTERVAL_MS : WAIT_MS });

  const lines = () => {
    if (signsInByBrowser(client)) {
      return <SignInLines client={client} limits={LIMITS} onCopy={() => undefined} />;
    }
    if (issued === null) {
      return (
        <TokenForm
          client={client}
          reads={false}
          admin
          onMaking={setMaking}
          onMade={(made) => {
            setKept(false);
            setIssued(made);
            void tokens.reload();
          }}
        />
      );
    }
    return (
      <IssuedLines
        client={client}
        limits={LIMITS}
        issued={issued}
        onCopied={() => setKept(true)}
        onStored={() => setIssued(null)}
      />
    );
  };

  const body = () => {
    if (connected !== null || used) {
      return (
        <output className="block">
          <Hint tone="good">
            {isolatedNames(startingSentence(`${connected ?? 'Your AI client'} is connected.`))} {ASK_IT}
          </Hint>
        </output>
      );
    }
    if (resource.state === 'loading') return <Wait rows={3} />;
    if (resource.state === 'error') {
      return (
        <ErrorPanel
          title="Your AI clients could not be loaded."
          error={resource.error}
          onRetry={focusingNear(sectionHeading, () => void tokens.reload())}
          testId="guide-client-error"
          describe={describeTokenError}
        />
      );
    }
    return (
      <div className="flex flex-col gap-3.5">
        <ClientPicker value={client} onChange={setClient} />
        {lines()}
        <Waiting client={signsInByBrowser(client) || issued !== null ? client : null} arrival={waited} />
      </div>
    );
  };

  return (
    <section aria-label="Your AI client" data-testid="guide-client">
      <Heading>Connect your AI client</Heading>
      {body()}
    </section>
  );
}
