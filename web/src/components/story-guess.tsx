import { ClampedMarkdown, MarkedLine } from '@web/components/markdown.tsx';
import { inlineOf } from '@web/markdown-model.ts';
import { ago } from '@web/say.ts';
import type { Guess, Written } from '@web/story-beat.ts';
import { Fold } from '@web/ui/fold.tsx';

function said(text: string): string {
  return /[.?!]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

function Source({ guess, now }: { guess: Guess; now: string }) {
  const wrote = guess.finishedAt === null ? 'wrote it' : `wrote it ${ago(guess.finishedAt, now)}`;
  const by = guess.model === null ? null : `${guess.model} ${wrote}.`;
  return (
    <p className="mt-2 wrap-anywhere" data-testid="analysis-note">
      {guess.why === null ? null : <MarkedLine parts={inlineOf(`${said(guess.why)} `)} />}
      {[by, 'It can be wrong.'].filter(Boolean).join(' ')}
    </p>
  );
}

function Box({ guess, folded, now }: { guess: Guess; folded: boolean; now: string }) {
  return (
    <div className="rounded-control border-[1.5px] border-line px-4.5 py-3.5" data-testid="analysis">
      {guess.cause === null ? (
        folded ? null : (
          <p data-testid="analysis-gap">It names no likely cause.</p>
        )
      ) : (
        <ClampedMarkdown text={guess.cause} testId="root-cause-text" cited />
      )}
      {guess.fix === null ? null : (
        <div className="mt-2">
          <ClampedMarkdown text={guess.fix} testId="analysis-fix" lead="Try this:" />
        </div>
      )}
      <Fold title="Why, and by which model">
        {guess.parts.length === 0 ? null : (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1.75 max-tablet:grid-cols-1 max-tablet:gap-y-0">
            {guess.parts.map(([name, text]) => (
              <div key={name} className="contents">
                <dt className="text-ink-quiet">{name}</dt>
                <dd className="min-w-0 max-tablet:mb-2">
                  <ClampedMarkdown text={text} />
                </dd>
              </div>
            ))}
          </dl>
        )}
        <Source guess={guess} now={now} />
        {guess.note === null ? null : (
          <div className="mt-2 text-sm text-ink-quiet">
            <ClampedMarkdown text={guess.note} testId="analysis-agent-note" />
          </div>
        )}
      </Fold>
    </div>
  );
}

export function StoryGuess({ guess, folded, now }: { guess: Guess; folded: boolean; now: string }) {
  if (!folded) return <Box guess={guess} folded={false} now={now} />;
  const empty = guess.cause === null && guess.fix === null && guess.parts.length === 0 && guess.note === null;
  return empty ? null : (
    <Fold title="Show the guess">
      <Box guess={guess} folded now={now} />
    </Fold>
  );
}

export function StoryWritten({ texts }: { texts: readonly Written[] }) {
  return (
    <div className="flex max-w-[62ch] flex-col gap-2" data-testid="written">
      {texts.map((text) => (
        <div key={text.label ?? 'cause'} data-testid={`written-${text.label ?? 'cause'}`}>
          {text.label === null ? null : <h2 className="text-base font-semibold text-ink-strong">{text.label}</h2>}
          <ClampedMarkdown text={text.text} cited={text.cited} />
        </div>
      ))}
    </div>
  );
}
