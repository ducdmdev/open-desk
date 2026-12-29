import { PATH_BREAKS } from '@web/card-model.ts';
import { BreakableText } from '@web/components/breakable-text.tsx';
import { ClampedText } from '@web/components/clamped-text.tsx';
import type { Quote } from '@web/story-beat.ts';
import { hiddenFramesLabel, type StackFrame, shownFrames } from '@web/ticket-model.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { useCopy } from '@web/ui/use-copy.ts';
import { useState } from 'react';

const NO_MESSAGE = 'The program sent no message.';
const TRACE_END = 8;

function TraceId({ id }: { id: string }) {
  return (
    <code
      className="min-w-0 overflow-hidden font-mono text-sm whitespace-nowrap text-ink-quiet select-all"
      data-testid="trace-id"
    >
      <span className="inline-block max-w-[calc(round(down,100%_-_8ch,1ch)_+_1px)] truncate align-bottom">
        {id.slice(0, -TRACE_END)}
      </span>
      {id.slice(-TRACE_END)}
    </code>
  );
}

function Frame({ frame }: { frame: StackFrame }) {
  return (
    <li className={cn('flex flex-wrap items-baseline gap-x-2.5', frame.foreign && 'text-ink-quiet')}>
      <b className="min-w-0 wrap-break-word">{frame.name}</b>
      {frame.location === '' ? null : (
        <span className="max-w-full min-w-0 text-ink-quiet wrap-break-word">
          <BreakableText text={frame.location} after={PATH_BREAKS} />
        </span>
      )}
    </li>
  );
}

export function StoryQuote({ quote }: { quote: Quote }) {
  const [all, setAll] = useState(false);
  const [uncopied, setUncopied] = useState(false);
  const { copy } = useCopy(quote.traceId ?? '');
  const copyTrace = async () => setUncopied(!(await copy()));
  const frames = shownFrames(quote.frames, all);
  const more = hiddenFramesLabel(quote.frames);
  return (
    <div data-testid="evidence-block" className="rounded-control bg-surface-sunken px-4.5 pt-3.5 pb-3.25">
      <ClampedText
        text={quote.message ?? NO_MESSAGE}
        className="font-mono text-sm leading-6"
        render={(shown) => (
          <>
            {quote.exception === null ? null : <b className="text-danger-ink">{quote.exception} </b>}
            <BreakableText text={shown} after={PATH_BREAKS} />
          </>
        )}
      />
      {quote.where.length === 0 ? null : (
        <p className="font-mono text-sm leading-6 wrap-anywhere">
          <BreakableText text={quote.where.join(', ')} after={PATH_BREAKS} />
        </p>
      )}
      {frames.length === 0 ? null : (
        <ol className="mt-2 font-mono text-sm leading-7" data-testid="stack-frames">
          {frames.map((frame) => (
            <Frame key={frame.at} frame={frame} />
          ))}
        </ol>
      )}
      {more === null && quote.traceId === null ? null : (
        <div className="mt-1 flex flex-wrap gap-x-5 gap-y-0.5">
          {more === null ? null : (
            <Button variant="text" className="underline" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? 'Show less' : more}
            </Button>
          )}
          {quote.traceId === null ? null : (
            <span className="flex max-w-full min-w-0 items-baseline gap-2">
              <Button variant="text" className="shrink-0" title={quote.traceId} onClick={() => void copyTrace()}>
                Copy trace id
              </Button>
              {uncopied ? <TraceId id={quote.traceId} /> : null}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
