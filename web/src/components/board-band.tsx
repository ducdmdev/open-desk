import type { SavedBoardView } from '@web/api.ts';
import {
  BOARD_ORDERS,
  type BoardOrder,
  countOf,
  FACETS,
  type Facet,
  isFiltered,
  joinOf,
  ORDER_NAMES,
  type Phrase,
  phrasesOf,
  spelledPlace,
  withChoice,
} from '@web/board-filter-model.ts';
import type { Group } from '@web/board-groups-model.ts';
import { FilterMenu, type FilterScope, PhraseChoices, type ViewChoices } from '@web/components/board-filter-menu.tsx';
import { groupId } from '@web/components/board-group.tsx';
import { Scope } from '@web/components/scope.tsx';
import { number } from '@web/say.ts';
import { useShell } from '@web/shell.ts';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@web/ui/dropdown-menu.tsx';
import { Say } from '@web/ui/voice.tsx';
import { Word } from '@web/ui/word.tsx';
import { focusingHeading } from '@web/use-page-focus.ts';
import { ListFilter, X } from 'lucide-react';
import { Fragment, useRef } from 'react';

export type SearchState = { pending: boolean; saying: string; notice: string | null; retry: (() => void) | null };

type BandFacts = {
  scope: FilterScope;
  views: ViewChoices;
  matched: number | null;
  total: number;
  groups: readonly Group[];
  kept: SavedBoardView | null;
  truncated: { loaded: number; total: number | null } | null;
};

const FOCUS_BACK_MS = 90;

function facetOf(key: Phrase['key']): Facet | null {
  return FACETS.find((facet) => facet === key) ?? null;
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function Sentence({ facts, onRemoved }: { facts: BandFacts; onRemoved: () => void }) {
  const { scope, matched, total } = facts;
  const { filter } = scope;
  const phrases = phrasesOf(filter, scope.meId, scope.known, (value) =>
    spelledPlace(value, scope.tickets, scope.facts),
  );
  const chosen = {
    ...scope,
    onFilter: (next: FilterScope['filter']) => {
      scope.onFilter(next);
      onRemoved();
    },
  };
  const remove = (key: Phrase['key']) => {
    const facet = facetOf(key);
    if (facet !== null) chosen.onFilter(withChoice(filter, facet, null));
    else if (key === 'muted') chosen.onFilter({ ...filter, muted: false });
    else chosen.onFilter({ ...filter, words: '', search: false });
  };
  return (
    <>
      <b className="text-deep-on">{countOf(matched, total, phrases.length > 0)}</b>
      {phrases.map((phrase, index) => (
        <Fragment key={phrase.key}>
          {joinOf(index, phrase.text)}
          <Word
            what="this filter"
            items={<PhraseChoices facet={facetOf(phrase.key)} scope={chosen} onRemove={() => remove(phrase.key)} />}
            className="wrap-anywhere"
          >
            {phrase.text}
          </Word>
        </Fragment>
      ))}
      .
    </>
  );
}

function OrderWord({
  order,
  several,
  onOrder,
}: {
  order: BoardOrder;
  several: boolean;
  onOrder: (order: BoardOrder) => void;
}) {
  return (
    <>
      <Word
        what="the order"
        items={BOARD_ORDERS.map((entry) => (
          <DropdownMenuItem key={entry} checked={order === entry} onSelect={() => onOrder(entry)}>
            {ORDER_NAMES[entry]} first
          </DropdownMenuItem>
        ))}
      >
        {several ? ORDER_NAMES[order] : capitalized(ORDER_NAMES[order])}
      </Word>{' '}
      first.
    </>
  );
}

export function BoardBand({
  facts,
  search,
  onOrder,
  onShowAll,
  onKeep,
}: {
  facts: BandFacts | null;
  search: SearchState;
  onOrder: (order: BoardOrder) => void;
  onShowAll: () => void;
  onKeep: () => void;
}) {
  const shell = useShell();
  const several = (shell.projects?.length ?? 0) > 1;
  const filterButton = useRef<HTMLButtonElement>(null);
  const focusFilter = () => {
    window.setTimeout(() => {
      if (document.activeElement === document.body) filterButton.current?.focus();
    }, FOCUS_BACK_MS);
  };
  const filtered = facts !== null && isFiltered(facts.scope.filter);
  return (
    <>
      <Say data-testid="board-total" className="font-semibold text-deep-quiet">
        {facts === null ? 'Board.' : <Sentence facts={facts} onRemoved={focusFilter} />}
      </Say>
      {facts === null && !several ? null : (
        <p className="text-lg text-deep-quiet">
          {several ? (
            <>
              In <Scope inline />
              {facts === null ? null : ', '}
            </>
          ) : null}
          {facts === null ? null : <OrderWord order={facts.scope.filter.order} several={several} onOrder={onOrder} />}
        </p>
      )}
      {facts === null ? null : (
        <div className="flex flex-wrap items-center gap-1.5 self-center">
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button ref={filterButton} variant="deep-outline" size="sm" aria-label="Filter the board">
                <ListFilter aria-hidden />
                Filter
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <FilterMenu scope={facts.scope} views={facts.views} />
            </DropdownMenuContent>
          </DropdownMenu>
          {filtered ? (
            <>
              {facts.kept === null ? (
                <Button variant="deep-outline" size="sm" onClick={onKeep}>
                  Keep view
                </Button>
              ) : (
                <span tabIndex={-1} data-kept="" className="rounded-mark px-1 text-md text-deep-quiet wrap-anywhere">
                  Kept as “{facts.kept.name}”
                </span>
              )}
              <Button
                variant="deep-outline"
                size="sm"
                onClick={() => {
                  onShowAll();
                  focusFilter();
                }}
              >
                <X aria-hidden />
                Show all
              </Button>
            </>
          ) : null}
        </div>
      )}
      {facts?.truncated == null ? null : (
        <p data-testid="board-truncated" className="w-full text-md text-deep-quiet">
          {facts.truncated.total === null
            ? `Only the ${number(facts.truncated.loaded)} changed last were looked at.`
            : `Only the ${number(facts.truncated.loaded)} changed last, of ${number(facts.truncated.total)}.`}
        </p>
      )}
      {search.pending ? (
        <output data-testid="board-search-pending" className="block w-full text-md text-deep-quiet">
          {search.saying}
        </output>
      ) : null}
      {search.notice === null ? null : (
        <output data-testid="board-search-notice" className="block w-full text-md text-deep-quiet">
          {search.notice}
        </output>
      )}
      {search.retry === null ? null : (
        <p role="alert" data-testid="board-search-error" className="w-full text-md text-deep-quiet">
          The search did not work.{' '}
          <Button variant="text" onClick={focusingHeading(search.retry)}>
            Try again
          </Button>
        </p>
      )}
      {facts === null || facts.matched === 0 ? null : (
        <nav aria-label="Groups" className="hidden w-full gap-1.5 max-tablet:flex">
          {facts.groups
            .filter((group) => group.total > 0)
            .map((group) => (
              <button
                key={group.key}
                type="button"
                onClick={() => {
                  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                  document
                    .getElementById(groupId(group.key))
                    ?.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
                }}
                className="flex min-h-target min-w-0 flex-1 basis-0 cursor-pointer flex-col items-center justify-center rounded-control bg-deep-lift px-1 py-1 text-sm leading-tight font-semibold whitespace-nowrap text-deep-on"
              >
                {group.name} <span className="font-medium text-deep-quiet">{number(group.total)}</span>
              </button>
            ))}
        </nav>
      )}
    </>
  );
}
