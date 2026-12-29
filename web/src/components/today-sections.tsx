import type { FeedEntry } from '@web/change-model.ts';
import { FeedItem } from '@web/components/feed-entry.tsx';
import { type RowContext, TicketRow } from '@web/components/ticket-row.tsx';
import type { Standing } from '@web/today-model.ts';
import { NOTHING_ELSE_CHANGED, showAll, showMore, throughClients } from '@web/today-words.ts';
import { Button } from '@web/ui/button.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Rows } from '@web/ui/row.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { useNewRows } from '@web/use-new-rows.ts';
import { focusingNear, sectionHeading } from '@web/use-page-focus.ts';
import type { ReactNode } from 'react';

function More({ label, onClick, busy = false }: { label: string; onClick: (from: Element) => void; busy?: boolean }) {
  return (
    <p className="mt-3">
      <Button variant="text" onClick={(event) => onClick(event.currentTarget)} disabled={busy}>
        {label}
      </Button>
    </p>
  );
}

function Nothing({ children }: { children: ReactNode }) {
  return <p className="py-4 text-md text-ink-quiet">{children}</p>;
}

export function TicketSection({
  id,
  title,
  rows,
  limit,
  onMore,
  why = false,
  context,
  actions,
  empty,
}: {
  id: string;
  title: string;
  rows: readonly Standing[];
  limit: number;
  onMore: () => void;
  why?: boolean;
  context: RowContext;
  actions?: ReactNode;
  empty?: string;
}) {
  const { list, note } = useNewRows<HTMLElement>(Math.min(limit, rows.length), 'always');
  return (
    <section ref={list} aria-labelledby={id} data-testid={id}>
      <Heading actions={actions}>
        <span id={id}>{title}</span>
      </Heading>
      {rows.length === 0 ? <Nothing>{empty}</Nothing> : null}
      <Rows>
        {rows.slice(0, limit).map((standing) => (
          <TicketRow key={standing.ticket.key} standing={standing} why={why} context={context} />
        ))}
      </Rows>
      {rows.length > limit ? (
        <More
          label={showMore(rows.length - limit)}
          onClick={(from) => {
            note(from);
            onMore();
          }}
        />
      ) : null}
    </section>
  );
}

export type Loaded<T> = { state: 'loading' } | { state: 'failed'; retry: () => void } | { state: 'ready'; data: T };

function Failed({ retry }: { retry: () => void }) {
  return (
    <p className="py-4 text-md text-ink-quiet" data-testid="today-feed-failed">
      This could not be loaded.{' '}
      <Button variant="text" onClick={focusingNear(sectionHeading, retry)}>
        Try again
      </Button>
    </p>
  );
}

function FeedList({ entries, whole = false, now }: { entries: readonly FeedEntry[]; whole?: boolean; now: string }) {
  return (
    <ol className="flex flex-col">
      {entries.map((entry) => (
        <FeedItem key={entry.ticket.key} entry={entry} whole={whole} now={now} />
      ))}
    </ol>
  );
}

export type SinceFeed = { entries: readonly FeedEntry[]; tickets: number; throughClients: number };

const AT_A_GLANCE = 6;

export function SinceSection({
  title,
  feed,
  quoted,
  onAll,
  onClients,
  now,
}: {
  title: string;
  feed: Loaded<SinceFeed>;
  quoted: boolean;
  onAll: () => void;
  onClients: () => void;
  now: string;
}) {
  const clients = feed.state === 'ready' ? feed.data.throughClients : 0;
  return (
    <section aria-labelledby="today-since" data-testid="today-since">
      <Heading
        actions={
          clients === 0 ? undefined : (
            <Button variant="text" onClick={onClients}>
              {throughClients(clients)}
            </Button>
          )
        }
      >
        <span id="today-since">{title}</span>
      </Heading>
      {feed.state === 'loading' ? <Wait rows={3} /> : null}
      {feed.state === 'failed' ? <Failed retry={feed.retry} /> : null}
      {feed.state === 'ready' && feed.data.entries.length === 0 ? (
        <Nothing>{quoted ? NOTHING_ELSE_CHANGED : 'Nothing has changed.'}</Nothing>
      ) : null}
      {feed.state === 'ready' && feed.data.entries.length > 0 ? (
        <>
          <FeedList entries={feed.data.entries.slice(0, AT_A_GLANCE)} now={now} />
          {feed.data.tickets > AT_A_GLANCE ? (
            <More label={showAll(feed.data.tickets, 'ticket')} onClick={onAll} />
          ) : null}
        </>
      ) : null}
    </section>
  );
}

export function NewsSection({
  title,
  actions,
  feed,
  limit,
  onMore,
  older,
  now,
}: {
  title: ReactNode;
  actions: ReactNode;
  feed: Loaded<readonly FeedEntry[]>;
  limit: number;
  onMore: () => void;
  older: { more: boolean; busy: boolean; failed: boolean };
  now: string;
}) {
  const entries = feed.state === 'ready' ? feed.data : [];
  const rest = entries.length - limit;
  const { list, note } = useNewRows<HTMLElement>(Math.min(limit, entries.length), 'always');
  return (
    <section ref={list} data-testid="today-news">
      <Heading actions={actions}>{title}</Heading>
      {feed.state === 'loading' ? <Wait rows={5} /> : null}
      {feed.state === 'failed' ? <Failed retry={feed.retry} /> : null}
      {feed.state === 'ready' && entries.length === 0 ? <Nothing>Nothing has changed.</Nothing> : null}
      {entries.length === 0 ? null : <FeedList entries={entries.slice(0, limit)} whole now={now} />}
      {older.failed ? <p className="mt-3 text-ink-quiet">The earlier ones could not be loaded.</p> : null}
      {rest > 0 || older.more ? (
        <More
          label={showMore(rest > 0 ? rest : limit)}
          onClick={(from) => {
            note(from);
            onMore();
          }}
          busy={older.busy}
        />
      ) : null}
    </section>
  );
}
