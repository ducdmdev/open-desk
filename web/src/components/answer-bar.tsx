import * as DialogPrimitive from '@radix-ui/react-dialog';
import { type Act, type BarEntry, deskBar, useBar } from '@web/bar.ts';
import { isolatedNames } from '@web/components/isolated-names.tsx';
import { focusAfterUndo } from '@web/focus-after-removal.ts';
import { BAR_BODY, BAR_REGION } from '@web/ui/bar-region.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { X } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

const PASSING = '[role="menu"], [data-radix-popper-content-wrapper]';
const UNTYPED = new Set(['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit']);

function typed(element: Element | null): element is HTMLElement {
  if (element instanceof HTMLTextAreaElement) return true;
  if (element instanceof HTMLInputElement) return !UNTYPED.has(element.type);
  return element instanceof HTMLElement && element.isContentEditable;
}

function overlaps(first: DOMRect, second: DOMRect): boolean {
  return (
    first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top
  );
}

function clearOfTheField(region: HTMLElement): void {
  region.removeAttribute('data-top');
  const bar = region.querySelector(`[${BAR_BODY}]`);
  const field = document.activeElement;
  if (bar === null || !typed(field) || region.contains(field)) return;
  if (overlaps(bar.getBoundingClientRect(), field.getBoundingClientRect())) region.setAttribute('data-top', '');
}

function useOutOfTheWay(region: RefObject<HTMLDivElement | null>, entry: BarEntry | null): void {
  useLayoutEffect(() => {
    const node = region.current;
    if (node === null || entry === null) return;
    const place = () => clearOfTheField(node);
    place();
    const events = ['focusin', 'input'] as const;
    for (const name of events) document.addEventListener(name, place);
    document.addEventListener('scroll', place, { capture: true, passive: true });
    window.addEventListener('resize', place);
    return () => {
      for (const name of events) document.removeEventListener(name, place);
      document.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [region, entry]);
}

function useLastFocus(): RefObject<HTMLElement | null> {
  const last = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const remember = (event: FocusEvent) => {
      const node = event.target;
      if (!(node instanceof HTMLElement) || node.closest(`[${BAR_REGION}], ${PASSING}`) !== null) return;
      last.current = node;
    };
    document.addEventListener('focusin', remember);
    return () => document.removeEventListener('focusin', remember);
  }, []);
  return last;
}

function useEscape(): void {
  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      const shown = deskBar.snapshot();
      if (event.key !== 'Escape' || (shown?.tone !== 'bad' && shown?.tone !== 'ask')) return;
      if (document.querySelector(PASSING) !== null) return;
      event.preventDefault();
      event.stopPropagation();
      deskBar.dismiss();
    };
    window.addEventListener('keydown', dismiss, true);
    return () => window.removeEventListener('keydown', dismiss, true);
  }, []);
}

function useTabToQuestion(content: RefObject<HTMLDivElement | null>, waits: boolean): void {
  useEffect(() => {
    if (!waits) return;
    let left: Element | null = null;
    const take = (event: KeyboardEvent) => {
      const question = content.current;
      if (question === null) return;
      if (event.target === question) {
        if (event.key === ' ' || event.key === 'Enter') event.preventDefault();
        if (event.key !== 'Tab' || !event.shiftKey || !(left instanceof HTMLElement)) return;
        event.preventDefault();
        event.stopPropagation();
        left.focus();
        left = null;
        return;
      }
      if (left !== null || event.key !== 'Tab' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
        return;
      if (question.contains(document.activeElement) || document.querySelector(PASSING) !== null) return;
      event.preventDefault();
      event.stopPropagation();
      left = document.activeElement;
      question.focus();
    };
    window.addEventListener('keydown', take, true);
    return () => window.removeEventListener('keydown', take, true);
  }, [content, waits]);
}

function onQuestion(element: Element | null): boolean {
  return element?.matches(`[${BAR_REGION}] [role="alertdialog"]`) === true;
}

function ActButton({ act }: { act: Act }) {
  return (
    <Button
      type="button"
      size="sm"
      variant={act.main === true ? 'deep' : 'deep-outline'}
      data-main={act.main === true ? '' : undefined}
      onClick={(event) => {
        if (act.undo === true) focusAfterUndo(event.currentTarget);
        deskBar.answer(act);
      }}
    >
      {act.name}
    </Button>
  );
}

function useHolding(): RefObject<HTMLDivElement | null> {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = body.current;
    if (node === null) return;
    const holds = ['pointerenter', 'focusin'] as const;
    const releases = ['pointerleave', 'focusout'] as const;
    for (const name of holds) node.addEventListener(name, deskBar.hold);
    for (const name of releases) node.addEventListener(name, deskBar.release);
    return () => {
      for (const name of holds) node.removeEventListener(name, deskBar.hold);
      for (const name of releases) node.removeEventListener(name, deskBar.release);
    };
  }, []);
  return body;
}

function BarBody({ entry, label }: { entry: BarEntry; label: (text: string) => ReactNode }) {
  const body = useHolding();
  return (
    <div
      ref={body}
      {...{ [BAR_BODY]: '' }}
      data-tone="deep"
      className={cn(
        'pointer-events-auto flex max-w-155 animate-appear items-start gap-x-2 rounded-sheet bg-deep-sunken py-2.25 pr-2.5 pl-5 font-semibold text-deep-on shadow-[0_0_0_1px_var(--deep-line),0_16px_44px_var(--shade)] max-desk:max-w-none',
        entry.tone === 'bad' && 'shadow-[0_0_0_2px_var(--deep-danger),0_16px_44px_var(--shade)]',
        'group-focus-visible/question:shadow-[0_0_0_2px_var(--deep-on),0_16px_44px_var(--shade)] group-focus-visible/question:outline-[2.5px] group-focus-visible/question:outline-offset-2 group-focus-visible/question:outline-(--accent-focus) group-focus-visible/question:outline-solid',
      )}
    >
      <div className="flex min-h-9 min-w-0 flex-1 flex-wrap content-center items-center gap-x-2 gap-y-1.5 pointer-coarse:min-h-target">
        {label(entry.text)}
        {entry.acts.length === 0 ? null : (
          <div className="flex flex-wrap gap-x-2 gap-y-1.5">
            {entry.acts.map((act) => (
              <ActButton key={act.name} act={act} />
            ))}
          </div>
        )}
      </div>
      {entry.tone === 'busy' ? null : (
        <button
          type="button"
          aria-label="Close"
          onClick={() => deskBar.dismiss()}
          className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-deep-quiet transition-colors hover:bg-deep-lift hover:text-deep-on pointer-coarse:size-target"
        >
          <X className="size-4.25" aria-hidden />
        </button>
      )}
    </div>
  );
}

const WORDS = 'mr-2 min-w-0 py-1.5 wrap-anywhere pointer-coarse:py-2.5';

const said = (text: string) => <span className={WORDS}>{isolatedNames(text)}</span>;

function Question({ entry, last }: { entry: BarEntry; last: RefObject<HTMLElement | null> }) {
  const [waits] = useState(() => typed(document.activeElement) || onQuestion(document.activeElement));
  const content = useRef<HTMLDivElement>(null);
  useTabToQuestion(content, waits);
  return (
    <DialogPrimitive.Root open modal={false}>
      <DialogPrimitive.Content
        ref={content}
        role="alertdialog"
        aria-live="off"
        aria-describedby={undefined}
        data-bar={entry.tone}
        style={{ pointerEvents: 'auto' }}
        className="group/question outline-none"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (waits) return;
          window.setTimeout(() => {
            const main = content.current?.querySelector<HTMLElement>('[data-main]');
            (main ?? content.current?.querySelector('button'))?.focus();
          }, 0);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (document.activeElement !== document.body) return;
          const back = last.current?.isConnected ? last.current : document.querySelector<HTMLElement>('h1');
          back?.focus();
        }}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <BarBody
          entry={entry}
          label={(text) => (
            <DialogPrimitive.Title asChild>
              <span role={waits ? 'alert' : undefined} className={WORDS}>
                {isolatedNames(text)}
              </span>
            </DialogPrimitive.Title>
          )}
        />
      </DialogPrimitive.Content>
    </DialogPrimitive.Root>
  );
}

export function AnswerBar() {
  const entry = useBar();
  const region = useRef<HTMLDivElement>(null);
  const last = useLastFocus();
  useEscape();
  useOutOfTheWay(region, entry);
  useEffect(() => () => deskBar.reset(), []);
  const loud = entry?.tone === 'bad' || entry?.tone === 'ask';
  const asks = loud && entry !== null && entry.acts.length > 0;
  return (
    <div
      ref={region}
      {...{ [BAR_REGION]: '' }}
      className="desk-bars pointer-events-none fixed z-bar flex flex-col items-end max-desk:items-stretch"
    >
      <output aria-live="polite" className="block">
        {entry === null || loud ? null : <BarBody key={entry.id} entry={entry} label={said} />}
      </output>
      {loud && !asks && entry !== null ? (
        <div role="alert" aria-live="assertive" data-bar={entry.tone} key={entry.id}>
          <BarBody entry={entry} label={said} />
        </div>
      ) : null}
      {asks && entry !== null ? <Question key={entry.id} entry={entry} last={last} /> : null}
    </div>
  );
}
