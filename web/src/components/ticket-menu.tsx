import type { Ticket, Workflow } from '@web/api.ts';
import { safeExternalUrl } from '@web/board-model.ts';
import { hasMoves, StatusMoves } from '@web/components/status-moves.tsx';
import { Button } from '@web/ui/button.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@web/ui/dropdown-menu.tsx';
import type { TicketActions } from '@web/use-ticket-actions.ts';
import { Ellipsis } from 'lucide-react';

export function TicketMenu({
  ticket,
  mine,
  workflow,
  admin,
  seesGithub,
  actions,
}: {
  ticket: Ticket;
  mine: boolean;
  workflow: Workflow;
  admin: boolean;
  seesGithub: boolean;
  actions: TicketActions;
}) {
  const pull = seesGithub ? ticket.pullRequest : null;
  const url = pull == null ? null : safeExternalUrl(pull.url);
  const label = `More for ${ticket.key}`;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label} title={label} disabled={actions.pending.has(ticket.key)}>
          <Ellipsis className="size-4.75" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {mine ? null : <DropdownMenuItem onSelect={() => actions.take(ticket)}>Take it</DropdownMenuItem>}
        {pull == null || url === null ? null : (
          <DropdownMenuItem asChild>
            <a href={url} target="_blank" rel="noreferrer">
              Open #{pull.number}
            </a>
          </DropdownMenuItem>
        )}
        {ticket.source === 'error' || ticket.fingerprintId != null ? (
          <DropdownMenuItem onSelect={() => actions.mute(ticket, ticket.muted !== true)}>
            {ticket.muted === true ? 'Unmute' : 'Mute'}
          </DropdownMenuItem>
        ) : null}
        {hasMoves(workflow, ticket, admin) ? <DropdownMenuSeparator /> : null}
        <StatusMoves
          workflow={workflow}
          ticket={ticket}
          admin={admin}
          onMove={(status) => actions.move(ticket, status)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
