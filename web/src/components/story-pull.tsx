import { count } from '@web/say.ts';
import type { PullLine, PullNote } from '@web/story-pulls.ts';
import { cn } from '@web/ui/cn.ts';
import { Fold } from '@web/ui/fold.tsx';

const TONES: Readonly<Record<PullNote['tone'], string | undefined>> = {
  good: 'text-success-ink',
  warn: 'text-warning-ink',
  bad: 'text-danger-ink',
  calm: undefined,
};

function Named({ pull }: { pull: PullLine }) {
  const name = pull.title === null ? pull.reference : `${pull.reference} ${pull.title}`;
  if (pull.url === null) return <span className="wrap-anywhere">{name}</span>;
  return (
    <a href={pull.url} target="_blank" rel="noreferrer" className="desk-link wrap-anywhere">
      {name}
    </a>
  );
}

function Note({ note, testId }: { note: PullNote | null; testId: string }) {
  if (note === null) return null;
  return (
    <span className={cn('wrap-anywhere', TONES[note.tone])} data-testid={testId}>
      {note.text}
    </span>
  );
}

function Quiet({ text, testId }: { text: string | null; testId: string }) {
  if (text === null) return null;
  return (
    <span className="wrap-anywhere text-ink-quiet" data-testid={testId}>
      {text}
    </span>
  );
}

export function StoryPull({ pull }: { pull: PullLine }) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-4.5 gap-y-0.5 font-medium" data-testid="pull-evidence">
      <Named pull={pull} />
      <Note note={pull.checks} testId="pull-ci" />
      <Note note={pull.review} testId="pull-review" />
      <Quiet text={pull.stale} testId="pull-stale" />
      <Quiet text={pull.out} testId="pull-out" />
      <Quiet text={pull.found} testId="pull-found" />
      {pull.closes === null ? null : <span data-testid="pull-closes">{pull.closes}</span>}
    </p>
  );
}

export function StoryAside({ pulls }: { pulls: readonly PullLine[] }) {
  return (
    <Fold title={count(pulls.length, 'more pull request')}>
      <ul className="flex flex-col gap-1" data-testid="pulls-aside">
        {pulls.map((pull) => (
          <li key={pull.id}>
            <StoryPull pull={pull} />
          </li>
        ))}
      </ul>
    </Fold>
  );
}
