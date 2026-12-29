import type { ApiClient, Attachment } from '@web/api.ts';
import { isImage } from '@web/attachments-model.ts';
import type { CommentEditors } from '@web/comment-model.ts';
import { ClampedText } from '@web/components/clamped-text.tsx';
import { StatusDot } from '@web/components/status-dot.tsx';
import { ActivityChart } from '@web/components/story-chart.tsx';
import { StoryFile } from '@web/components/story-file.tsx';
import { StoryGuess, StoryWritten } from '@web/components/story-guess.tsx';
import { StoryAside, StoryPull } from '@web/components/story-pull.tsx';
import { StoryQuote } from '@web/components/story-quote.tsx';
import { StorySpeech } from '@web/components/story-speech.tsx';
import { StoryTold } from '@web/components/story-told.tsx';
import { UploadLine } from '@web/components/upload-lines.tsx';
import { clock, count, day, exact, moment } from '@web/say.ts';
import type { Beat, BeatIcon, BeatPart } from '@web/story-beat.ts';
import { type Fold, foldStory, newSinceIn } from '@web/story-model.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { Face } from '@web/ui/face.tsx';
import type { Upload } from '@web/upload-queue.ts';
import { focusingHeading } from '@web/use-page-focus.ts';
import { Check, GitPullRequest, Paperclip, Rocket, Sparkles, TriangleAlert, Undo2 } from 'lucide-react';
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from 'react';

type PartContext = {
  ticketKey: string;
  api: Pick<ApiClient, 'readAttachment'>;
  editors: CommentEditors;
  sectionsFailed: boolean;
  onRetrySections: () => void;
  onRemoveFile: (file: Attachment) => void;
  onQuestion: (beat: string) => void;
  now: string;
};

type ArrivingFiles = {
  items: readonly Upload<File>[];
  retry: (id: number) => void;
  cancel: (id: number) => void;
};

type EarlierLines = {
  whole: boolean;
  complete: boolean;
  fold: Fold | undefined;
  failed: boolean;
  onShow: () => void;
  onRetry: () => void;
};

const ROW =
  'group/line relative grid grid-cols-[3.875rem_2.125rem_minmax(0,1fr)] gap-x-4 pb-5.5 last:pb-0 max-tablet:grid-cols-[1.875rem_minmax(0,1fr)] max-tablet:gap-x-3.25';

const THREAD = 'absolute top-4.5 -bottom-3.5 left-[5.875rem] w-0.5 bg-line group-last/line:hidden max-tablet:left-3.5';

const WHEN =
  'pt-1.5 text-right text-sm leading-[1.4] text-ink-quiet max-tablet:col-start-2 max-tablet:row-start-1 max-tablet:p-0 max-tablet:text-left';

const DAY = 'block text-base text-ink max-tablet:mr-1.75 max-tablet:inline max-tablet:text-sm';

const ICON =
  'relative grid size-8.5 place-items-center self-start rounded-full max-tablet:col-start-1 max-tablet:row-span-2 max-tablet:row-start-1 max-tablet:size-7.5';

const BODY = 'min-w-0 *:not-first:mt-2.25 max-tablet:col-start-2';

const TITLE = 'pt-1.25 text-md font-semibold text-ink-strong wrap-anywhere max-tablet:pt-0';

const SMALL_TITLE = 'pt-1.5 text-base font-normal text-ink-quiet wrap-anywhere max-tablet:pt-0';

const CIRCLE: Readonly<Record<Beat['look'], string>> = {
  loud: 'bg-danger-solid text-danger-on',
  calm: 'bg-success-solid text-success-on',
  plain: 'bg-surface-active text-ink-quiet',
  small: 'bg-surface-active text-ink-quiet',
};

const ICONS: Readonly<Record<Exclude<BeatIcon, 'dot'>, ReactNode>> = {
  error: <TriangleAlert className="size-4.25" aria-hidden />,
  rate: <Rocket className="size-4" aria-hidden />,
  guess: <Sparkles className="size-4" aria-hidden />,
  pull: <GitPullRequest className="size-4" aria-hidden />,
  fix: <Rocket className="size-4" aria-hidden />,
  live: <Check className="size-4.25" aria-hidden />,
  gone: <Undo2 className="size-4" aria-hidden />,
};

function Dot() {
  return (
    <span
      aria-hidden
      className="size-3 rounded-full border-[2.5px] border-line-control bg-surface-page outline-4 outline-surface-page"
    />
  );
}

function NowDot() {
  return <span aria-hidden className="size-3 rounded-full bg-accent-solid outline-4 outline-accent-tint" />;
}

function Mark({ beat }: { beat: Beat }) {
  const { mark, look } = beat;
  if (mark.kind === 'face') {
    return (
      <span className={ICON}>
        <Face {...mark.face} size={30} />
      </span>
    );
  }
  if (mark.icon === 'dot') {
    return (
      <span className={ICON}>
        <Dot />
      </span>
    );
  }
  return <span className={cn(ICON, CIRCLE[look])}>{ICONS[mark.icon]}</span>;
}

type Named = { label: string; node: ReactNode };

function named(beat: Beat): Named | null {
  const { link } = beat;
  if (link === null) return null;
  return {
    label: link.label,
    node: (
      <a href={link.url} target="_blank" rel="noreferrer" className="desk-link">
        {link.label}
      </a>
    ),
  };
}

function linked(title: string, name: Named | null): ReactNode {
  const at = name === null ? -1 : title.lastIndexOf(name.label);
  if (name === null || at === -1) return title;
  return (
    <>
      {title.slice(0, at)}
      {name.node}
      {title.slice(at + name.label.length)}
    </>
  );
}

function Said({ beat, now, file }: { beat: Beat; now: string; file: Named | null }) {
  return (
    <>
      {linked(beat.title, file ?? named(beat))}
      {beat.edited === null ? null : (
        <span className="ml-2 font-normal text-ink-quiet" title={exact(beat.edited, now)} data-testid="comment-edited">
          edited
        </span>
      )}
      {beat.moved === null ? null : (
        <span className="ml-3 inline-flex items-center gap-1.5 text-base font-normal whitespace-nowrap text-ink-quiet">
          {beat.moved.color === null ? null : <StatusDot color={beat.moved.color} />}
          <span className="sr-only">, moved to </span>
          {beat.moved.name}
        </span>
      )}
    </>
  );
}

function numbered(lines: readonly string[]): { at: number; line: string }[] {
  let at = 0;
  return lines.map((line) => {
    at += 1;
    return { at, line };
  });
}

function Title({ beat, now, file }: { beat: Beat; now: string; file: Named | null }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const small = beat.look === 'small';
  const look = small ? SMALL_TITLE : TITLE;
  if (beat.details.length === 0) {
    return (
      <p className={look} data-testid="story-title">
        <Said beat={beat} now={now} file={file} />
      </p>
    );
  }
  const toggle = () => setOpen(!open);
  return (
    <div>
      {beat.link === null ? (
        <button
          type="button"
          className={cn(
            look,
            'block min-h-7 w-full cursor-pointer rounded-mark text-left hover:text-ink pointer-coarse:min-h-target',
          )}
          data-testid="story-title"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          title={beat.details.join('\n')}
          onClick={toggle}
        >
          <Said beat={beat} now={now} file={file} />
        </button>
      ) : (
        <p className={look} data-testid="story-title">
          <Said beat={beat} now={now} file={file} />{' '}
          <Button variant="text" aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}>
            More
          </Button>
        </p>
      )}
      {open ? (
        <ul id={id} className="pt-1 text-base text-ink-quiet" data-testid="story-details">
          {numbered(beat.details).map(({ at, line }) => (
            <li key={at}>
              <ClampedText text={line} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function Part({ part, context, named }: { part: BeatPart; context: PartContext; named: boolean }) {
  switch (part.kind) {
    case 'quote':
      return <StoryQuote quote={part.quote} />;
    case 'chart':
      return <ActivityChart chart={part.chart} />;
    case 'told':
      return (
        <StoryTold
          sections={part.sections}
          seen={part.seen}
          knownAs={part.knownAs}
          pending={part.pending}
          failed={context.sectionsFailed}
          onRetry={context.onRetrySections}
        />
      );
    case 'guess':
      return <StoryGuess guess={part.guess} folded={part.folded} now={context.now} />;
    case 'written':
      return <StoryWritten texts={part.texts} />;
    case 'speech':
      return (
        <StorySpeech
          comment={part.comment}
          editable={part.editable}
          editors={context.editors}
          question={named ? part.question : null}
          onQuestion={context.onQuestion}
        />
      );
    case 'file':
      return (
        <StoryFile ticketKey={context.ticketKey} file={part.file} api={context.api} onRemove={context.onRemoveFile} />
      );
    case 'pull':
      return <StoryPull pull={part.pull} />;
    case 'aside':
      return <StoryAside pulls={part.pulls} />;
    default:
      return part satisfies never;
  }
}

function documentOf(beat: Beat): Attachment | null {
  const found = beat.parts.find((part) => part.kind === 'file');
  return found === undefined || isImage(found.file.contentType) ? null : found.file;
}

function answersFrom(beat: Beat): string | null {
  const speech = beat.parts.find((part) => part.kind === 'speech');
  return speech?.question?.beat ?? null;
}

function BeatLine({
  beat,
  newDay,
  above,
  context,
}: {
  beat: Beat;
  newDay: string | null;
  above: string | null;
  context: PartContext;
}) {
  const asked = answersFrom(beat) !== above;
  const file = documentOf(beat);
  const name =
    file === null
      ? null
      : {
          label: file.fileName,
          node: (
            <StoryFile ticketKey={context.ticketKey} file={file} api={context.api} onRemove={context.onRemoveFile} />
          ),
        };
  return (
    <li
      id={`story-${beat.id}`}
      tabIndex={-1}
      className={cn(
        ROW,
        'scroll-mt-6 scroll-mb-[calc(var(--foot-height,0px)+0.75rem)] outline-none',
        beat.look === 'small' && 'pb-3',
      )}
      data-testid="story-beat"
      data-look={beat.look}
    >
      <span aria-hidden className={THREAD} />
      <span className={WHEN}>
        {beat.timed ? (
          <time dateTime={beat.at} title={exact(beat.at, context.now)}>
            {newDay === null ? null : <b className={DAY}>{newDay}</b>}
            {clock(beat.at)}
          </time>
        ) : null}
      </span>
      <Mark beat={beat} />
      <div className={BODY}>
        <Title beat={beat} now={context.now} file={name} />
        {beat.parts
          .filter((part) => file === null || part.kind !== 'file')
          .map((part) => (
            <Part key={part.kind} part={part} context={context} named={asked} />
          ))}
      </div>
    </li>
  );
}

function Line({
  id,
  testId,
  when,
  mark,
  ref,
  children,
}: {
  id?: string;
  testId?: string;
  when?: ReactNode;
  mark?: ReactNode;
  ref?: Ref<HTMLLIElement>;
  children: ReactNode;
}) {
  return (
    <li id={id} ref={ref} tabIndex={-1} className={cn(ROW, 'scroll-mt-6 pb-3 outline-none')} data-testid={testId}>
      <span aria-hidden className={THREAD} />
      <span className={WHEN}>{when}</span>
      <span className={ICON}>{mark ?? <Dot />}</span>
      <div className={BODY}>{children}</div>
    </li>
  );
}

function Earlier({ hidden, earlier }: { hidden: number | null; earlier: EarlierLines }) {
  if (earlier.whole && !earlier.complete) {
    return (
      <Line testId="story-earlier">
        {earlier.failed ? (
          <p className={SMALL_TITLE} data-testid="history-error">
            The earlier lines could not be loaded.{' '}
            <Button variant="text" onClick={earlier.onRetry}>
              Try again
            </Button>
          </p>
        ) : (
          <p className={SMALL_TITLE} aria-busy="true" data-testid="history-loading">
            Loading earlier lines
          </p>
        )}
      </Line>
    );
  }
  return (
    <Line testId="story-earlier">
      <Button variant="text" onClick={earlier.onShow}>
        {hidden === null ? 'Earlier lines' : count(hidden, 'earlier line')}
      </Button>
    </Line>
  );
}

function useFirstEarlier(shown: readonly Beat[], { whole, complete, failed, onShow }: EarlierLines) {
  const asked = useRef<{ known: ReadonlySet<string>; offered: boolean } | null>(null);
  useEffect(() => {
    const held = asked.current;
    if (held === null || !whole) return;
    if (!failed) held.offered = false;
    if (!complete && (!failed || held.offered)) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) {
      asked.current = null;
      return;
    }
    if (!complete) {
      held.offered = true;
      document.querySelector<HTMLElement>('[data-testid="history-error"] button')?.focus();
      return;
    }
    asked.current = null;
    const first = shown.find((beat) => !held.known.has(beat.id));
    if (first !== undefined) document.getElementById(`story-${first.id}`)?.focus();
  });
  return () => {
    asked.current = { known: new Set(shown.map((beat) => beat.id)), offered: false };
    onShow();
  };
}

function daysOf(beats: readonly Beat[], now: string): Map<string, string> {
  const days = new Map<string, string>();
  let last: string | null = null;
  for (const beat of beats) {
    if (!beat.timed) continue;
    const found = day(beat.at, now);
    if (found !== last) days.set(beat.id, found);
    last = found;
  }
  return days;
}

export function Story({
  beats,
  earlier,
  lastVisitAt,
  onNewLine,
  arriving,
  reading,
  missing,
  nowAt,
  standing,
  context,
}: {
  beats: readonly Beat[];
  earlier: EarlierLines;
  lastVisitAt: string | null | undefined;
  onNewLine: (line: HTMLLIElement | null) => void;
  arriving: ArrivingFiles;
  reading: boolean;
  missing: ReactNode;
  nowAt: string | null;
  standing: ReactNode;
  context: PartContext;
}) {
  const { head, hidden, tail } = foldStory(beats, {
    whole: earlier.whole,
    complete: earlier.complete,
    fold: earlier.fold,
  });
  const shown = [...head, ...tail];
  const showEarlier = useFirstEarlier(shown, earlier);
  const fresh = newSinceIn(shown, lastVisitAt);
  const days = daysOf(shown, context.now);
  const incomplete = earlier.whole && !earlier.complete;
  const cutAfter = incomplete ? 0 : head.length - 1;
  const cut = incomplete || hidden !== 0;
  const aboveOf = (index: number): string | null => {
    const apart = index === fresh || (cut && index === cutAfter + 1);
    return apart ? null : (shown[index - 1]?.id ?? null);
  };
  return (
    <ol aria-label="Story" className="relative min-w-0" data-testid="story" data-lines="">
      {shown.flatMap((beat, index) => [
        index === fresh && lastVisitAt != null ? (
          <Line key="new" id="story-new" ref={onNewLine} testId="story-new" mark={<NowDot />}>
            <p className="pt-1.5 text-base text-accent-ink max-tablet:pt-0">
              New since {moment(lastVisitAt, context.now)}
            </p>
          </Line>
        ) : null,
        <BeatLine
          key={beat.id}
          beat={beat}
          newDay={days.get(beat.id) ?? null}
          above={aboveOf(index)}
          context={context}
        />,
        cut && index === cutAfter ? (
          <Earlier key="earlier" hidden={hidden} earlier={{ ...earlier, onShow: showEarlier }} />
        ) : null,
      ])}
      {arriving.items.map((upload) => (
        <Line key={upload.id} testId="story-upload" mark={<Paperclip className="size-4 text-ink-quiet" aria-hidden />}>
          <UploadLine upload={upload} onRetry={arriving.retry} onCancel={arriving.cancel} />
        </Line>
      ))}
      {missing}
      {reading ? (
        <Line testId="story-reading" mark={<Sparkles className="size-4 animate-breathe text-ink-quiet" aria-hidden />}>
          <output className={cn(TITLE, 'block')}>The AI agent reads it now</output>
        </Line>
      ) : null}
      <Line testId="story-now" when={<b className={DAY}>{nowAt ?? 'Now'}</b>} mark={<NowDot />}>
        {standing}
      </Line>
    </ol>
  );
}

export function MissingLine({ say, testId, onRetry }: { say: string; testId: string; onRetry: () => void }) {
  return (
    <Line testId={testId}>
      <p className={SMALL_TITLE}>
        {say}{' '}
        <Button variant="text" onClick={focusingHeading(onRetry)}>
          Try again
        </Button>
      </p>
    </Line>
  );
}
