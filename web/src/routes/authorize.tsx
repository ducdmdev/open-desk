import type { OAuthAuthorization, OAuthDecision } from '@web/api.ts';
import {
  type Answered,
  answered,
  consentWords,
  MISSING_REQUEST,
  notSent,
  REQUEST_PARAM,
  type Refusal,
  refusalOf,
  requestTokenFrom,
  retryable,
} from '@web/authorize-model.ts';
import { quotedName } from '@web/client-names.ts';
import { DOOR_BUTTON, Door, DoorDeeds, DoorLoading, DoorMore, DoorUnanswered } from '@web/components/door.tsx';
import { isolatedNames } from '@web/components/isolated-names.tsx';
import { useLeave } from '@web/leave.ts';
import { besideTryAgain, clock } from '@web/say.ts';
import { useApi } from '@web/session.tsx';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { useDoorSession } from '@web/use-door-session.ts';
import { focusingNear } from '@web/use-page-focus.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { useResource } from '@web/use-resource.ts';
import { TriangleAlert } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router';

type Phase =
  | { kind: 'ready' }
  | { kind: 'sending'; decision: OAuthDecision }
  | { kind: 'failed'; decision: OAuthDecision; text: string }
  | { kind: 'stopped'; refusal: Refusal }
  | { kind: 'done'; outcome: Answered };

function Stop({ refusal, testId }: { refusal: Refusal; testId: string }) {
  return (
    <Door answers testId="authorize-page" say={<span data-testid={testId}>{refusal.say}</span>}>
      <DoorMore>{refusal.more}</DoorMore>
    </Door>
  );
}

function Fact({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[11.875rem_minmax(0,1fr)] gap-x-5 border-t-[1.5px] border-deep-line py-3 last:border-b-[1.5px] max-tablet:grid-cols-1 max-tablet:py-2.5">
      <dt className="text-deep-quiet">{label}</dt>
      <dd className="min-w-0 wrap-anywhere" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <span className="block text-md text-deep-quiet">{children}</span>;
}

function Outcome({ outcome }: { outcome: Answered }) {
  return (
    <Door
      answers
      testId="authorize-page"
      say={<span data-testid="authorize-answer">{isolatedNames(outcome.say)}</span>}
    >
      <DoorMore>{isolatedNames(outcome.more)}</DoorMore>
      <DoorDeeds>
        {outcome.back === null ? null : (
          <a href={outcome.back} rel="noopener noreferrer" className={cn(linkButtonStyle('deep-outline'), DOOR_BUTTON)}>
            Go back there
          </a>
        )}
        <Link to="/connect" className={cn(linkButtonStyle('deep-outline'), DOOR_BUTTON)}>
          Your AI clients
        </Link>
      </DoorDeeds>
    </Door>
  );
}

const doorHeading = (from: Element) => from.closest('main')?.querySelector('h1');

function Consent({
  requestToken,
  authorization,
  projectName,
  person,
  answers,
}: {
  requestToken: string;
  authorization: OAuthAuthorization;
  projectName: string | null;
  person: string;
  answers: boolean;
}) {
  const api = useApi();
  const leave = useLeave();
  const words = consentWords(authorization, projectName);
  const [phase, setPhase] = useState<Phase>({ kind: 'ready' });
  const sent = useRef(false);
  const sending = phase.kind === 'sending' ? phase.decision : null;

  const decide = async (decision: OAuthDecision) => {
    if (sent.current) return;
    sent.current = true;
    setPhase({ kind: 'sending', decision });
    const result = await api.decideOAuthAuthorization(requestToken, decision);
    if (!result.ok) {
      if (retryable(result.error)) {
        sent.current = false;
        setPhase({ kind: 'failed', decision, text: notSent(result.error) });
        return;
      }
      setPhase({ kind: 'stopped', refusal: refusalOf(result.error) });
      return;
    }
    const outcome = answered(decision, result.data.redirectTo, words.name, authorization.redirect);
    setPhase({ kind: 'done', outcome });
    if (outcome.target !== null) leave(outcome.target);
  };

  if (phase.kind === 'done') return <Outcome outcome={phase.outcome} />;
  if (phase.kind === 'stopped') return <Stop refusal={phase.refusal} testId="authorize-refused" />;
  return (
    <Door
      asks
      answers={answers}
      testId="authorize-page"
      say={
        <span data-testid="authorize-heading">
          {words.who} wants to act as you,{' '}
          <b className={cn('[font-weight:inherit]', person.length <= 30 && 'whitespace-nowrap')}>
            <bdi>{person}</bdi>
          </b>
          .{' '}
          <span className="block max-tablet:inline">
            {words.name === null ? (
              'It gives no name.'
            ) : (
              <>
                It calls itself <bdi>{quotedName(words.name)}</bdi>.
              </>
            )}
          </span>
        </span>
      }
    >
      <dl className="mt-[clamp(1.25rem,3.6vh,2.25rem)] max-w-225 text-lg">
        <Fact label="Your sign-in goes to" testId="authorize-address">
          <code className="block font-mono text-md">
            <bdi>{authorization.redirectUri}</bdi>
          </code>
          {words.where === null ? null : <Note>{words.where}</Note>}
        </Fact>
        <Fact label="It may" testId="authorize-rights">
          {words.may}
          {words.limits.length === 0 ? null : (
            <span className="block" data-testid="authorize-limit">
              {words.limits.map((line) => (
                <Note key={line}>{line}</Note>
              ))}
            </span>
          )}
        </Fact>
        <Fact label="It ends" testId="authorize-lifetime">
          {words.ends}
        </Fact>
      </dl>
      {words.warning === null ? (
        <DoorMore>{words.care}</DoorMore>
      ) : (
        <p data-testid="authorize-warning" className="mt-6.5 flex max-w-[46ch] gap-2.25 text-lg">
          <TriangleAlert className="mt-1.25 size-4.25 shrink-0 text-deep-warning" aria-hidden />
          <span className="min-w-0 wrap-anywhere">{words.warning}</span>
        </p>
      )}
      <DoorDeeds>
        <Button
          type="button"
          variant="deep-outline"
          className={DOOR_BUTTON}
          disabled={sending !== null}
          onClick={() => void decide('approve')}
          data-testid="authorize-approve"
        >
          {sending === 'approve' ? 'Allowing' : 'Allow'}
        </Button>
        <Button
          type="button"
          variant="deep-outline"
          className={DOOR_BUTTON}
          disabled={sending !== null}
          onClick={() => void decide('deny')}
          data-testid="authorize-deny"
        >
          {sending === 'deny' ? 'Denying' : 'Deny'}
        </Button>
        <span
          className="ml-2 text-md text-deep-quiet max-tablet:mt-1 max-tablet:ml-0 max-tablet:w-full"
          data-testid="authorize-expiry"
        >
          Answer before {clock(authorization.expiresAt)}.
        </span>
      </DoorDeeds>
      {phase.kind === 'failed' ? (
        <p role="alert" className="mt-4 flex flex-wrap items-center gap-x-3 text-md font-semibold">
          {besideTryAgain(phase.text)}
          <Button type="button" variant="text" onClick={focusingNear(doorHeading, () => void decide(phase.decision))}>
            Try again
          </Button>
        </p>
      ) : null}
    </Door>
  );
}

function Request({ requestToken, person, asked }: { requestToken: string; person: string; asked: boolean }) {
  const api = useApi();
  const location = useLocation();
  const [again, setAgain] = useState(false);
  const answers = asked || again;
  const load = async () => {
    const found = await api.getOAuthAuthorization(requestToken);
    if (!found.ok) return found;
    const projects = found.data.project == null ? null : await api.projects();
    const project = projects?.ok ? projects.data.projects.find((entry) => entry.key === found.data.project) : undefined;
    return { ok: true as const, data: { authorization: found.data, projectName: project?.name ?? null } };
  };
  const { resource, reload } = useResource(load, `authorization:${requestToken}`);
  if (resource.state === 'loading') return <DoorLoading />;
  if (resource.state === 'error') {
    const { error } = resource;
    if (error.kind === 'unauthorized') {
      const here = encodeURIComponent(`${location.pathname}${location.search}`);
      return <Navigate to={`/login?returnTo=${here}`} replace />;
    }
    if (!retryable(error)) return <Stop refusal={refusalOf(error)} testId="authorize-refused" />;
    const say = error.kind === 'network' ? 'The desk does not answer.' : 'The desk could not read this request.';
    const retry = () => {
      setAgain(true);
      void reload();
    };
    return <DoorUnanswered answers={answers} say={say} more="Nothing was allowed." onRetry={retry} />;
  }
  return <Consent answers={answers} requestToken={requestToken} person={person} {...resource.data} />;
}

export function AuthorizePage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const session = useDoorSession();
  const requestToken = requestTokenFrom(params.get(REQUEST_PARAM));
  usePageTitle('Allow an AI client');
  if (session.state === 'loading') return <DoorLoading />;
  if (session.state === 'signed-out') {
    const here = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate to={`/login?returnTo=${here}`} replace />;
  }
  if (session.state === 'unanswered') {
    return (
      <DoorUnanswered
        answers={session.asked}
        say="The desk does not answer."
        more="Nothing was allowed."
        onRetry={session.retry}
      />
    );
  }
  if (requestToken === null) return <Stop refusal={MISSING_REQUEST} testId="authorize-missing" />;
  const person = session.me.displayName || session.me.handle;
  return <Request key={requestToken} requestToken={requestToken} person={person} asked={session.asked} />;
}
