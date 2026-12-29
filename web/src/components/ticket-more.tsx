import type { LinkKind, ReleaseTracking, Severity, TicketDetail, TicketProject } from '@web/api.ts';
import { PriorityItems, SeverityItems, type TicketWords } from '@web/components/ticket-words.tsx';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { labelChoices, type MenuEntries } from '@web/ticket-choices-model.ts';
import { Button } from '@web/ui/button.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Under,
} from '@web/ui/dropdown-menu.tsx';
import { Ellipsis } from 'lucide-react';
import { type RefObject, useRef } from 'react';
import { useNavigate } from 'react-router';

type MoreActions = Pick<TicketWords, 'severity' | 'priority'> & {
  take: () => void;
  stepBack: () => void;
  rename: () => void;
  label: (name: string, on: boolean) => void;
  newLabel: () => void;
  link: (kind: LinkKind) => void;
  follow: (choice: ReleaseTracking) => void;
  moveProject: (project: TicketProject) => void;
  ask: () => void;
  mute: (muted: boolean) => void;
};

const FOLLOW: readonly { value: ReleaseTracking; label: string }[] = [
  { value: 'auto', label: 'As the rules say' },
  { value: 'tracked', label: 'Always' },
  { value: 'untracked', label: 'Never' },
];

const AGENT: Readonly<Record<'ask' | 'again', string>> = {
  ask: 'Ask the AI agent',
  again: 'Ask the AI agent again',
};

export function TicketMore({
  ticket,
  entries,
  actions,
  trigger,
  busy,
}: {
  ticket: TicketDetail;
  entries: MenuEntries;
  actions: MoreActions;
  trigger: RefObject<HTMLButtonElement | null>;
  busy: boolean;
}) {
  const navigate = useNavigate();
  const chosen = useRef<(() => void) | null>(null);
  const after = (run: () => void) => () => {
    chosen.current = run;
  };
  const { take, tracking, move, agent, mute } = entries;
  const labels = labelChoices(ticket.projectLabels, ticket.labels);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          type="button"
          variant="deep-outline"
          size="icon"
          aria-label="More actions"
          title="More actions"
          className="pointer-coarse:min-h-target max-tablet:min-h-target"
          data-testid="ticket-menu"
        >
          <Ellipsis className="size-4.75" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        onCloseAutoFocus={(event) => {
          const run = chosen.current;
          if (run === null) return;
          chosen.current = null;
          event.preventDefault();
          trigger.current?.focus();
          run();
        }}
      >
        {take === 'take' ? (
          <DropdownMenuItem disabled={busy} onSelect={after(actions.take)}>
            Take it
          </DropdownMenuItem>
        ) : null}
        {take === 'stepBack' ? (
          <DropdownMenuItem disabled={busy} onSelect={after(actions.stepBack)}>
            Step back
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={after(actions.rename)}>Rename</DropdownMenuItem>
        {entries.severity ? (
          <Under label="Severity">
            <SeverityItems
              value={ticket.severity}
              onSelect={(value: Severity | null) => after(() => actions.severity(value))()}
            />
          </Under>
        ) : null}
        <Under label="Priority">
          <PriorityItems value={ticket.priority} onSelect={(value) => after(() => actions.priority(value))()} />
        </Under>
        <Under label="Labels">
          {labels.map((label) => (
            <DropdownMenuItem
              key={label.name}
              stay
              checked={label.on}
              onSelect={() => actions.label(label.name, !label.on)}
            >
              <span className="min-w-0 wrap-anywhere">{label.name}</span>
            </DropdownMenuItem>
          ))}
          {labels.length === 0 ? null : <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={after(actions.newLabel)}>New label…</DropdownMenuItem>
        </Under>
        <Under label="Link to a ticket">
          {entries.sameFailure ? (
            <DropdownMenuItem onSelect={after(() => actions.link('same'))}>Same failure as…</DropdownMenuItem>
          ) : null}
          {entries.blocker ? (
            <DropdownMenuItem onSelect={after(() => actions.link('blocked_by'))}>Blocked by…</DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={after(() => actions.link('parent'))}>Part of…</DropdownMenuItem>
        </Under>
        {tracking === null ? null : (
          <Under label="Follow its release">
            {FOLLOW.map((choice) => (
              <DropdownMenuItem
                key={choice.value}
                checked={choice.value === tracking}
                onSelect={after(() => actions.follow(choice.value))}
              >
                {choice.label}
              </DropdownMenuItem>
            ))}
          </Under>
        )}
        {move.length === 0 ? null : (
          <Under label="Move to another project">
            {move.map((project) => (
              <DropdownMenuItem key={project.key} onSelect={after(() => actions.moveProject(project))}>
                {project.name}
              </DropdownMenuItem>
            ))}
          </Under>
        )}
        {agent === null && mute === null && !entries.ignore ? null : <DropdownMenuSeparator />}
        {agent === null ? null : <DropdownMenuItem onSelect={after(actions.ask)}>{AGENT[agent]}</DropdownMenuItem>}
        {mute === 'mute' ? (
          <DropdownMenuItem hint="It still counts, but stays quiet" onSelect={after(() => actions.mute(true))}>
            Mute
          </DropdownMenuItem>
        ) : null}
        {mute === 'unmute' ? (
          <DropdownMenuItem onSelect={after(() => actions.mute(false))}>Unmute</DropdownMenuItem>
        ) : null}
        {entries.ignore ? (
          <DropdownMenuItem
            hint="The desk drops new ones"
            onSelect={after(
              () =>
                void navigate(
                  `${projectSettingsPath(ticket.project.key, 'ignored')}?ticket=${encodeURIComponent(ticket.key)}`,
                ),
            )}
            data-testid="ignore-errors-like-this"
          >
            Ignore errors like this…
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
