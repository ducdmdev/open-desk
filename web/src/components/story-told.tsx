import { ClampedBlocks } from '@web/components/markdown.tsx';
import { toldBlocks } from '@web/markdown-model.ts';
import type { Told } from '@web/story-beat.ts';
import { Button } from '@web/ui/button.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { focusingHeading } from '@web/use-page-focus.ts';
import { useMemo } from 'react';

function Section({ section }: { section: Told }) {
  const { text, shape } = section;
  const blocks = useMemo(() => toldBlocks(text, shape), [text, shape]);
  return (
    <div data-testid={`told-${section.id}`}>
      <h2 className="text-base font-semibold text-ink-strong">{section.label}</h2>
      <div className="max-w-[64ch] text-md">
        <ClampedBlocks blocks={blocks} />
      </div>
    </div>
  );
}

export function StoryTold({
  sections,
  seen,
  knownAs,
  pending,
  failed,
  onRetry,
}: {
  sections: readonly Told[];
  seen: string | null;
  knownAs: string | null;
  pending: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-col gap-2.25">
      {sections.map((section) => (
        <Section key={section.id} section={section} />
      ))}
      {pending && !failed ? (
        <div aria-busy="true" data-testid="typed-sections-loading">
          <Wait rows={2} />
        </div>
      ) : null}
      {pending && failed ? (
        <p data-testid="typed-sections-error">
          The sections could not be loaded.{' '}
          <Button variant="text" onClick={focusingHeading(onRetry)}>
            Try again
          </Button>
        </p>
      ) : null}
      {knownAs === null ? null : <p className="text-ink-quiet">{knownAs}</p>}
      {seen === null ? null : <p className="text-ink-quiet">{seen}</p>}
    </div>
  );
}
