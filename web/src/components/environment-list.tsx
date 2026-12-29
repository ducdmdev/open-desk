import { type MenuAction, RowMenu } from '@web/components/row-menu.tsx';
import {
  CLOSES,
  type Goals,
  goalName,
  goalOf,
  type Place,
  readLine,
  standing,
  stepsTo,
} from '@web/environments-model.ts';
import { cn } from '@web/ui/cn.ts';
import { DropdownMenuItem, DropdownMenuSeparator } from '@web/ui/dropdown-menu.tsx';
import { Row, RowLink } from '@web/ui/row.tsx';
import { Word } from '@web/ui/word.tsx';
import { useAfterClose } from '@web/use-after-close.ts';
import type { EnvironmentChanges } from '@web/use-environment-changes.ts';
import { useListOrder } from '@web/use-list-order.ts';
import { GripVertical } from 'lucide-react';
import { useRef } from 'react';

export const environmentAddress = (key: string) => `?environment=${encodeURIComponent(key)}`;

const gripId = (key: string) => `grip-${key}`;

function GoalWord({ place, goals, choose }: { place: Place; goals: Goals; choose: (to: string) => void }) {
  const closing = useAfterClose();
  const now = goalOf(place);
  const pick = (to: string) =>
    closing.after(() => {
      if (to !== now) choose(to);
    });
  return (
    <Word
      what={`where tickets of ${place.name} go`}
      className="text-left"
      onCloseAutoFocus={closing.onCloseAutoFocus}
      items={
        <>
          {goals.deployed.map((status) => (
            <DropdownMenuItem key={status.key} checked={now === status.key} onSelect={pick(status.key)}>
              {status.name}
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem checked={place.isClosing} hint="Only 1 environment does this." onSelect={pick(CLOSES)}>
            {goals.closed}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem checked={now === ''} hint="The desk only notes the fix." onSelect={pick('')}>
            Nowhere
          </DropdownMenuItem>
        </>
      }
    >
      {goalName(place, goals)}
    </Word>
  );
}

function leadIn(place: Place): string | null {
  if (place.isClosing) return null;
  return place.statusKey === null ? 'Tickets move ' : 'Tickets move to ';
}

function pauseEntry(
  place: Place,
  places: readonly Place[],
  app: boolean,
): Pick<MenuAction, 'name' | 'hint' | 'disabled'> {
  if (!place.enabled) return { name: 'Switch on' };
  if (place.isClosing && places.some((other) => other.key !== place.key && other.enabled)) {
    return { name: 'Pause', hint: app ? 'It closes the tickets.' : 'Pause the others first.', disabled: true };
  }
  return { name: 'Pause', hint: app ? 'The desk does not ask it. Its tickets wait.' : 'The desk does not ask it.' };
}

function Sentence({
  place,
  goals,
  app,
  now,
  choose,
}: {
  place: Place;
  goals: Goals;
  app: boolean;
  now: string;
  choose: (to: string) => void;
}) {
  const said = standing(place, app, now);
  const moves = place.enabled && app;
  if (said === null && !moves) return null;
  return (
    <p data-testid="environment-standing">
      {said === null ? null : (
        <>
          <span className={said.tone === 'bad' ? 'text-danger-ink' : undefined}>{said.text}</span>{' '}
        </>
      )}
      {moves ? (
        <>
          {leadIn(place)}
          <GoalWord place={place} goals={goals} choose={choose} />.
        </>
      ) : null}
    </p>
  );
}

const AIM = {
  before: 'shadow-[inset_0_3px_0_var(--accent-line)]',
  after: 'shadow-[inset_0_-3px_0_var(--accent-line)]',
};

export function EnvironmentList({
  places,
  goals,
  app,
  now,
  several,
  changes,
  removed,
}: {
  places: readonly Place[];
  goals: Goals;
  app: boolean;
  now: string;
  several: boolean;
  changes: EnvironmentChanges;
  removed: () => void;
}) {
  const list = useRef<HTMLOListElement>(null);
  const single = places.length === 1;

  const move = (key: string, by: number) => {
    if (by === 0) return;
    changes.move(key, by, () => requestAnimationFrame(() => document.getElementById(gripId(key))?.focus()));
  };

  const order = useListOrder(list, {
    end: (key, spot) => {
      if (spot !== null) move(key, stepsTo(places, key, spot.before));
    },
    step: move,
  });

  const aimAt = (index: number): keyof typeof AIM | null => {
    const { held, aim } = order;
    if (held === null || aim === null || stepsTo(places, held, aim.before) === 0) return null;
    if (aim.before === places[index]?.key) return 'before';
    return aim.before === null && index === places.length - 1 ? 'after' : null;
  };

  return (
    <ol ref={list} className="flex flex-col" aria-label="Environments, in the order a fix passes them">
      {places.map((place, index) => {
        const read = readLine(place, now);
        const aim = aimAt(index);
        const menu: (MenuAction | null)[] = [
          single ? null : { name: 'Move up', disabled: index === 0, run: () => move(place.key, -1) },
          single ? null : { name: 'Move down', disabled: index === places.length - 1, run: () => move(place.key, 1) },
          {
            ...pauseEntry(place, places, app),
            separated: !single,
            run: () => changes.turn(place.key, !place.enabled),
          },
          { name: 'Remove', danger: true, run: () => changes.remove(place.key, removed) },
        ];
        return (
          <Row
            key={place.key}
            data-testid="environment"
            data-key={place.key}
            data-entry={place.key}
            data-aim={aim ?? undefined}
            className={cn(aim !== null && AIM[aim], order.held === place.key && 'bg-accent-tint hover:bg-accent-tint')}
            title={place.name}
            to={environmentAddress(place.key)}
            grip={
              single ? undefined : (
                <button
                  type="button"
                  id={gripId(place.key)}
                  aria-label={`Move ${place.name}. Drag it, or press the arrow keys.`}
                  title="Drag to change the order"
                  className="hit-target relative z-1 -mt-2 -mr-2 -ml-2 grid h-11 w-8.5 cursor-grab touch-none place-items-center rounded-entry text-ink-quiet hover:text-ink"
                  {...order.handle(place.key)}
                >
                  <GripVertical className="size-4.25" aria-hidden />
                </button>
              )
            }
            level={
              <span className="grid size-7 place-items-center rounded-full bg-surface-active text-sm font-bold text-ink">
                {index + 1}
              </span>
            }
            meta={
              read === null && !several ? undefined : (
                <>
                  {read === null ? null : <span>{read}</span>}
                  {several ? <span>{place.repo === '' ? 'no repository' : place.repo}</span> : null}
                </>
              )
            }
            actionsClassName={cn('max-sm:col-span-1', single ? 'max-sm:col-start-2' : 'max-sm:col-start-3')}
            actions={
              <>
                <RowLink to={environmentAddress(place.key)} aria-label={`Edit ${place.name}`}>
                  Edit
                </RowLink>
                <RowMenu label={`More for ${place.name}`} testId="environment-menu" actions={menu} />
              </>
            }
          >
            <Sentence place={place} goals={goals} app={app} now={now} choose={(to) => changes.goal(place.key, to)} />
          </Row>
        );
      })}
    </ol>
  );
}
