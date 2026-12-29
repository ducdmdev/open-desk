import { StatusDot } from '@web/components/status-dot.tsx';
import { list } from '@web/say.ts';
import { cn } from '@web/ui/cn.ts';
import { Fold } from '@web/ui/fold.tsx';
import { Tick } from '@web/ui/tick.tsx';
import { useElementWidth } from '@web/use-element-width.ts';
import { allows, type Draft, type Status } from '@web/workflow-model.ts';
import { shownName } from '@web/workflow-words-model.ts';
import { type KeyboardEvent, type RefObject, useRef, useState } from 'react';

type MovesProps = {
  draft: Draft;
  onMove: (from: string, to: string, on: boolean) => void;
  onRow: (from: string, on: boolean) => void;
};

const WIDE_HEAD = 170;
const NARROW_HEAD = 136;
const WIDE_TABLE = 720;
const COLUMN = 48;
const ROOMY_COLUMN = 72;
const ROOMY_PADDING = 4;
const BESIDE_ROW_TITLE = 28;
const WORD_BREAK = /\s+|(?<=[-/])/;

type Widest = { roomy: number; tight: number; row: number };

const ARROWS = new Map<string, [number, number]>([
  ['ArrowUp', [-1, 0]],
  ['ArrowDown', [1, 0]],
  ['ArrowLeft', [0, -1]],
  ['ArrowRight', [0, 1]],
]);

function stepFrom([row, column]: [number, number], [down, across]: [number, number]): [number, number] {
  const next: [number, number] = [row + down, column + across];
  return next[0] === next[1] ? [next[0] + down, next[1] + across] : next;
}

function besides(at: number): number {
  return at === 0 ? 1 : at - 1;
}

function tabbable(row: number, column: number, size: number): [number, number] {
  const near = Math.min(row, size - 1);
  const far = Math.min(column, size - 1);
  return [near, far === near ? besides(near) : far];
}

function MovesTable({ draft, onMove, head, tight }: MovesProps & { head: number; tight: boolean }) {
  const { statuses } = draft;
  const table = useRef<HTMLTableElement>(null);
  const [[row, column], setAt] = useState<[number, number]>([0, 1]);
  const [over, setOver] = useState<[number, number] | null>(null);
  const [near, far] = tabbable(row, column, statuses.length);

  const walk = (event: KeyboardEvent) => {
    const by = ARROWS.get(event.key);
    if (by === undefined) return;
    event.preventDefault();
    const [r, c] = stepFrom([near, far], by);
    table.current?.querySelector<HTMLElement>(`[data-cell="${r}-${c}"]`)?.focus();
  };

  return (
    <table
      ref={table}
      onKeyDown={walk}
      onMouseLeave={() => setOver(null)}
      className="w-full table-fixed border-collapse"
      data-testid="workflow-matrix"
    >
      <caption className="sr-only">Moves, from the left to the top. Arrow keys walk, Space changes a move.</caption>
      <colgroup>
        <col style={{ width: head }} />
        {statuses.map((status) => (
          <col key={status.key} />
        ))}
      </colgroup>
      <thead>
        <tr>
          <th scope="col" className="pb-2.5 text-left align-bottom text-xs font-medium text-ink-quiet">
            From, to
          </th>
          {statuses.map((status, c) => (
            <th
              key={status.key}
              scope="col"
              lang="en"
              className={cn(
                'pb-2.5 align-bottom font-medium text-ink-quiet wrap-anywhere',
                tight ? 'px-0 text-2xs' : 'px-0.5 text-xs',
                over?.[1] === c && 'text-ink',
              )}
            >
              {shownName(status)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {statuses.map((from, r) => (
          <tr key={from.key} className="border-t border-line">
            <th
              scope="row"
              className={cn('pr-2.5 text-left text-sm font-medium wrap-anywhere', over?.[0] === r && 'font-bold')}
            >
              <span className="flex items-center gap-2">
                <StatusDot color={from.color} />
                <span className="min-w-0">{shownName(from)}</span>
              </span>
            </th>
            {statuses.map((to, c) =>
              from.key === to.key ? (
                <td key={to.key} />
              ) : (
                <td key={to.key} onMouseEnter={() => setOver([r, c])} className="p-0">
                  <label className="relative grid h-10 cursor-pointer place-items-center hover:bg-surface-sunken pointer-coarse:h-target">
                    <input
                      type="checkbox"
                      data-cell={`${r}-${c}`}
                      tabIndex={r === near && c === far ? 0 : -1}
                      checked={allows(draft, from.key, to.key)}
                      aria-label={`From ${shownName(from)} to ${shownName(to)}`}
                      onFocus={() => {
                        setAt([r, c]);
                        setOver([r, c]);
                      }}
                      onBlur={() => setOver(null)}
                      onChange={(event) => onMove(from.key, to.key, event.target.checked)}
                      className="peer absolute inset-0 m-0 size-full cursor-pointer appearance-none rounded-mark"
                    />
                    <span
                      aria-hidden
                      className="pointer-events-none size-2.5 rounded-full border-[1.5px] border-line-control peer-checked:size-4.5 peer-checked:border-0 peer-checked:bg-accent-solid"
                    />
                  </label>
                </td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function targetsNote(reached: readonly Status[], others: number): string {
  if (reached.length === 0) return 'nowhere';
  if (reached.length === others) return 'anywhere';
  return `to ${list(reached.map(shownName))}`;
}

function MovesFolds({ draft, onMove, onRow }: MovesProps) {
  return (
    <ul className="divide-y divide-line border-y border-line" data-testid="workflow-moves-per-status">
      {draft.statuses.map((from) => {
        const others = draft.statuses.filter((to) => to.key !== from.key);
        const reached = others.filter((to) => allows(draft, from.key, to.key));
        return (
          <li key={from.key} className="py-1.5" data-from={from.key}>
            <Fold title={`From ${shownName(from)}`} note={targetsNote(reached, others.length)}>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-x-4.5 gap-y-3 pb-2.5">
                <Tick checked={reached.length === others.length} onChange={(on) => onRow(from.key, on)}>
                  Anywhere
                </Tick>
                {others.map((to) => (
                  <Tick
                    key={to.key}
                    checked={allows(draft, from.key, to.key)}
                    onChange={(on) => onMove(from.key, to.key, on)}
                  >
                    {shownName(to)}
                  </Tick>
                ))}
              </div>
            </Fold>
          </li>
        );
      })}
    </ul>
  );
}

function titlesFit(room: number, head: number, widest: Widest): boolean {
  if (room < COLUMN) return false;
  const column = room < ROOMY_COLUMN ? widest.tight : widest.roomy + ROOMY_PADDING;
  return column < room && widest.row + BESIDE_ROW_TITLE < head;
}

function MovesBy({ width, widest, ...props }: MovesProps & { width: number; widest: Widest }) {
  if (width === 0) return null;
  const head = width >= WIDE_TABLE ? WIDE_HEAD : NARROW_HEAD;
  const room = (width - head) / props.draft.statuses.length;
  if (!titlesFit(room, head, widest)) return <MovesFolds {...props} />;
  return <MovesTable {...props} head={head} tight={room < ROOMY_COLUMN} />;
}

function Ruler({
  measure,
  words,
  className,
}: {
  measure: RefObject<HTMLDivElement | null>;
  words: readonly string[];
  className: string;
}) {
  return (
    <div ref={measure} className={cn('flex w-max flex-col items-start font-medium', className)}>
      {words.map((word) => (
        <span key={word} data-measure={word} className="before:content-[attr(data-measure)]" />
      ))}
    </div>
  );
}

export function WorkflowMoves(props: MovesProps) {
  const [box, width] = useElementWidth<HTMLDivElement>();
  const [roomy, roomyWidth] = useElementWidth<HTMLDivElement>();
  const [tight, tightWidth] = useElementWidth<HTMLDivElement>();
  const [row, rowWidth] = useElementWidth<HTMLDivElement>();
  const words = [...new Set(props.draft.statuses.flatMap((status) => shownName(status).split(WORD_BREAK)))];
  return (
    <div ref={box} className="relative min-w-0" data-testid="workflow-transitions">
      <div className="invisible absolute inset-x-0 top-0 h-0 overflow-hidden" aria-hidden lang="en">
        <Ruler measure={roomy} words={words} className="text-xs" />
        <Ruler measure={tight} words={words} className="text-2xs" />
        <Ruler measure={row} words={words} className="text-sm" />
      </div>
      <MovesBy {...props} width={width} widest={{ roomy: roomyWidth, tight: tightWidth, row: rowWidth }} />
    </div>
  );
}
