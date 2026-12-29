import { deskBar } from '@web/bar.ts';
import { browserDrafts } from '@web/browser-drafts.ts';
import { forgetDrafts } from '@web/draft-store.ts';
import { useRefusedDrafts } from '@web/refused-drafts.ts';
import { SessionWatchContext, useApi } from '@web/session.tsx';
import type { SessionState } from '@web/session-watch.ts';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@web/ui/dialog.tsx';
import { Warn } from '@web/ui/voice.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useSessionBack } from '@web/use-session-back.ts';
import { useContext, useEffect, useSyncExternalStore } from 'react';

const SIGN_IN_AGAIN = `/api/auth/github/start?returnTo=${encodeURIComponent('/signed-in')}`;

const CHECK_EVERY_MS = 5000;

function never(): () => void {
  return () => undefined;
}

function open(): SessionState {
  return 'open';
}

export function SignInLink({ className }: { className: string }) {
  return (
    <a href={SIGN_IN_AGAIN} target="_blank" rel="noopener" className={className} data-testid="sign-in-again">
      Sign in again
    </a>
  );
}

export function SessionEnded({ userId }: { userId: string }) {
  const api = useApi();
  const refused = useRefusedDrafts();
  const watch = useContext(SessionWatchContext);
  const state = useSyncExternalStore(watch?.subscribe ?? never, watch?.snapshot ?? open);
  const ended = state !== 'open';
  useSessionBack(() => deskBar.sessionBack());

  useEffect(() => {
    watch?.restored();
  }, [watch]);

  useEffect(() => {
    if (!ended || watch === null) return;
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      void api.me().then((result) => {
        if (!result.ok) return;
        if (result.data.id === userId) {
          watch.restored();
          return;
        }
        forgetDrafts(browserDrafts());
        refused.clear();
        window.location.reload();
      });
    };
    const timer = window.setInterval(check, CHECK_EVERY_MS);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [api, ended, userId, watch, refused]);

  if (!ended || watch === null) return null;
  return (
    <>
      <div role="alert" data-testid="session-ended-notice">
        <Warn above>
          You are signed out. What you typed is still here. <SignInLink className={SAID} />
        </Warn>
      </div>
      {state === 'interrupted' ? (
        <Dialog open onOpenChange={(next) => (next ? undefined : watch.acknowledge())}>
          <DialogContent data-testid="session-ended-dialog" className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Nothing was sent</DialogTitle>
              <DialogDescription>
                You are signed out. What you typed is still here. Send it again after signing in.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={watch.acknowledge}>
                Back to the page
              </Button>
              <SignInLink className={linkButtonStyle('default')} />
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
