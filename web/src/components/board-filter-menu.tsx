import type { SavedBoardView, Ticket, TicketChoices } from '@web/api.ts';
import {
  type BoardFilter,
  type Choice,
  choicesFrom,
  countsOf,
  FACET_NAMES,
  FACETS,
  type Facet,
  type FilterFacts,
  type Known,
  mutedCount,
  withChoice,
} from '@web/board-filter-model.ts';
import { servedCounts } from '@web/board-server-model.ts';
import type { Resource } from '@web/resource-controller.ts';
import { number } from '@web/say.ts';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  Under,
} from '@web/ui/dropdown-menu.tsx';
import { focusingNear, menuOf } from '@web/use-page-focus.ts';

const VIEWS_SHOWN = 5;

export type Served =
  | { state: 'loading' }
  | { state: 'failed'; retry: () => void }
  | { state: 'ready'; choices: TicketChoices; counted: boolean };

export type FilterScope = {
  tickets: readonly Ticket[];
  filter: BoardFilter;
  facts: FilterFacts;
  meId: string;
  known: Known;
  onFilter: (filter: BoardFilter) => void;
  served: Served | null;
};

export type ViewChoices = {
  views: Resource<readonly SavedBoardView[]>;
  onOpen: (view: SavedBoardView) => void;
  onRemove: (view: SavedBoardView) => void;
  onRetry: () => void;
};

function choicesIn(facet: Facet, { tickets, filter, facts, meId, known, served }: FilterScope): Choice[] {
  const byServer = served?.state === 'ready' && facet !== 'is' ? served : null;
  const counts =
    byServer === null || facet === 'is'
      ? countsOf(facet, tickets, filter, facts)
      : servedCounts(facet, byServer.choices, facts);
  const counted = served === null || byServer?.counted === true;
  return choicesFrom({ facet, counts, counted, filter, facts, meId, known });
}

function CountState({ served }: { served: Served | null }) {
  if (served === null || served.state === 'ready') return null;
  if (served.state === 'loading') return <DropdownMenuLabel>Counting</DropdownMenuLabel>;
  return (
    <>
      <DropdownMenuLabel>The desk could not count them.</DropdownMenuLabel>
      <DropdownMenuItem stay onSelect={focusingNear(menuOf, served.retry)}>
        Try again
      </DropdownMenuItem>
    </>
  );
}

function Choices({ facet, choices, scope }: { facet: Facet; choices: readonly Choice[]; scope: FilterScope }) {
  return choices.map((choice) => (
    <DropdownMenuItem
      key={choice.value}
      checked={choice.on}
      {...(choice.count === null ? {} : { count: choice.count })}
      onSelect={() => scope.onFilter(withChoice(scope.filter, facet, choice.on ? null : choice.value))}
    >
      {choice.name}
    </DropdownMenuItem>
  ));
}

export function PhraseChoices({
  facet,
  scope,
  onRemove,
}: {
  facet: Facet | null;
  scope: FilterScope;
  onRemove: () => void;
}) {
  return (
    <>
      {facet === null ? null : (
        <>
          <CountState served={scope.served} />
          <Choices facet={facet} choices={choicesIn(facet, scope)} scope={scope} />
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuItem onSelect={onRemove}>Remove this filter</DropdownMenuItem>
    </>
  );
}

function Views({ views, onOpen, onRemove, onRetry }: ViewChoices) {
  if (views.state === 'loading') return null;
  if (views.state === 'error') {
    return (
      <>
        <DropdownMenuLabel>Your views could not be loaded.</DropdownMenuLabel>
        <DropdownMenuItem stay onSelect={focusingNear(menuOf, onRetry)}>
          Try again
        </DropdownMenuItem>
        <DropdownMenuSeparator />
      </>
    );
  }
  if (views.data.length === 0) return null;
  const item = (view: SavedBoardView) => (
    <DropdownMenuItem key={view.id} onSelect={() => onOpen(view)}>
      <span className="min-w-0 wrap-anywhere">{view.name}</span>
    </DropdownMenuItem>
  );
  return (
    <>
      <DropdownMenuGroup label="Your views">{views.data.slice(0, VIEWS_SHOWN).map(item)}</DropdownMenuGroup>
      {views.data.length > VIEWS_SHOWN ? (
        <Under label={`All ${number(views.data.length)} views`}>{views.data.map(item)}</Under>
      ) : null}
      <Under label="Remove a view">
        {views.data.map((view) => (
          <DropdownMenuItem key={view.id} className="text-danger-ink" onSelect={() => onRemove(view)}>
            <span className="min-w-0 wrap-anywhere">{view.name}</span>
          </DropdownMenuItem>
        ))}
      </Under>
      <DropdownMenuSeparator />
    </>
  );
}

export function FilterMenu({ scope, views }: { scope: FilterScope; views: ViewChoices }) {
  const parts = FACETS.map((facet) => ({ facet, choices: choicesIn(facet, scope) })).filter(
    (part) => part.choices.length > 0,
  );
  const { served } = scope;
  const muted = served?.state === 'ready' ? served.choices.muted : mutedCount(scope.tickets, scope.filter, scope.facts);
  const mutedShown = served === null || (served.state === 'ready' && served.counted);
  const offersMuted = muted > 0 || scope.filter.muted;
  return (
    <>
      <Views {...views} />
      <CountState served={served} />
      {parts.map(({ facet, choices }) => (
        <Under key={facet} label={facet === 'is' && !scope.facts.seesGithub ? 'New or blocked' : FACET_NAMES[facet]}>
          <Choices facet={facet} choices={choices} scope={scope} />
        </Under>
      ))}
      {offersMuted ? (
        <DropdownMenuItem
          checked={scope.filter.muted}
          {...(mutedShown ? { count: muted } : {})}
          onSelect={() => scope.onFilter({ ...scope.filter, muted: !scope.filter.muted })}
        >
          Muted
        </DropdownMenuItem>
      ) : null}
      {parts.length === 0 && !offersMuted ? <DropdownMenuLabel>No ticket to filter.</DropdownMenuLabel> : null}
    </>
  );
}
