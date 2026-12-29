import { StatusDot } from '@web/components/status-dot.tsx';
import { count } from '@web/say.ts';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { cn } from '@web/ui/cn.ts';
import { Hint } from '@web/ui/hint.tsx';
import { SAID } from '@web/ui/word.tsx';
import type { useListOrder } from '@web/use-list-order.ts';
import type { Shown } from '@web/use-workflow-draft.ts';
import { type Draft, type Facts, PLACES, type Status, statusesIn } from '@web/workflow-model.ts';
import type { ProjectLink } from '@web/workflow-words-model.ts';
import { rowWords, shownName } from '@web/workflow-words-model.ts';
import { ChevronDown, GripVertical } from 'lucide-react';
import { Fragment, type ReactNode, type RefObject, useId } from 'react';
import { Link } from 'react-router';

function Named({ text, ticket }: { text: string; ticket: string | null }) {
  if (ticket === null || !text.startsWith(ticket)) return text;
  return (
    <>
      <Link to={`/tickets/${encodeURIComponent(ticket)}`} className={SAID}>
        {ticket}
      </Link>
      {text.slice(ticket.length)}
    </>
  );
}

function between(index: number, total: number): string {
  if (index === 0) return '';
  return index === total - 1 ? ' and ' : ', ';
}

function EnvironmentLinks({ projects }: { projects: readonly ProjectLink[] }) {
  return (
    <>
      {' '}
      Open environments of{' '}
      {projects.map((project, index) => (
        <Fragment key={project.key}>
          {between(index, projects.length)}
          <Link to={projectSettingsPath(project.key, 'environments')} className={SAID}>
            {project.name}
          </Link>
        </Fragment>
      ))}
      .
    </>
  );
}

export function WorkflowRefusal({ refused }: { refused: Shown }) {
  return (
    <div data-testid="workflow-problem" className="mr-4.5 mb-2 ml-9.5 max-sm:mx-3">
      <Hint tone="danger">
        <Named text={refused.text} ticket={refused.ticket} />
        {refused.projects.length === 0 ? null : <EnvironmentLinks projects={refused.projects} />}
      </Hint>
    </div>
  );
}

function Toggle({
  status,
  why,
  held,
  open,
  controls,
  onToggle,
}: {
  status: Status;
  why: string | null;
  held: number;
  open: boolean;
  controls: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onClick={onToggle}
      className="grid min-h-11 min-w-0 flex-1 cursor-pointer grid-cols-[0.625rem_minmax(0,1fr)_auto_1rem] items-center gap-x-2.75 rounded-entry py-1.5 pr-3.5 pl-1 text-left sm:grid-cols-[0.625rem_10rem_minmax(0,1fr)_auto_1rem]"
      data-testid="workflow-status-open"
    >
      <StatusDot color={status.color} className="col-start-1 row-start-1" />
      <b className="col-start-2 row-start-1 min-w-0 text-md wrap-anywhere">{shownName(status)}</b>
      <span className="col-span-2 col-start-2 row-start-2 min-w-0 text-sm text-ink-quiet empty:hidden sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:pl-1.5 sm:text-base sm:empty:block">
        {why}
      </span>
      <span className="col-start-3 row-start-1 text-sm whitespace-nowrap text-ink-quiet tabular-nums sm:col-start-4">
        {held > 0 ? count(held, 'ticket') : ''}
      </span>
      <ChevronDown
        className={cn(
          'col-start-4 row-start-1 size-4 text-ink-quiet transition-transform sm:col-start-5',
          open && 'rotate-180',
        )}
        aria-hidden
      />
    </button>
  );
}

function StatusRow({
  status,
  why,
  held,
  open,
  refused,
  order,
  onToggle,
  details,
}: {
  status: Status;
  why: string | null;
  held: number;
  open: boolean;
  refused: Shown | null;
  order: ReturnType<typeof useListOrder>;
  onToggle: () => void;
  details: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <li
      data-entry={status.key}
      data-status={status.key}
      data-testid="workflow-status-row"
      className={cn(
        '-mx-3 rounded-control max-sm:-mx-2',
        open && 'bg-surface-sunken',
        order.held === status.key && 'bg-accent-tint',
      )}
    >
      <div data-entry-head className="flex items-center rounded-control hover:bg-surface-sunken">
        <button
          type="button"
          aria-label={`Move ${shownName(status)}. Drag it, or press the arrow keys.`}
          className="hit-target grid h-11 w-8.5 shrink-0 cursor-grab touch-none place-items-center rounded-entry text-ink-quiet hover:text-ink"
          data-testid="workflow-status-handle"
          {...order.handle(status.key)}
        >
          <GripVertical className="size-4.25" aria-hidden />
        </button>
        <Toggle status={status} why={why} held={held} open={open} controls={id} onToggle={onToggle} />
      </div>
      {refused === null || refused.field === 'name' ? null : <WorkflowRefusal refused={refused} />}
      {open ? details(id) : null}
    </li>
  );
}

export function WorkflowStatuses({
  draft,
  uses,
  counts,
  open,
  refused,
  order,
  box,
  said,
  onToggle,
  details,
}: {
  draft: Draft;
  uses: Facts['uses'] | null;
  counts: Facts['tickets'];
  open: string | null;
  refused: Shown | null;
  order: ReturnType<typeof useListOrder>;
  box: RefObject<HTMLDivElement | null>;
  said: string;
  onToggle: (key: string) => void;
  details: (status: Status, id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div ref={box} className="flex flex-col" data-testid="workflow-statuses">
      {PLACES.map((place) => {
        const list = statusesIn(draft, place.key);
        return (
          <div key={place.key}>
            <h3
              id={`${id}-${place.key}`}
              data-entry={`#${place.key}`}
              className="pt-4 pb-1.25 text-sm font-semibold text-ink-quiet"
            >
              {place.name}
            </h3>
            {list.length === 0 ? (
              <p className="pb-1 text-sm text-ink-quiet">No status</p>
            ) : (
              <ol className="flex flex-col" aria-labelledby={`${id}-${place.key}`}>
                {list.map((status) => (
                  <StatusRow
                    key={status.key}
                    status={status}
                    why={rowWords(status, draft, uses)}
                    held={counts[status.key] ?? 0}
                    open={open === status.key}
                    refused={refused?.key === status.key ? refused : null}
                    order={order}
                    onToggle={() => onToggle(status.key)}
                    details={(panel) => details(status, panel)}
                  />
                ))}
              </ol>
            )}
          </div>
        );
      })}
      <output className="sr-only" data-testid="workflow-order-announcement">
        {said}
      </output>
    </div>
  );
}
