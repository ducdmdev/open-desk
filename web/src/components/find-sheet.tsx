import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { Severity } from '@web/api.ts';
import { Level } from '@web/components/level.tsx';
import { onBar } from '@web/ui/bar-region.ts';
import { cn } from '@web/ui/cn.ts';
import { Search, X } from 'lucide-react';
import { type ComponentProps, type KeyboardEvent, type ReactNode, useId, useState } from 'react';

type FoundRow = { id: string; body: ReactNode; testId?: string; disabled?: boolean };

export type FoundGroup = { name: string; rows: readonly FoundRow[] };

type Content = ComponentProps<typeof DialogPrimitive.Content>;

export function TicketLine({
  severity,
  title,
  about,
}: {
  severity: Severity | null | undefined;
  title: string;
  about: string;
}) {
  return (
    <>
      <span className="flex w-7 shrink-0">
        <Level value={severity} />
      </span>
      <span className="grid min-w-0 flex-1 leading-snug">
        <b className="truncate font-bold max-sm:line-clamp-2 max-sm:whitespace-normal" title={title}>
          {title}
        </b>
        <span className="truncate text-sm text-ink-quiet max-sm:line-clamp-2 max-sm:whitespace-normal">{about}</span>
      </span>
    </>
  );
}

function Answers({
  id,
  groups,
  chosen,
  onPoint,
  onRun,
}: {
  id: string;
  groups: readonly FoundGroup[];
  chosen: string | undefined;
  onPoint: (row: string) => void;
  onRun: (row: string) => void;
}) {
  let at = 0;
  return (
    <div
      id={id}
      role="listbox"
      aria-label="Answers"
      tabIndex={-1}
      className="min-h-0 overflow-y-auto border-t border-line px-2.5 pt-0.5 pb-3 empty:hidden"
      onMouseDown={(event) => event.preventDefault()}
    >
      {groups.map((group) => {
        const heading = `${id}-${group.rows[0]?.id}`;
        return (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset is for form controls, not for answers
          <div key={heading} role="group" aria-labelledby={heading}>
            <div id={heading} role="presentation" className="px-3.5 pt-3 pb-1 text-xs font-medium text-ink-quiet">
              {group.name}
            </div>
            {group.rows.map((row) => {
              const place = at;
              at += 1;
              return (
                <div
                  key={row.id}
                  id={`${id}-${place}`}
                  role="option"
                  aria-selected={row.id === chosen}
                  aria-disabled={row.disabled === true ? true : undefined}
                  tabIndex={-1}
                  data-testid={row.testId}
                  onPointerMove={() => onPoint(row.id)}
                  onClick={() => onRun(row.id)}
                  onKeyDown={(event) => (event.key === 'Enter' ? onRun(row.id) : undefined)}
                  className={cn(
                    'flex min-h-11 cursor-pointer items-center gap-3.25 rounded-entry px-3.5 py-1.75 text-ink pointer-coarse:min-h-target',
                    row.disabled === true && 'cursor-default text-ink-quiet',
                    row.id === chosen && 'bg-surface-sunken',
                  )}
                >
                  {row.body}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

export function FindSheet({
  title,
  asked = false,
  placeholder,
  typed,
  onType,
  groups,
  onRun,
  enterRuns = true,
  nothing,
  between,
  said,
  testId,
  inputTestId,
  onOpenAutoFocus,
  onCloseAutoFocus,
}: {
  title: string;
  asked?: boolean;
  placeholder: string;
  typed: string;
  onType: (typed: string) => void;
  groups: readonly FoundGroup[];
  onRun: (row: string) => void;
  enterRuns?: boolean;
  nothing?: ReactNode;
  between?: ReactNode;
  said?: string | undefined;
  testId: string;
  inputTestId?: string;
  onOpenAutoFocus: NonNullable<Content['onOpenAutoFocus']>;
  onCloseAutoFocus: NonNullable<Content['onCloseAutoFocus']>;
}) {
  const id = useId();
  const [pick, setPick] = useState<{ typed: string; row: string | null }>({ typed, row: null });
  const rows = groups.flatMap((group) => group.rows);
  const picked = pick.typed === typed ? rows.findIndex((row) => row.id === pick.row) : -1;
  const at =
    picked >= 0
      ? picked
      : Math.max(
          0,
          rows.findIndex((row) => row.disabled !== true),
        );
  const chosen = rows[at];
  const point = (row: string) => setPick({ typed, row });
  const run = (row: string) => {
    if (rows.find((found) => found.id === row)?.disabled !== true) onRun(row);
  };

  const move = (by: number) => {
    const next = rows[(at + by + rows.length) % Math.max(1, rows.length)];
    if (next === undefined) return;
    point(next.id);
    document.getElementById(`${id}-${rows.indexOf(next)}`)?.scrollIntoView({ block: 'nearest' });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      move(event.key === 'ArrowDown' ? 1 : -1);
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (enterRuns && chosen !== undefined) run(chosen.id);
    }
  };

  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-overlay animate-fade bg-scrim" />
      <DialogPrimitive.Content
        aria-describedby={undefined}
        className="fixed top-[9vh] left-1/2 z-overlay flex max-h-[min(40rem,84vh)] w-[min(37.5rem,calc(100vw-1.5rem))] -translate-x-1/2 animate-appear flex-col overflow-hidden rounded-sheet border border-line bg-surface-raised text-ink shadow-dialog max-tablet:top-2 max-tablet:max-h-[calc(100dvh-1rem)]"
        data-testid={testId}
        onOpenAutoFocus={onOpenAutoFocus}
        onCloseAutoFocus={onCloseAutoFocus}
        onInteractOutside={(event) => {
          if (onBar(event.target)) event.preventDefault();
        }}
      >
        <DialogPrimitive.Title className={asked ? 'px-4 pt-4 text-md font-semibold text-ink-strong' : 'sr-only'}>
          {title}
        </DialogPrimitive.Title>
        <div className="flex items-center gap-3.25 px-6 max-tablet:px-4">
          <Search className="size-5.5 shrink-0 text-ink-quiet" aria-hidden />
          <input
            role="combobox"
            aria-label={title}
            aria-expanded={rows.length > 0}
            aria-controls={id}
            aria-activedescendant={chosen === undefined ? undefined : `${id}-${at}`}
            value={typed}
            maxLength={200}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="go"
            onChange={(event) => onType(event.target.value)}
            onKeyDown={onKeyDown}
            data-testid={inputTestId}
            className="h-16.5 min-w-0 flex-1 bg-transparent text-2xl font-semibold text-ink-strong outline-none placeholder:text-ink-quiet max-tablet:text-xl max-tablet:placeholder:text-md"
          />
          <DialogPrimitive.Close className="hidden size-9 shrink-0 cursor-pointer place-items-center rounded-full text-ink-quiet hover:bg-surface-active hover:text-ink pointer-coarse:grid pointer-coarse:size-target">
            <X className="size-5" aria-hidden />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        </div>
        {nothing === undefined || nothing === null ? null : (
          <output className="block border-t border-line px-6 pt-4.5 pb-1.5 text-lg text-ink-quiet">{nothing}</output>
        )}
        {between}
        <Answers id={id} groups={groups} chosen={chosen?.id} onPoint={point} onRun={run} />
        <output className="sr-only">{said}</output>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
