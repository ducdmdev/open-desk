import { Panel } from '@web/components/panel.tsx';
import { useShell } from '@web/shell.ts';
import { canConnect } from '@web/today-words.ts';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { Say, Sub } from '@web/ui/voice.tsx';
import { Link } from 'react-router';

export function NothingConnected({ admins, aiClientUsed }: { admins: readonly string[]; aiClientUsed: boolean }) {
  const { canStartTicket, startTicket } = useShell();
  return (
    <>
      <Panel>
        <Say>Nothing reports to this desk yet.</Say>
        <Sub>{canConnect(admins, 'connect a program')}</Sub>
      </Panel>
      <div className="flex max-w-180 flex-col items-start gap-4" data-testid="nothing-connected">
        <p className="text-md">
          You can file tickets already.{aiClientUsed ? null : ' Your AI client can connect, too.'}
        </p>
        <div className="flex flex-wrap items-center gap-2.5">
          {canStartTicket ? (
            <Button type="button" variant="outline" onClick={startTicket} data-testid="file-ticket">
              New ticket
            </Button>
          ) : null}
          {aiClientUsed ? null : (
            <Link to="/connect" className={linkButtonStyle('outline')}>
              Connect your AI client
            </Link>
          )}
        </div>
      </div>
    </>
  );
}
