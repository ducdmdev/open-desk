import type { Ticket } from '@web/api.ts';
import { type Column, foldOf, MORE_AT_ONCE } from '@web/board-groups-model.ts';
import { StatusDot } from '@web/components/status-dot.tsx';
import { type CardContext, TICKET_MIME, TicketCard } from '@web/components/ticket-card.tsx';
import { glue, number } from '@web/say.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { useNewRows } from '@web/use-new-rows.ts';
import { useEffect, useId, useRef, useState } from 'react';

export type Drop = 'allowed' | 'refused' | null;

export type ColumnActions = {
  pending: ReadonlySet<string>;
  onDrag: (ticket: Ticket | null) => void;
  onDrop: (key: string, status: string) => void;
  onMove: (ticket: Ticket, status: string) => void;
  onOpen: (status: string, opened: number) => void;
};

function olderSentence(older: number): string {
  return older === 1 ? '1 older one is not loaded.' : `${number(older)} older ones are not loaded.`;
}

export function StatusColumn({
  column,
  context,
  actions,
  drop,
  busy,
  phone,
  opened,
}: {
  column: Column;
  context: CardContext;
  actions: ColumnActions;
  drop: Drop;
  busy: number;
  phone: boolean;
  opened: number;
}) {
  const { status, tickets } = column;
  const [over, setOver] = useState(false);
  const lost = status.color === null;
  const limit = foldOf({ busy: lost ? 2 : busy, phone, opened });
  const shown = tickets.slice(0, limit);
  const rest = tickets.length - shown.length;
  const more = useRef<HTMLParagraphElement>(null);
  const onOpen = useRef(actions.onOpen);
  onOpen.current = actions.onOpen;
  const cut = rest > 0;
  const { list, note } = useNewRows<HTMLElement>(shown.length, 'removed');
  const noted = useRef(note);
  noted.current = note;

  useEffect(() => {
    const node = more.current;
    if (node === null || !cut || opened === 0) return;
    const watch = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        noted.current(node.querySelector('button'));
        onOpen.current(status.key, opened + MORE_AT_ONCE);
      },
      { rootMargin: '300px' },
    );
    watch.observe(node);
    return () => watch.disconnect();
  }, [cut, opened, status.key]);

  const takes = !lost && drop !== null;
  const name = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for form controls, not for cards
    <section
      ref={list}
      role="group"
      aria-labelledby={name}
      data-testid="status-column"
      data-status={status.key}
      data-drop={drop ?? undefined}
      onDragOver={(event) => {
        if (!takes || !event.dataTransfer.types.includes(TICKET_MIME)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setOver(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        const key = event.dataTransfer.getData(TICKET_MIME);
        if (key !== '' && takes) actions.onDrop(key, status.key);
      }}
      className={cn(
        'rounded-surface bg-surface-sunken p-1',
        drop === 'allowed' && 'shadow-[inset_0_0_0_2px_var(--accent-line)]',
        over && takes && 'bg-accent-tint',
      )}
    >
      <h3 id={name} className="flex items-center gap-2 px-2.75 pt-1.75 pb-1.5 text-sm font-semibold text-ink-strong">
        {status.color === null ? (
          <span aria-hidden className="inline-block size-2.5 shrink-0 rounded-full bg-ink-quiet" />
        ) : (
          <StatusDot color={status.color} />
        )}
        <span title={status.name} className="min-w-0 truncate">
          {status.name}
        </span>
        <span
          data-testid="status-count"
          className={cn(
            'ml-auto shrink-0 tabular-nums',
            drop === 'allowed' ? 'font-bold text-accent-ink' : 'font-medium text-ink-quiet',
          )}
        >
          {drop === 'allowed' ? 'Move here' : number(column.count)}
        </span>
      </h3>
      {shown.length === 0 ? null : (
        <ol className="flex flex-col gap-0.75">
          {shown.map((ticket) => (
            <TicketCard
              key={ticket.key}
              ticket={ticket}
              context={context}
              pending={actions.pending.has(ticket.key)}
              onDrag={actions.onDrag}
              onMove={actions.onMove}
            />
          ))}
        </ol>
      )}
      {cut ? (
        <p ref={more} className="px-3">
          <Button
            variant="text"
            size="sm"
            onClick={(event) => {
              note(event.currentTarget);
              actions.onOpen(status.key, opened + MORE_AT_ONCE);
            }}
          >
            Show {Math.min(MORE_AT_ONCE, rest)} more
          </Button>
        </p>
      ) : null}
      {column.older === 0 ? null : (
        <p className="px-3 pt-3 pb-1 text-sm text-ink-quiet" data-testid="status-older">
          {glue(olderSentence(column.older))}
        </p>
      )}
    </section>
  );
}
