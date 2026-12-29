import type { Group } from '@web/board-groups-model.ts';
import { type ColumnActions, type Drop, StatusColumn } from '@web/components/status-column.tsx';
import type { CardContext } from '@web/components/ticket-card.tsx';
import { number } from '@web/say.ts';
import { cn } from '@web/ui/cn.ts';

export function groupId(key: Group['key']): string {
  return `board-${key}`;
}

export function BoardGroup({
  group,
  context,
  actions,
  dropOf,
  phone,
  openedOf,
  quiet,
}: {
  group: Group;
  context: CardContext;
  actions: ColumnActions;
  dropOf: (status: string) => Drop;
  phone: boolean;
  openedOf: (status: string) => number;
  quiet: () => boolean;
}) {
  const id = groupId(group.key);
  return (
    <section
      id={id}
      aria-labelledby={`${id}-name`}
      data-testid={`board-group-${group.key}`}
      className={cn('flex min-h-0 scroll-mt-3 flex-col max-tablet:mb-5.5', group.total === 0 && 'max-tablet:hidden')}
    >
      <h2
        id={`${id}-name`}
        className="mb-1.25 flex items-baseline gap-2.25 rounded-mark px-1 py-0.5 text-xl font-bold text-ink-strong focus-visible:-outline-offset-[2.5px] data-quiet:outline-none"
        onFocus={(event) => event.currentTarget.toggleAttribute('data-quiet', quiet())}
        onBlur={(event) => event.currentTarget.removeAttribute('data-quiet')}
      >
        {group.name}
        <span className="text-base font-medium text-ink-quiet tabular-nums">{number(group.total)}</span>
      </h2>
      <div
        data-group={group.key}
        className="grid min-h-0 flex-1 content-start gap-2.5 overflow-y-auto pr-0.5 pb-10 [scrollbar-width:thin] max-tablet:overflow-visible max-tablet:pr-0 max-tablet:pb-0"
      >
        {group.columns.map((column) => (
          <StatusColumn
            key={column.status.key}
            column={column}
            context={context}
            actions={actions}
            drop={dropOf(column.status.key)}
            busy={group.busy}
            phone={phone}
            opened={openedOf(column.status.key)}
          />
        ))}
      </div>
    </section>
  );
}
