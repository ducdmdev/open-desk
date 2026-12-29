import type { ActivityFeed, DeskPerson, Workflow } from '@web/api.ts';
import { reloadIfQuiet } from '@web/auto-refresh.ts';
import { type ChangeContext, type FeedEntry, feedEntries } from '@web/change-model.ts';
import { ChangedNotice } from '@web/components/changed-notice.tsx';
import { type Loaded, NewsSection } from '@web/components/today-sections.tsx';
import { nowIso } from '@web/format.ts';
import { firstName } from '@web/say.ts';
import { SPANS, spanName, type TodayAddress } from '@web/today-model.ts';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Word } from '@web/ui/word.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useHeld } from '@web/use-held.ts';
import { useOlderPages, useTold } from '@web/use-today.ts';
import type { KeptNews } from '@web/view-memory.ts';
import { useEffect, useMemo, useState } from 'react';

type Choice = { value: string | null; name: string };

function byChoices(people: readonly DeskPerson[], meId: string, chosen: string | null): Choice[] {
  const others = people.filter((person) => person.id !== meId && (person.lockedOut !== true || person.id === chosen));
  const full = (person: DeskPerson) => person.displayName ?? person.handle;
  const shared = (person: DeskPerson) =>
    others.some((other) => other.id !== person.id && firstName(full(other)) === firstName(full(person)));
  return [
    { value: null, name: 'everybody' },
    { value: 'clients', name: 'AI clients' },
    { value: meId, name: 'you' },
    ...others.map((person) => ({
      value: person.id,
      name: shared(person) ? full(person) : firstName(full(person)),
    })),
  ];
}

export function NewsView({
  address,
  project,
  page,
  workflow,
  context,
  people,
  limit,
  onMore,
  onView,
  onOverview,
  onTrail,
  left,
  onKeep,
}: {
  address: TodayAddress;
  project: string | null;
  page: { feed: ActivityFeed | null; failed: boolean; retry: () => void; waiting: number; show: () => void };
  workflow: Workflow;
  context: ChangeContext;
  people: readonly DeskPerson[] | null;
  limit: number;
  onMore: () => void;
  onView: (next: Partial<TodayAddress>) => void;
  onOverview: () => void;
  onTrail: (keys: readonly string[]) => void;
  left: KeptNews | null;
  onKeep: (news: KeptNews) => void;
}) {
  const choices = byChoices(people ?? [], context.meId, address.by);
  const chosen = choices.find((choice) => choice.value === address.by) ?? { value: null, name: 'everybody' };
  const by = chosen.value;
  const unnamed = people === null && address.by !== null && by === null;
  const asked = by !== null || address.since !== 'visit';
  const told = useTold({ project, by, since: address.since }, asked);
  const toldFeed = told.resource.state === 'ready' ? told.resource.data : null;
  const latest = useMemo(
    () => (toldFeed === null ? null : { tickets: [], total: 0, workflow, feed: toldFeed }),
    [toldFeed, workflow],
  );
  const scope = `${project ?? ''}:${by ?? ''}:${address.since}`;
  const [kept] = useState(() => (left?.scope === scope ? left : null));
  const held = useHeld(latest, scope, kept?.told ?? null);
  useAutoRefresh({ reload: () => reloadIfQuiet(told), paused: false });
  const first = asked ? (held.shown?.feed ?? null) : page.feed;
  const older = useOlderPages(first, `${scope}:${first?.since ?? ''}`, { project, by }, kept?.older ?? null);
  useEffect(() => {
    onKeep({ scope, told: asked ? held.shown : null, older: older.pages });
  }, [onKeep, scope, asked, held.shown, older.pages]);
  const entries = first === null ? [] : feedEntries({ ...first, tickets: older.tickets }, context);
  const trail = entries
    .slice(0, limit)
    .map((entry) => entry.ticket.key)
    .join(' ');
  useEffect(() => {
    onTrail(trail === '' ? [] : trail.split(' '));
  }, [trail, onTrail]);

  const state = ((): Loaded<readonly FeedEntry[]> => {
    if (unnamed) return { state: 'loading' };
    if (first !== null) return { state: 'ready', data: entries };
    if (asked && told.resource.state === 'error') return { state: 'failed', retry: () => void told.reload() };
    if (!asked && page.failed) return { state: 'failed', retry: page.retry };
    return { state: 'loading' };
  })();

  const now = nowIso();
  const visit = page.feed?.since ?? now;
  const more = () => {
    if (entries.length <= limit) void older.more();
    onMore();
  };

  return (
    <div>
      <ChangedNotice
        waiting={asked ? held.waiting : page.waiting}
        onShow={asked ? held.show : page.show}
        heading='[data-testid="today-news"] h2'
      />
      <NewsSection
        title={
          <>
            What{' '}
            <Word
              what="whose changes you see"
              items={choices.map((choice) => (
                <DropdownMenuItem
                  key={choice.value ?? 'everybody'}
                  checked={choice.value === by}
                  onSelect={() => onView({ by: choice.value })}
                >
                  {choice.name}
                </DropdownMenuItem>
              ))}
            >
              {chosen.name}
            </Word>{' '}
            did since{' '}
            <Word
              what="since when"
              items={SPANS.map((span) => (
                <DropdownMenuItem key={span} checked={span === address.since} onSelect={() => onView({ since: span })}>
                  {spanName(span, visit, now)}
                </DropdownMenuItem>
              ))}
            >
              {spanName(address.since, visit, now)}
            </Word>
          </>
        }
        actions={
          <Button variant="text" onClick={onOverview}>
            Back to the overview
          </Button>
        }
        feed={state}
        limit={limit}
        onMore={more}
        older={{ more: older.cursor !== null, busy: older.loading, failed: older.failed }}
        now={now}
      />
    </div>
  );
}
