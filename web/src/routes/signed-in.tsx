import { Door, DoorLoading, DoorUnanswered } from '@web/components/door.tsx';
import { useDoorSession } from '@web/use-door-session.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { Navigate } from 'react-router';

export function SignedInPage() {
  const session = useDoorSession();
  usePageTitle('Signed in');
  if (session.state === 'loading') return <DoorLoading />;
  if (session.state === 'signed-out') return <Navigate to="/login?returnTo=%2Fsigned-in" replace />;
  if (session.state === 'unanswered') {
    return (
      <DoorUnanswered
        answers={session.asked}
        say="The desk does not answer."
        more="What you typed is still in the other tab."
        onRetry={session.retry}
      />
    );
  }
  return (
    <Door
      answers
      home="/"
      testId="signed-in"
      say={
        <>
          You are signed in again. <span className="block max-tablet:inline">Close this tab.</span>
        </>
      }
      foot="What you typed is still in the other tab."
    />
  );
}
