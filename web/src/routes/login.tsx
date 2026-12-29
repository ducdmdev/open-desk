import { Door } from '@web/components/door.tsx';
import { useInstallation, useInstallationName } from '@web/installation.ts';
import { keepGoal, keptGoal, safeReturnTo, signInSentence, wantedPage, whoMaySignIn } from '@web/login-model.ts';
import { cn } from '@web/ui/cn.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { type MouseEvent, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';

const WORD = cn(
  'hit-target inline-flex cursor-pointer items-baseline gap-[0.3em] rounded-[0.62em] bg-deep-paper pt-[0.14em] pr-[0.44em] pb-[0.12em] pl-[0.36em]',
  'align-baseline font-bold leading-none whitespace-nowrap text-deep-ink no-underline',
  'hover:not-aria-disabled:shadow-[0_0_0_0.05em_var(--deep-word)]',
  'aria-disabled:cursor-wait aria-disabled:bg-deep-lift aria-disabled:text-deep-paper',
);

function tabStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function GitHubMark() {
  return (
    <svg
      width="0.72em"
      height="0.72em"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className="self-center"
    >
      <path d="M12 .6a11.4 11.4 0 0 0-3.6 22.2c.6.1.8-.2.8-.5v-2c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.7 1.3 3.4 1 .1-.8.4-1.3.7-1.6-2.5-.3-5.2-1.3-5.2-5.6 0-1.3.4-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.1 1.2a10.7 10.7 0 0 1 5.7 0c2.2-1.5 3.1-1.2 3.1-1.2.6 1.6.2 2.8.1 3.1.7.8 1.2 1.8 1.2 3.1 0 4.4-2.7 5.4-5.2 5.6.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.5A11.4 11.4 0 0 0 12 .6Z" />
    </svg>
  );
}

function useOpening(): [boolean, (opening: boolean) => void] {
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setOpening(false);
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);
  return [opening, setOpening];
}

function sentenceId(refused: boolean, signedOut: boolean): string {
  if (refused) return 'login-error';
  return signedOut ? 'login-signed-out' : 'login-sentence';
}

export function LoginPage() {
  const name = useInstallationName();
  const installation = useInstallation();
  const [params] = useSearchParams();
  const error = params.get('error');
  const refused = error !== null && error !== '';
  const signedOut = params.get('signedOut') === '1';
  const goal = wantedPage(params.get('returnTo')) ?? (refused ? keptGoal(tabStorage()) : null);
  const [opening, setOpening] = useOpening();
  const [width, setWidth] = useState(0);
  const say = signInSentence({ error, signedOut, goal, name });
  usePageTitle(refused ? 'Sign-in refused' : 'Sign in');

  const start = (event: MouseEvent<HTMLAnchorElement>) => {
    if (opening) {
      event.preventDefault();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    setWidth(event.currentTarget.offsetWidth);
    setOpening(true);
    keepGoal(tabStorage(), goal);
  };

  const sentence = (
    <span data-testid={sentenceId(refused, signedOut)}>
      {say.before === '' ? null : `${say.before} `}
      <a
        href={`/api/auth/github/start?returnTo=${encodeURIComponent(safeReturnTo(goal))}`}
        className={WORD}
        style={opening ? { minWidth: width } : undefined}
        aria-disabled={opening || undefined}
        onClick={start}
        data-testid="sign-in-github"
      >
        <GitHubMark />
        {opening ? 'Opening GitHub' : say.button}
      </a>
      {say.after}
    </span>
  );

  return (
    <Door
      answers={refused || signedOut}
      say={sentence}
      foot={<span data-testid="login-allow-hint">{whoMaySignIn(installation?.signIn)}</span>}
    />
  );
}
