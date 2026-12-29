import type { Workflow } from '@web/api.ts';
import type { StatusOption } from '@web/board-model.ts';
import { StatusDot } from '@web/components/status-dot.tsx';
import { type MovingTicket, movesFrom } from '@web/status-moves.ts';
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator } from '@web/ui/dropdown-menu.tsx';

function Group({
  label,
  options,
  onMove,
}: {
  label: string;
  options: readonly StatusOption[];
  onMove: (status: string) => void;
}) {
  if (options.length === 0) return null;
  return (
    <DropdownMenuGroup label={label}>
      {options.map((option) => (
        <DropdownMenuItem key={option.key} onSelect={() => onMove(option.key)}>
          <StatusDot color={option.color} />
          {option.name}
        </DropdownMenuItem>
      ))}
    </DropdownMenuGroup>
  );
}

export function hasMoves(workflow: Workflow, ticket: MovingTicket, admin: boolean): boolean {
  const { allowed, against } = movesFrom(workflow, ticket);
  return allowed.length > 0 || (admin && against.length > 0);
}

export function StatusMoves({
  workflow,
  ticket,
  admin,
  onMove,
}: {
  workflow: Workflow;
  ticket: MovingTicket;
  admin: boolean;
  onMove: (status: string) => void;
}) {
  const { allowed, against } = movesFrom(workflow, ticket);
  const others = admin ? against : [];
  return (
    <>
      <Group label="Move it to" options={allowed} onMove={onMove} />
      {allowed.length > 0 && others.length > 0 ? <DropdownMenuSeparator /> : null}
      <Group label="Against the workflow" options={others} onMove={onMove} />
    </>
  );
}
