import type { TicketDetail } from '@web/api.ts';
import { BreakableText } from '@web/components/breakable-text.tsx';
import { ClampedText } from '@web/components/clamped-text.tsx';
import { TicketWord, type WordContext } from '@web/components/ticket-words.tsx';
import type { NextStep, StepTone } from '@web/next-step-model.ts';
import { glue } from '@web/say.ts';
import { useShell } from '@web/shell.ts';
import {
  type AskedBlock,
  type Deed,
  type DeedAct,
  factLines,
  type Person,
  promptDeed,
  type Segment,
  secondDeeds,
  stepSegments,
  stepShown,
} from '@web/ticket-panel-model.ts';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { useCopy } from '@web/ui/use-copy.ts';
import { Say } from '@web/ui/voice.tsx';
import { neighbours } from '@web/view-memory.ts';
import { ArrowLeft, Check, ChevronLeft, ChevronRight, ClipboardCopy, Copy } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';

const PANEL_LINK =
  'font-semibold text-deep-on underline decoration-deep-word decoration-2 underline-offset-4 hover:decoration-current';

const WALK =
  'grid size-8 cursor-pointer place-items-center rounded-full transition-colors hover:bg-deep-lift hover:text-deep-on disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent pointer-coarse:size-target';

const DEED = 'pointer-coarse:min-h-target max-tablet:min-h-target';

const STEP =
  'mt-4.5 rounded-control bg-deep-sunken px-4 py-3 text-lg font-semibold text-deep-on wrap-anywhere max-tablet:mt-3';

const TONES: Readonly<Record<StepTone, string>> = {
  calm: 'shadow-[inset_4px_0_0_var(--color-deep-word)]',
  bad: 'shadow-[inset_4px_0_0_var(--color-deep-danger)]',
  warn: 'shadow-[inset_4px_0_0_var(--color-deep-warning)]',
  good: 'shadow-[inset_4px_0_0_var(--color-deep-success)]',
};

function placeName(back: string): string {
  if (back.startsWith('/archive')) return 'Archive';
  return back.startsWith('/board') ? 'Board' : 'Today';
}

export function TicketCrumbs({ ticketKey }: { ticketKey: string }) {
  const navigate = useNavigate();
  const { todayPath, memory } = useShell();
  const trail = memory.trail;
  const around = trail === null ? null : neighbours(trail.keys, ticketKey);
  const back = trail?.back ?? todayPath;
  const { state, copy } = useCopy(ticketKey);
  const Icon = state === 'copied' ? Check : Copy;
  const open = (target: string | null) => {
    if (target !== null) void navigate(`/tickets/${target}`);
  };
  return (
    <nav
      aria-label="Ticket list"
      className="-mt-2 mb-4.5 flex items-center gap-3.5 font-semibold text-deep-quiet max-tablet:-mt-1 max-tablet:mb-3"
    >
      <Link
        to={back}
        className="inline-flex items-center gap-1.5 rounded-mark hover:text-deep-on pointer-coarse:min-h-target"
        data-testid="ticket-back"
      >
        <ArrowLeft className="size-4" aria-hidden />
        {placeName(back)}
      </Link>
      <button
        type="button"
        onClick={() => void copy()}
        title="Copy the key"
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-mark text-deep-on hover:underline pointer-coarse:min-h-target"
        data-testid="ticket-key"
      >
        {ticketKey}
        <Icon className="size-3.5" aria-hidden />
        <span className="sr-only">, copy the key</span>
      </button>
      {around === null ? null : (
        <div className="ml-auto flex items-center gap-0.5 text-sm font-medium">
          <span className="mr-1.5 tabular-nums" data-testid="ticket-position">
            {around.position} of {around.total}
          </span>
          <button
            type="button"
            className={WALK}
            aria-label="Previous ticket"
            title="Previous ticket (k)"
            disabled={around.previous === null}
            onClick={() => open(around.previous)}
            data-testid="ticket-previous"
          >
            <ChevronLeft className="size-4.5" aria-hidden />
          </button>
          <button
            type="button"
            className={WALK}
            aria-label="Next ticket"
            title="Next ticket (j)"
            disabled={around.next === null}
            onClick={() => open(around.next)}
            data-testid="ticket-next"
          >
            <ChevronRight className="size-4.5" aria-hidden />
          </button>
        </div>
      )}
    </nav>
  );
}

function Segments({
  segments,
  words,
  onRetry,
}: {
  segments: readonly Segment[];
  words: WordContext;
  onRetry?: () => void;
}) {
  let at = 0;
  return segments.map((segment) => {
    const key = at;
    at += segment.text.length + 1;
    if (segment.retry === true) {
      return (
        <Button key={key} variant="text" onClick={onRetry}>
          {segment.text}
        </Button>
      );
    }
    if (segment.word !== undefined) {
      const named = segment.word === 'parent' || segment.word === 'blocker';
      return <TicketWord key={named ? segment.word + segment.text : segment.word} segment={segment} context={words} />;
    }
    if (segment.to !== undefined) {
      return (
        <Link key={key} to={segment.to} className={PANEL_LINK}>
          {segment.text}
        </Link>
      );
    }
    if (segment.url !== undefined) {
      return (
        <a key={key} href={segment.url} target="_blank" rel="noreferrer" className={PANEL_LINK}>
          {segment.text}
        </a>
      );
    }
    if (segment.strong === true) {
      return (
        <b key={key} className="text-deep-on">
          {segment.text}
        </b>
      );
    }
    return <span key={key}>{segment.text}</span>;
  });
}

function SecondDeed({ deed, busy, onAct }: { deed: Deed; busy: boolean; onAct: (act: DeedAct) => void }) {
  const variant = deed.main ? 'deep' : 'deep-outline';
  if (deed.kind === 'act') {
    return (
      <Button
        type="button"
        variant={variant}
        className={DEED}
        disabled={busy && deed.act === 'take'}
        onClick={() => onAct(deed.act)}
        data-testid="ticket-second"
      >
        {deed.label}
      </Button>
    );
  }
  const look = cn(linkButtonStyle(variant), DEED);
  if (deed.to !== undefined) {
    return (
      <Link to={deed.to} className={look} data-testid="ticket-second">
        {deed.label}
      </Link>
    );
  }
  return (
    <a href={deed.url} target="_blank" rel="noreferrer" className={look} data-testid="ticket-second">
      {deed.label}
    </a>
  );
}

function Asked({ block }: { block: AskedBlock }) {
  return (
    <div className={cn(STEP, TONES.warn)} data-testid="asked-question">
      <p className="mb-0.75">{block.lead}</p>
      <ClampedText text={block.text} className="font-normal text-deep-quiet" />
      {block.more === null ? null : <p className="mt-1.5 text-md font-normal text-deep-quiet">{block.more}</p>}
    </div>
  );
}

export function TicketVoice({
  ticket,
  meId,
  people,
  step,
  seesGithub,
  now,
  words,
  renaming,
  more,
  asked,
  busy,
  onAnswer,
  onCopy,
  onAct,
  onRetryNames,
}: {
  ticket: TicketDetail;
  meId: string;
  people: readonly Person[] | null;
  step: NextStep;
  seesGithub: boolean;
  now: string;
  words: WordContext;
  renaming: ReactNode;
  more: ReactNode;
  asked: AskedBlock | null;
  busy: boolean;
  onAnswer: () => void;
  onCopy: () => void;
  onAct: (act: DeedAct) => void;
  onRetryNames: () => void;
}) {
  const headline = glue(ticket.headline ?? ticket.title);
  const facts = factLines({ ticket, meId, people, step, now });
  const prompt = promptDeed(ticket, step);
  const besideTheAnswer = asked !== null && ticket.canonicalKey == null;
  const seconds = besideTheAnswer ? [] : secondDeeds(ticket, step, words.workflow, seesGithub);
  const secondFirst = step.turn === 'review' || step.turn === 'other';
  const copy =
    prompt === null ? null : (
      <Button
        key="copy"
        type="button"
        variant={prompt.main && asked === null ? 'deep' : 'deep-outline'}
        className={DEED}
        title="For your AI client (y)"
        onClick={onCopy}
        data-testid="copy-prompt"
      >
        <ClipboardCopy aria-hidden />
        Copy prompt
      </Button>
    );
  const beside = seconds.map((deed) => <SecondDeed key={deed.label} deed={deed} busy={busy} onAct={onAct} />);
  return (
    <>
      {renaming ?? (
        <Say ticket className="line-clamp-4" title={headline} data-testid="ticket-title">
          <BreakableText text={headline} />
        </Say>
      )}
      <div className="mt-3.75 grid gap-1.25 text-lg text-deep-quiet max-tablet:mt-2.5" data-testid="ticket-facts">
        {facts.map((segments, line) => (
          <p key={segments[0]?.word ?? segments[0]?.text ?? line} className="wrap-anywhere">
            <Segments segments={segments} words={words} onRetry={onRetryNames} />
          </p>
        ))}
      </div>
      {asked === null ? null : <Asked block={asked} />}
      {asked === null && stepShown(step) ? (
        <p className={cn(STEP, TONES[step.tone])} data-testid="next-step" data-tone={step.tone}>
          <Segments segments={stepSegments(step, seesGithub ? ticket.pullRequest : null)} words={words} />
        </p>
      ) : null}
      <div className="mt-4.5 flex flex-wrap items-center gap-2 max-tablet:mt-3" data-testid="ticket-deeds">
        {asked === null ? null : (
          <Button type="button" variant="deep" className={DEED} onClick={onAnswer} data-testid="ticket-answer">
            Answer
          </Button>
        )}
        {secondFirst ? [beside, copy] : [copy, beside]}
        {more}
      </div>
    </>
  );
}
