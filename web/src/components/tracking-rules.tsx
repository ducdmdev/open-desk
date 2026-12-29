import type { TicketSource, TicketType } from '@web/api.ts';
import { RuleDetails } from '@web/components/tracking-rule-details.tsx';
import {
  movedSaid,
  neverAsked,
  placeRule,
  type RuleDraft,
  type RuleEdit,
  removeRule,
  ruleWords,
  stepRule,
  type Trouble,
  toggleSource,
  toggleType,
  updateRule,
} from '@web/release-tracking-model.ts';
import { cn } from '@web/ui/cn.ts';
import { Hint } from '@web/ui/hint.tsx';
import { useListOrder } from '@web/use-list-order.ts';
import type { Keep } from '@web/use-under-pointer.ts';
import { ChevronDown, GripVertical } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

type Refocus = { id: string; on: 'up' | 'down' };

function entryOf(list: HTMLElement | null, id: string): HTMLElement | undefined {
  return [...(list?.querySelectorAll<HTMLElement>('[data-entry]') ?? [])].find((entry) => entry.dataset.entry === id);
}

function focusIn(list: HTMLElement | null, { id, on }: Refocus): void {
  const entry = entryOf(list, id);
  const other = on === 'up' ? 'down' : 'up';
  const wanted = entry?.querySelector<HTMLButtonElement>(`[data-move="${on}"]`);
  const target = wanted?.disabled === true ? entry?.querySelector<HTMLElement>(`[data-move="${other}"]`) : wanted;
  target?.focus({ preventScroll: true });
}

function SecondLine({ never, note }: { never: string | null; note: string }) {
  if (never !== null) {
    return (
      <em className="block text-base not-italic text-warning-ink" data-testid="tracking-never">
        {never}
      </em>
    );
  }
  if (note === '') return null;
  return <em className="block text-base not-italic">{note}</em>;
}

function RuleSentence({ rule, index }: { rule: RuleDraft; index: number }) {
  const words = ruleWords(rule, index);
  if (words === null) return <b className="font-semibold text-ink-strong">A new rule</b>;
  return (
    <>
      <b className="font-semibold text-ink-strong">{words.tickets}</b> {words.outcome}.
    </>
  );
}

export function TrackingRules({
  rules,
  open,
  onOpen,
  trouble,
  refusals,
  locked,
  onChange,
  onEmpty,
  keep,
}: {
  rules: RuleDraft[];
  open: string | null;
  onOpen: (id: string | null) => void;
  trouble: Trouble | null;
  refusals: number;
  locked: boolean;
  onChange: (rules: RuleDraft[]) => void;
  onEmpty: () => void;
  keep: Keep;
}) {
  const list = useRef<HTMLOListElement>(null);
  const prefix = useId();
  const [told, setTold] = useState('');
  const refocus = useRef<Refocus | null>(null);

  const reorder = (next: RuleDraft[], id: string) => {
    if (next === rules) return;
    onChange(next);
    setTold(movedSaid(next, id));
  };
  const step = (id: string, by: -1 | 1) => reorder(stepRule(rules, id, by), id);
  const order = useListOrder(list, {
    over: (id, spot) => reorder(placeRule(rules, id, spot.before), id),
    step,
  });

  useLayoutEffect(() => {
    const wanted = refocus.current;
    if (wanted === null) return;
    refocus.current = null;
    focusIn(list.current, wanted);
  });

  const latest = useRef(trouble);
  latest.current = trouble;
  useEffect(() => {
    if (refusals === 0 || latest.current?.field !== 'rule') return;
    entryOf(list.current, latest.current.id)?.querySelector<HTMLElement>('[aria-expanded]')?.focus();
  }, [refusals]);

  const change = (id: string, edit: RuleEdit) => onChange(updateRule(rules, id, edit));
  const source = (id: string, value: TicketSource) => onChange(toggleSource(rules, id, value));
  const type = (id: string, value: TicketType) => onChange(toggleType(rules, id, value));

  const remove = (id: string, index: number) => {
    const next = removeRule(rules, id);
    onChange(next);
    onOpen(null);
    const following = next[index] ?? next[index - 1];
    if (following === undefined) return onEmpty();
    requestAnimationFrame(() =>
      entryOf(list.current, following.id)?.querySelector<HTMLElement>('[aria-expanded]')?.focus(),
    );
  };

  return (
    <>
      <ol ref={list} className="mt-1 flex flex-col" aria-label="Exceptions, in the order they are tried">
        {rules.map((rule, index) => {
          const shown = open === rule.id;
          const panel = `${prefix}-${index}`;
          const mine = trouble?.id === rule.id ? trouble : null;
          return (
            <li
              key={rule.id}
              data-entry={rule.id}
              data-testid="tracking-rule"
              className={cn('relative -mx-3 rounded-surface max-sm:-mx-2', shown && 'bg-surface-sunken')}
            >
              <div
                data-entry-head
                className={cn(
                  'flex items-center rounded-surface hover:bg-surface-sunken',
                  order.held === rule.id && 'bg-accent-tint hover:bg-accent-tint',
                )}
              >
                <button
                  type="button"
                  aria-label={`Move rule ${index + 1}. Drag it, or press the arrow keys.`}
                  title="Drag to change the order"
                  disabled={locked}
                  className="hit-target grid h-11 w-8.5 shrink-0 cursor-grab touch-none place-items-center rounded-entry text-ink-quiet hover:text-ink-strong focus-visible:text-ink-strong disabled:cursor-default disabled:text-ink-disabled"
                  {...order.handle(rule.id)}
                >
                  <GripVertical className="size-4.25" aria-hidden />
                </button>
                <button
                  type="button"
                  aria-expanded={shown}
                  aria-controls={shown ? panel : undefined}
                  data-testid="tracking-rule-open"
                  className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center justify-between gap-3 rounded-control py-2.5 pr-3.5 pl-1 text-left text-lg text-ink-quiet max-sm:pr-2.5"
                  onClick={() => onOpen(shown ? null : rule.id)}
                >
                  <span className="min-w-0 wrap-anywhere">
                    <span className="block" data-testid="tracking-rule-sentence">
                      <RuleSentence rule={rule} index={index} />
                    </span>
                    <SecondLine
                      never={mine?.field === 'rule' ? null : neverAsked(rules, index)}
                      note={rule.note.trim()}
                    />
                  </span>
                  <ChevronDown
                    className={cn('size-4.25 shrink-0 transition-transform', shown && 'rotate-180')}
                    aria-hidden
                  />
                </button>
              </div>
              {mine?.field === 'rule' ? (
                <Hint tone="danger" className="mx-3.5 mt-1 mb-2 ml-9.5 max-sm:ml-3.5">
                  {mine.text}
                </Hint>
              ) : null}
              {shown ? (
                <RuleDetails
                  id={panel}
                  rule={rule}
                  first={index === 0}
                  last={index === rules.length - 1}
                  locked={locked}
                  trouble={mine}
                  refusals={refusals}
                  onEdit={(edit) => change(rule.id, edit)}
                  onSource={(value) => source(rule.id, value)}
                  onType={(value) => type(rule.id, value)}
                  onMove={(by, pressed) => {
                    const on = by === -1 ? 'up' : 'down';
                    refocus.current = { id: rule.id, on };
                    keep(
                      pressed,
                      () => entryOf(list.current, rule.id)?.querySelector<HTMLElement>(`[data-move="${on}"]`),
                      () => step(rule.id, by),
                    );
                  }}
                  onRemove={() => remove(rule.id, index)}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
      <output className="sr-only" data-testid="tracking-announcement">
        {told}
      </output>
    </>
  );
}
